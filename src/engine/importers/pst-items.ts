import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Address, Attendee, CalendarEvent, ContactInput, FlagState, Importance, TaskInput } from '../../shared/types.ts';
import { escapeText, expand, writeRule, type Repeating, type Rule } from '../ics.ts';
import { htmlToText } from '../mime.ts';
import { LOCAL, UTC, wallIn, zone, zoneFromCities, zoneName } from '../timezones.ts';
import { buildMime, encodeWords, mailbox, mailboxes, mailDate, type FilePart } from './build.ts';
import { decodeText, onlyDamage, PstError, PstFile, unpad, type Heap, type NodeRef, type Progress, type Props } from './pst-file.ts';
import { decompressRtf, readRtf } from './rtf.ts';
import type { Meta } from './save.ts';

// Turns what is inside an Outlook data file into ordinary messages, events, contacts and tasks. Runs in the worker.

export interface PstEvent { uid: string; subject: string; location: string; notes: string; start: number; end: number; allDay: boolean; showAs: CalendarEvent['showAs']; category: string; reminderMinutes: number | null; attendees: Attendee[]; organizer: string; isMeeting: boolean; /** For a date that differs from its series: which day of it this was. */ day?: number }
/** How an entry repeats, as iCalendar writes it, whose clock that goes by (null: this computer's), and the days without it. */
export interface PstSeries { rule: string; zone: string | null; skip: number[] }
export type PstItem = { at: number } & (
  | { type: 'folder'; path: string[] }
  | { type: 'message'; path: string[]; raw: Uint8Array; gz: Uint8Array; meta: Meta; damaged: boolean }
  | { type: 'contact'; contact: Omit<ContactInput, 'id' | 'accountId'>; damaged: boolean }
  /** One entry, and after it the dates of its series that are different. */
  | { type: 'events'; events: PstEvent[]; series?: PstSeries; damaged: boolean }
  | { type: 'task'; task: Omit<TaskInput, 'id' | 'accountId'>; damaged: boolean }
  | { type: 'skipped' }
  /** Something the file lists but that could not be brought back. */
  | { type: 'bad'; path: string[]; reason: string });
export interface PstPlan { total: number; damaged: boolean; memory: number }

// Messages are written by strangers. In a pattern that is given a whole body or header, nothing repeated may run past the
// place where the next match could start: that is how a small message can take minutes.
const DAY = 86_400_000, MAX_FILE = 500 * 2 ** 20, HEAD = 8192;
export const DAMAGED = 'Damaged in original file', RECOVERED = 'Recovered items';
const APPT = '0220060000000000c000000000000046', COMMON = '0820060000000000c000000000000046', PEOPLE = '0420060000000000c000000000000046', TASKS = '0320060000000000c000000000000046', MEETING = '90dad86e0b451b1098da00aa003f1305', STRINGS = '2903020000000000c000000000000046';
const INTERNAL_CLASS = /^IPF\.(Configuration|Files|SkypeTeams|Contact\.(MeContact|RecipientCache|GalContacts|OrganizationalContacts|PeopleCentric|Company|MOC)|Note\.SocialConnector)/i;
const INTERNAL_NAME = /^(Sync Issues|Conversation Action Settings|Quick Step Settings|Freebusy Data|Search Root|IPM_(COMMON_)?VIEWS|Common Views|Views|Finder|Shortcuts|Root - Public|NON_IPM_SUBTREE|EFORMS REGISTRY|~MAPISP.*|Drizzle|Shared Data|Deferred Action|SPAM Search Folder.*|Spooler Queue|ItemProcSearch|To-Do Search|Reminders)$/i;

/** Numbers of the properties that each file gives its own numbers to. */
class Names {
  private ids = new Map<string, number>();
  /** False when this list is damaged. What depends on it is then incomplete, and has to say so. */
  readonly sound: boolean = false;
  constructor(file: PstFile) {
    const node = file.node(0x61), before = file.faults; if (!node) return;
    try { this.read(file, node); } catch (e) { onlyDamage(e); file.faults++; }
    this.sound = file.faults === before && this.ids.size > 0 && !file.doubt(0x61);
  }
  private read(file: PstFile, node: NodeRef) {
    const p = file.props(node), guids = p.bytes(2), entries = p.bytes(3), strings = p.bytes(4); if (!entries) return;
    for (let o = 0; o + 8 <= entries.length; o += 8) {
      const id = entries.readUInt32LE(o), g = entries.readUInt16LE(o + 4), prop = 0x8000 + entries.readUInt16LE(o + 6), n = g >> 1, set = n === 2 ? STRINGS : n > 2 ? guids?.toString('hex', (n - 3) * 16, (n - 3) * 16 + 16) ?? '' : '';
      if (!(g & 1)) this.ids.set(`${set}:${id}`, prop);
      else if (strings && id + 4 <= strings.length) { const len = strings.readUInt32LE(id); if (len < 512) this.ids.set(`${set}:${strings.toString('utf16le', id + 4, Math.min(strings.length, id + 4 + len)).toLowerCase()}`, prop); }
    }
  }
  id(set: string, key: number | string) { return this.ids.get(`${set}:${typeof key === 'string' ? key.toLowerCase() : key}`) ?? -1; }
}

interface Place { path: string[]; ids: number[]; missing: number; deleted: boolean; make: boolean }
const line = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(), title = (p: Props) => line(p.text(0x37).replace(/^\x01./s, ''));
const tidy = (s: string) => s.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 190);

/** Every folder worth bringing over, with the ids of what is in it. */
function survey(file: PstFile): Place[] {
  const places: Place[] = [], seen = new Set<number>();
  const about = (id: number) => { const n = file.node(id); if (!n) return null; try { const p = file.props(n); return { name: tidy(p.text(0x3001)), kind: p.text(0x3613), hidden: p.flag(0x10f4) }; } catch (e) { onlyDamage(e); file.faults++; return { name: '', kind: '', hidden: false }; } };
  const store = (() => { const n = file.node(0x21); try { return n && file.props(n); } catch (e) { onlyDamage(e); return null; } })(), entry = (id: number) => { const b = store?.bytes(id); return b && b.length >= 24 ? b.readUInt32LE(20) : 0; };
  const visit = (id: number, at: string[], deleted: boolean, top: boolean) => {
    if (seen.has(id) || at.length > 60) return; seen.add(id); file.begin();
    const a = about(id) ?? { name: '', kind: '', hidden: false };
    if (!top && (a.hidden || INTERNAL_CLASS.test(a.kind) || INTERNAL_NAME.test(a.name))) return;
    const here = top ? at : [...at, a.name || `Folder ${id >>> 5}`], gone = deleted || id === trash || (!trash && /^deleted items$/i.test(a.name)), ids = file.children(id, 4);
    let missing = 0;
    // The folder's own list shows what should be there, which only matters once something is known to be broken.
    if (file.damaged || file.faults) { const list = file.node(id + 12), have = new Set(ids); if (list) try { for (const row of file.heap(list).rows()) { const m = (row.num(0x67f2) ?? 0) >>> 0; if ((m & 31) === 4 && !have.has(m) && missing < 1_000_000) missing++; } } catch (e) { onlyDamage(e); } }
    places.push({ path: here, ids, missing, deleted: gone, make: !top && !/^IPF\.(Appointment|Contact|Task|StickyNote|Journal|Note\.OutlookHomepage)/i.test(a.kind) });
    for (const k of file.children(id, 2)) visit(k, here, gone, false);
  };
  const trash = entry(0x35e3), roots = file.children(0x122, 2);
  let main = entry(0x35e0); if (!file.node(main)) main = 0;
  main ||= roots.filter(r => !/public/i.test(about(r)?.name ?? '')).flatMap(r => [r, ...file.children(r, 2)]).find(r => /^(IPM_SUBTREE|Top of )/i.test(about(r)?.name ?? '')) ?? 0;
  main ||= file.node(0x8022)?.parent === 0x122 ? 0x8022 : 0;
  visit(main || 0x122, [], false, true);
  // Folders and messages that survived although whatever held them did not.
  for (const id of file.orphans(2)) visit(id, [RECOVERED], false, false);
  const loose = file.orphans(4); if (loose.length) places.push({ path: [RECOVERED], ids: loose, missing: 0, deleted: false, make: true });
  return places;
}

export class PstReader {
  readonly file: PstFile;
  readonly plan: PstPlan;
  private names: Names;
  private places: Place[];
  /** Addresses learned along the way for people the file otherwise knows only by an internal Exchange name. */
  private known = new Map<string, string>();

  constructor(name: string, progress?: Progress) {
    this.file = new PstFile(name, progress);
    this.names = new Names(this.file);
    this.places = survey(this.file);
    this.plan = { total: this.places.reduce((n, p) => n + p.ids.length + p.missing, 0), damaged: this.file.damaged, memory: this.file.memory };
  }
  close() { this.file.close(); }

  /** Everything in the file, numbered in a fixed order so that reading can carry on from any point. started is told each number before it is read. */
  *items(from = 0, skip: Set<number> = new Set(), started: (at: number) => void = () => {}): Generator<PstItem> {
    let at = 0;
    for (const place of this.places) {
      if (place.make && at++ >= from) yield { at: at - 1, type: 'folder', path: place.path };
      for (let i = 0; i < place.missing; i++) if (at++ >= from) yield { at: at - 1, type: 'bad', path: place.path, reason: 'Listed in the folder, but no longer in the file.' };
      for (const id of place.ids) {
        const here = at++; if (here < from) continue;
        if (skip.has(here)) { yield { at: here, type: 'bad', path: place.path, reason: 'Reading this item stopped the reader.' }; continue; }
        started(here); this.file.begin();
        try { yield { at: here, ...this.item(id, place) }; }
        catch (e) { onlyDamage(e); yield { at: here, type: 'bad', path: place.path, reason: (e as Error).message }; }
      }
    }
  }
  private item(id: number, place: Place): PstItem extends infer P ? P extends { at: number } ? Omit<P, 'at'> : never : never {
    const before = this.file.faults, node = this.file.node(id); if (!node) throw new PstError('This item is missing from the file.');
    const p = this.file.props(node), kind = p.text(0x1a), hurt = () => this.file.faults > before; if (this.file.doubt(id)) this.file.faults++;
    if (!this.names.sound && /^IPM\.(Appointment|Contact|DistList|Task|Schedule)/i.test(kind)) this.file.faults++;
    if (!place.deleted) {
      if (/^IPM\.Appointment/i.test(kind)) { const found = this.events(p); return { type: 'events', ...found, damaged: hurt() }; }
      if (/^IPM\.(Contact|AbchPerson|DistList)/i.test(kind)) { const contact = this.contact(p); return contact ? { type: 'contact', contact, damaged: hurt() } : { type: 'skipped' }; }
      if (/^IPM\.Task($|\.)/i.test(kind)) { const task = this.task(p); return { type: 'task', task, damaged: hurt() }; }
      if (/^IPM\.(Network|Configuration|Microsoft\.)/i.test(kind)) return { type: 'skipped' };
    }
    const { raw, meta } = this.message(p, 0), damaged = hurt();
    if (damaged) meta.categories = [...new Set([...meta.categories ?? [], DAMAGED])];
    return { type: 'message', path: place.path, raw, gz: gzipSync(raw, { level: 5 }), meta, damaged };
  }

  // ---- people ------------------------------------------------------------------------------------------
  private address(name: string, kind: string, value: string, smtp: string, listed?: (name: string) => Address | undefined): Address {
    name = line(name).replace(/^'(.*)'$/, '$1').trim();
    const good = isAddress, key = value.toLowerCase();
    if (good(smtp)) { if (key.startsWith('/o=') && this.known.size < 200_000) this.known.set(key, smtp); return { name: name || smtp, address: smtp }; }
    if (good(value)) return { name: name || value, address: value };
    const hit = listed?.(name), match = this.known.get(key) ?? hit?.address ?? (good(name) ? name : '');
    return { name: name || hit?.name || match || value.replace(/^.*\/cn=/i, ''), address: match };
  }

  // ---- messages ----------------------------------------------------------------------------------------
  private body(p: Props): { html?: string; text?: string } {
    const text = p.text(0x1000) || undefined; let html: string | undefined;
    const b = p.type(0x1013) === 0x102 ? p.bytes(0x1013) : null;
    if (b?.length) html = decodeHtml(b, p.num(0x3fde) || p.codepage); else html = p.text(0x1013) || undefined;
    if (!html && p.cells.has(0x1009)) { const z = p.bytes(0x1009); if (z?.length) try { const r = readRtf(decompressRtf(z)); if ('html' in r) html = htmlToText(r.html) || /<img/i.test(r.html) ? r.html : undefined; else if (!text) return { text: r.text }; } catch { this.file.faults++; } }
    return { html: html && html.slice(0, HEAD).replace(/(<meta[^<>]*charset\s*=\s*["']?)[\w-]+(?=[^\w-])/i, '$1utf-8') + html.slice(HEAD), text };
  }
  message(p: Props, depth = 0): { raw: Buffer; meta: Meta } {
    const headers = readHeaders(p.text(0x7d)), head = (n: string) => headers.find(h => h[0].toLowerCase() === n)?.[1] ?? '', kind = p.text(0x1a);
    const listed = { from: readAddresses(head('from')), to: readAddresses(head('to')), cc: readAddresses(head('cc')) };
    const sender = this.address(p.text(0x42), p.text(0x64), p.text(0x65), p.text(0x5d02), named(listed.from)), agent = this.address(p.text(0xc1a), p.text(0xc1e), p.text(0xc1f), p.text(0x5d01), named(listed.from));
    const from = sender.address ? sender : agent.address ? { name: sender.name || agent.name, address: agent.address } : listed.from[0] ?? (sender.name ? sender : agent);
    const to: Address[] = [], cc: Address[] = [], bcc: Address[] = [], table = p.heap.subs.get(0x692), known = named([...listed.to, ...listed.cc]);
    if (table) try { for (const r of this.file.heap(table).rows()) { r.codepage = p.codepage; const a = this.address(r.text(0x3001) || r.text(0x5ff6), r.text(0x3002), r.text(0x3003), r.text(0x39fe), known); if (a.name || a.address) (({ 2: cc, 3: bcc } as Record<number, Address[]>)[r.num(0xc15) ?? 1] ?? to).push(a); if (to.length + cc.length + bcc.length > 20_000) break; } } catch (e) { onlyDamage(e); this.file.faults++; }
    if (!to.length && !cc.length && !bcc.length) { to.push(...listed.to.length ? listed.to : p.text(0xe04).split(';', 20_000).map(s => s.trim()).filter(Boolean).map(name => ({ name, address: isAddress(name) ? name : '' }))); cc.push(...listed.cc); }
    const { html, text } = this.body(p), shownIn = new Set([...(html ?? '').matchAll(/cid:([^"'\s<>()&]+)/gi)].map(m => m[1])), files: FilePart[] = [], lost: string[] = []; let room = MAX_FILE, whole: Buffer | null = null;
    for (const [id, ref] of [...p.heap.subs].sort((a, b) => a[0] - b[0])) if ((id & 31) === 5) {
      let a: Props | null = null, name = '';
      try {
        a = this.file.props(ref); a.codepage = p.codepage; name = tidy(a.text(0x3707) || a.text(0x3704) || a.text(0x3001));
        const f = this.attachment(a, name, depth, room, shownIn); if (!f) continue; room -= f.data.length;
        if (/^multipart\/signed/i.test(a.text(0x370e)) && /^IPM\.Note\.SMIME/i.test(kind) && /^content-type:/i.test(Buffer.from(f.data).toString('latin1', 0, 13))) whole = Buffer.from(f.data); else files.push(f);
      } catch (e) { onlyDamage(e); this.file.faults++; lost.push(`${name || 'An attachment'}: ${(e as Error).message}`); }
    }
    if (lost.length) files.push({ name: 'Attachments that could not be read.txt', type: 'text/plain', data: Buffer.from(`Some attachments could not be read from the original Outlook file.\r\n\r\n${lost.join('\r\n')}\r\n`) });
    const subject = title(p), submitted = p.date(0x39), sent = Date.parse(head('date')), created = p.date(0x3007), changed = p.date(0x3008), flags = p.num(0xe07) ?? 1, delivered = p.date(0xe06);
    const received = delivered ?? submitted ?? (sent || null) ?? changed ?? created ?? 0, date = submitted ?? (sent || null) ?? received;
    const clip = (s: string) => /<[^<>\s]+>/.exec(s)?.[0] ?? (s.trim() && !/\s/.test(s.trim()) ? `<${s.trim().replace(/[<>]/g, '')}>` : ''), refs = [...(p.text(0x1039) || head('references')).matchAll(/<[^<>\s]+>/g)].map(m => m[0]).slice(-100);
    const messageId = clip(p.text(0x1035) || head('message-id')), inReplyTo = clip(p.text(0x1042) || head('in-reply-to')), importance = (p.num(0x17) ?? 1) as Importance;
    const calendar = /^IPM\.Schedule\.Meeting/i.test(kind) ? this.invite(p, kind, subject, from, to[0]) : undefined;
    const unread = (html ?? text) === undefined && [0x1000, 0x1009, 0x1013].some(id => p.cells.has(id) && p.bytes(id) === null);
    const replaced = /^(from|to|cc|bcc|subject|date|message-id|in-reply-to|references|mime-version|content-.*|importance|x-priority|priority|return-receipt-to|microsoft mail internet headers.*)$/i;
    const all: [string, string][] = [...headers.filter(h => !replaced.test(h[0])).map(([n, v]): [string, string] => [n, encodeWords(v)]),
      ['From', from.address ? mailbox(from) : from.name ? `"${encodeWords(from.name.replace(/["\\]/g, ''))}"` : ''], ['To', mailboxes(to)], ['Cc', mailboxes(cc)], ['Bcc', mailboxes(bcc)], ['Subject', encodeWords(subject)], ['Date', date ? sent && Math.abs(sent - date) < 1000 ? head('date') : mailDate(date) : ''],
      ['Message-ID', messageId], ['In-Reply-To', inReplyTo], ['References', refs.join(' ')], ...importance === 2 ? [['Importance', 'high'], ['X-Priority', '1']] as [string, string][] : importance === 0 ? [['Importance', 'low'], ['X-Priority', '5']] as [string, string][] : []];
    const shown = text ?? (html ? htmlToText(html.slice(Math.max(0, html.search(/<body/i)), 60_000)) : unread ? 'The text of this message could not be read from the damaged Outlook file.' : undefined);
    const raw = whole ? signed(all, whole) : buildMime({ headers: all, html, text: text ?? (html ? undefined : shown ?? ''), calendar, files });
    const verb = p.num(0x1081), icon = p.num(0x1080), flag = p.num(0x1090);
    return { raw, meta: {
      messageId: messageId || null, inReplyTo: inReplyTo || null, references: refs, subject, from, to, cc, bcc, received, size: raw.length, preview: (shown ?? '').slice(0, 2000).replace(/\s+/g, ' ').trim().slice(0, 255),
      isRead: Boolean(flags & 1), flag: (flag === 2 ? 1 : flag === 1 ? 2 : 0) as FlagState, isAnswered: verb === 102 || verb === 103 || icon === 0x105, isForwarded: verb === 104 || icon === 0x106, isDraft: Boolean(flags & 8) && !headers.length && delivered === null,
      importance, hasAttachments: files.some(f => !f.inline), categories: p.texts(this.names.id(STRINGS, 'Keywords')).filter(Boolean).slice(0, 30),
    } };
  }
  private attachment(a: Props, name: string, depth: number, room: number, shownIn: Set<string | undefined>): FilePart | null {
    const method = a.num(0x3705) ?? 1, cid = a.text(0x3712).replace(/[<>\s]/g, ''), inline = shownIn.has(cid), mime = a.text(0x370e).split(';')[0]!.trim();
    if (method === 5) {
      const ref = a.object(0x3701); if (!ref) throw new PstError('The attached message is missing.');
      if (depth > 8) throw new PstError('There are too many messages inside each other.');
      const inner = this.message(this.file.props(ref), depth + 1);
      return { name: `${tidy(inner.meta.subject || name || 'Message').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120)}.eml`, type: 'message/rfc822', data: inner.raw };
    }
    if (method === 2 || method === 3 || method === 4 || method === 7) {
      const link = a.text(0x370d) || a.text(0x3708); if (!link) return null;
      return { name: `${name || 'Linked file'}.txt`, type: 'text/plain', data: Buffer.from(`This message links to a file instead of carrying a copy of it:\r\n${link}\r\n`) };
    }
    const ref: NodeRef | null = method === 6 ? a.object(0x3701) ?? a.external(0x3701) : a.external(0x3701), size = ref ? this.file.length(ref.data) : 0;
    if (size > room) throw new PstError(`At ${Math.round(size / 2 ** 20)} MB it is too large to bring in. It is still in the original file.`);
    const data = ref ? this.file.bytes(ref.data) : a.bytes(0x3701); if (!data) { if (a.cells.has(0x3701)) throw new PstError('Its content could not be read.'); if (!name) return null; }
    return { name: name || (method === 6 ? 'Embedded object.ole' : 'attachment'), type: mime || TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream', data: data ?? Buffer.alloc(0), cid: cid || undefined, inline };
  }
  private invite(p: Props, kind: string, subject: string, from: Address, to?: Address): { ics: string; method: string } | undefined {
    const start = p.date(this.names.id(APPT, 0x820d)), end = p.date(this.names.id(APPT, 0x820e)); if (start === null) return;
    const stamp = (t: number) => new Date(t).toISOString().replace(/[-:]|\.\d+/g, ''), answer = /Resp\.(Pos|Tent|Neg)/i.exec(kind)?.[1]?.toLowerCase(), method = answer ? 'REPLY' : /Canceled/i.test(kind) ? 'CANCEL' : 'REQUEST';
    const organizer = answer ? to : from, attendee = answer ? from : to, where = p.text(this.names.id(APPT, 0x8208));
    return { method, ics: ['BEGIN:VCALENDAR', 'PRODID:-//Outlookout//Outlookout//EN', 'VERSION:2.0', `METHOD:${method}`, 'BEGIN:VEVENT', `UID:${this.uid(p) ?? `pst-${start}`}`, `DTSTAMP:${stamp(p.date(0x39) ?? start)}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(end ?? start)}`, `SUMMARY:${escapeText(subject)}`,
      ...where ? [`LOCATION:${escapeText(where)}`] : [], ...organizer?.address ? [`ORGANIZER:mailto:${organizer.address}`] : [], ...attendee?.address ? [`ATTENDEE;PARTSTAT=${answer ? { pos: 'ACCEPTED', tent: 'TENTATIVE', neg: 'DECLINED' }[answer] : 'NEEDS-ACTION'}:mailto:${attendee.address}`] : [], ...method === 'CANCEL' ? ['STATUS:CANCELLED'] : [], 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n') };
  }

  // ---- calendar, contacts and tasks -------------------------------------------------------------------
  private uid(p: Props): string | null {
    const b = p.bytes(this.names.id(MEETING, 0x23)) ?? p.bytes(this.names.id(MEETING, 3)); if (!b || b.length < 40) return null;
    const at = b.indexOf('vCal-Uid'); if (at > 0) return b.toString('latin1', at + 12).replace(/\0.*$/s, '').replace(/[\r\n]/g, '');
    const c = Buffer.from(b); c.fill(0, 16, 20); return c.toString('hex').toUpperCase();
  }
  private notes(p: Props) { const { html, text } = this.body(p); return (text ?? (html ? htmlToText(html) : '')).trim().slice(0, 100_000); }
  private events(p: Props): { events: PstEvent[]; series?: PstSeries } {
    const appt = (n: number) => this.names.id(APPT, n), common = (n: number) => this.names.id(COMMON, n);
    const start = p.date(appt(0x820d)) ?? p.date(common(0x8516)) ?? p.date(0x60), end = p.date(appt(0x820e)) ?? p.date(common(0x8517)) ?? p.date(0x61) ?? start; if (start === null || end === null) throw new PstError('This calendar entry has no date.');
    const allDay = p.flag(appt(0x8215)), attendees: Attendee[] = [], table = p.heap.subs.get(0x692), meeting = Boolean((p.num(appt(0x8217)) ?? 0) & 1);
    const boss = this.address(p.text(0x42) || p.text(0xc1a), '', p.text(0x65) || p.text(0xc1f), p.text(0x5d02) || p.text(0x5d01));
    if (table && meeting) try { for (const r of this.file.heap(table).rows()) { r.codepage = p.codepage; const a = this.address(r.text(0x3001), r.text(0x3002), r.text(0x3003), r.text(0x39fe)); attendees.push({ ...a, response: (r.num(0x5ffd) ?? 0) & 2 ? 'organizer' : (['none', 'organizer', 'tentative', 'accepted', 'declined'] as const)[r.num(0x5fff) ?? 0] ?? 'none' }); if (attendees.length > 2000) break; } } catch (e) { onlyDamage(e); this.file.faults++; }
    const base: PstEvent = {
      uid: this.uid(p) ?? '', subject: title(p), location: p.text(appt(0x8208)), notes: this.notes(p), start, end: Math.max(start, end), allDay, showAs: (['free', 'tentative', 'busy', 'oof', 'elsewhere'] as const)[p.num(appt(0x8205)) ?? 2] ?? 'busy',
      category: p.texts(this.names.id(STRINGS, 'Keywords'))[0] ?? '', reminderMinutes: p.flag(common(0x8503)) ? Math.max(0, Math.min(40_320, p.num(common(0x8501)) ?? 15)) : null, attendees, organizer: meeting ? boss.address || boss.name : '', isMeeting: meeting,
    };
    // All-day entries mean a date, not a moment, so they stay on that date wherever the file came from.
    const place = this.place(p), date = (t: number) => LOCAL(Math.round((place ? wallIn(place, t) : t) / DAY) * DAY), pattern = p.bytes(appt(0x8216));
    if (pattern && (p.flag(appt(0x8223)) || pattern.length > 40)) try { const all = this.series(pattern, base, place, p.codepage); if (all) return all; } catch { this.file.faults++; }
    return { events: [allDay ? { ...base, start: date(start), end: Math.max(date(end), LOCAL(Math.round((place ? wallIn(place, start) : start) / DAY) * DAY + DAY)) } : base] };
  }
  /** Where the entry was made: from the zone's own name if it is there, otherwise from the menu text. */
  private place(p: Props): string | null {
    for (const id of [0x8260, 0x825e]) { const b = p.bytes(this.names.id(APPT, id)); if (b && b.length > 8) { const name = zoneName(b.toString('utf16le', 8, Math.min(b.length, 8 + b.readUInt16LE(6) * 2))); if (name) return name; } }
    const text = p.text(this.names.id(APPT, 0x8234)); return text ? zoneName(text) ?? zoneFromCities(text) : null;
  }
  /** [MS-OXOCAL] AppointmentRecurrencePattern. null if it isn't one that can be brought over. */
  private series(b: Buffer, base: PstEvent, place: string | null, codepage: number): { events: PstEvent[]; series: PstSeries } | null {
    let o = 4; const u2 = () => { o += 2; return b.readUInt16LE(o - 2); }, u4 = () => { o += 4; return b.readUInt32LE(o - 4); }, wall = (minutes: number) => minutes * 60_000 - 11_644_473_600_000, days = (n: number) => Array.from({ length: Math.min(n, Math.floor((b.length - o) / 4)) }, u4);
    const often = u2(), type = u2(); u2(); u4(); const period = u4(); u4();
    const mask = type === 0 ? 0 : u4(), nth = type === 3 || type === 11 ? u4() : 0, ends = u4(), count = u4(), week = u4(), dropped = days(u4()); days(u4()); const first = u4(), last = u4(); o += 8; const from = u4(), to = u4();
    const byDay = Array.from({ length: 7 }, (_, day) => ({ n: 0, day })).filter(d => mask & (1 << d.day)), yearly = often === 0x200d;
    const rule: Rule = { freq: type === 0 ? 'DAILY' : type === 1 ? 'WEEKLY' : 'MONTHLY', interval: type === 0 ? Math.max(1, Math.round(period / 1440)) : often === 0x200a && type === 1 ? 1 : Math.max(1, period), weekStart: week < 7 ? week : 0, until: ends === 0x2023 || last === 0x5ae980df ? undefined : { at: wall(last) + DAY - 1, wall: true } };
    if (type === 1) rule.byDay = byDay; else if (type === 3) { rule.byDay = byDay; rule.bySetPos = [nth >= 5 ? -1 : nth]; } else if (type === 2 || type === 4) { rule.byMonthDay = type === 4 || mask >= 31 ? [-1] : [mask]; if (type === 2 && mask > 28 && mask < 31) { rule.byMonthDay = [28, 29, mask].filter((d, i, a) => a.indexOf(d) === i); rule.bySetPos = [-1]; } }
    else if (type !== 0) return null; // lunar calendars
    if (yearly && rule.interval % 12) rule.interval = 12; if (ends === 0x2022 && count > 0 && last === 0x5ae980df) rule.count = count;
    const timed: Repeating = { wall: wall(first) + from * 60_000, zone: base.allDay ? LOCAL : place ? zone(place) : LOCAL, rule, length: Math.max(0, to - from) * 60_000, skipDays: new Set(dropped.map(d => Math.floor(wall(d) / DAY))) };
    const begins = timed.zone(timed.wall), out: PstEvent[] = [{ ...base, start: begins, end: Math.max(begins, timed.zone(timed.wall + timed.length)) }], moved = new Set<number>();
    for (let n = o + 2 <= b.length ? u2() : 0; n > 0 && o + 14 <= b.length; n--) {
      const s = wall(u4()), e = wall(u4()), day = Math.floor(wall(u4()) / DAY), has = u2(), change: Partial<PstEvent> = {}, words = () => { u2(); const len = u2(), t = decodeText(b.subarray(o, o + len), codepage); o += len; return t; };
      if (has & 1) change.subject = words(); if (has & 2) u4(); if (has & 4) change.reminderMinutes = u4(); if (has & 8 && !u4()) change.reminderMinutes = null; if (has & 16) change.location = words(); if (has & 32) change.showAs = (['free', 'tentative', 'busy', 'oof', 'elsewhere'] as const)[u4()] ?? base.showAs; if (has & 64) u4(); if (has & 128) change.allDay = Boolean(u4()); if (has & 256) u4();
      const start = timed.zone(s), end = timed.zone(e); if (end >= start && !moved.has(day)) { moved.add(day); out.push({ ...base, ...change, start, end, day }); }
    }
    if (out.length === 1 && !expand(timed, -1e15, 1e15, 1).length) return null;
    return { events: out, series: { rule: writeRule(rule), zone: base.allDay ? null : place, skip: [...timed.skipDays!].filter(d => !moved.has(d)) } };
  }
  private contact(p: Props): Omit<ContactInput, 'id' | 'accountId'> | null {
    const own = (n: number) => p.text(this.names.id(PEOPLE, n)), emails: string[] = [], add = (s: string) => { const e = s.trim(); if (isAddress(e) && !emails.some(x => x.toLowerCase() === e.toLowerCase())) emails.push(e); };
    if (/DistList/i.test(p.text(0x1a))) for (const m of p.list(this.names.id(PEOPLE, 0x8054)).slice(0, 5000)) { const wide = m.length > 24 && m.readUInt16LE(22) & 0x8000, parts = m.subarray(24).toString(wide ? 'utf16le' : 'latin1').split('\0'); add(parts[2] ?? ''); }
    for (const [mail, shown] of [[0x8083, 0x8084], [0x8093, 0x8094], [0x80a3, 0x80a4]] as const) { add(own(mail)); if (own(mail).startsWith('/')) add(own(shown)); } add(p.text(0x39fe)); add(p.text(0x3003));
    if (!this.names.sound) for (const [id, c] of p.cells) if (id >= 0x8000 && (c.type === 0x1f || c.type === 0x1e)) add(p.text(id)); // unnamed, but an address looks like nothing else
    const phones = ([['Work', 0x3a08], ['Work 2', 0x3a1b], ['Mobile', 0x3a1c], ['Home', 0x3a09], ['Home 2', 0x3a2f], ['Main', 0x3a1a], ['Company', 0x3a57], ['Fax', 0x3a24], ['Other', 0x3a1f]] as const).map(([label, id]) => ({ label, number: p.text(id).trim() })).filter(x => x.number);
    const name = (p.text(0x3001) || [p.text(0x3a06), p.text(0x3a11)].filter(Boolean).join(' ') || p.text(0x37)).trim(), company = p.text(0x3a16).trim(); if (!name && !company && !emails.length) return null;
    return { name: name || company || emails[0]!, company, title: p.text(0x3a17).trim(), emails, phones, address: (own(0x801b) || own(0x801a) || p.text(0x3a15) || own(0x801c)).replace(/\r\n/g, '\n').trim(), notes: this.notes(p) };
  }
  private task(p: Props): Omit<TaskInput, 'id' | 'accountId'> {
    const due = p.date(this.names.id(TASKS, 0x8105)); // midnight on the date meant, written as if in UTC
    return { subject: title(p), notes: this.notes(p), due: due === null ? null : LOCAL(Math.round(due / DAY) * DAY), done: p.flag(this.names.id(TASKS, 0x811c)) || p.num(this.names.id(TASKS, 0x8101)) === 2, importance: (p.num(0x17) ?? 1) as Importance };
  }
}

const TYPES: Record<string, string> = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.txt': 'text/plain', '.csv': 'text/csv', '.htm': 'text/html', '.html': 'text/html', '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel', '.ppt': 'application/vnd.ms-powerpoint', '.zip': 'application/zip', '.ics': 'text/calendar',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
/** The recorded code page is sometimes wrong. Text that is valid UTF-8 with accents in it is never anything else. */
function decodeHtml(b: Buffer, codepage: number): string {
  if (b[0] === 0xff && b[1] === 0xfe) return b.toString('utf16le', 2);
  if (codepage !== 65001 && b.some(c => c > 127)) try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { /* as recorded, then */ }
  return unpad(decodeText(b, codepage));
}
const signed = (headers: [string, string][], entity: Buffer) => { const top = buildMime({ headers, text: '' }).toString('latin1'); return Buffer.concat([Buffer.from(top.slice(0, top.indexOf('Content-Type:')), 'latin1'), entity]); };

function readHeaders(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of text.replace(/\r\n?/g, '\n').replace(/^\n+/, '').split('\n\n')[0]!.replace(/\n[ \t]+/g, ' ').split('\n').slice(0, 2000)) { const m = /^([!-9;-~]{1,100}):/.exec(line); if (m) out.push([m[1]!, line.slice(m[0].length).trimStart().slice(0, 50_000)]); }
  return out;
}
export function decodeWords(s: string): string {
  return s.replace(/(=\?[^?\s]+\?[bq]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[bq]\?)/gi, '$1').replace(/=\?([^?*\s]+)(?:\*[^?]*)?\?([bq])\?([^?\s]*)\?=/gi, (all, charset: string, how: string, v: string) => {
    const b = /b/i.test(how) ? Buffer.from(v, 'base64') : Buffer.from(v.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    try { return new TextDecoder(charset).decode(b); } catch { return all; }
  });
}
const isAddress = (s: string) => /^[^\s<>@]+@[^\s<>@]+$/.test(s);
/** Finds the address that goes with a name in a list, or the only one there is. */
function named(list: Address[]) {
  const by = new Map(list.toReversed().map(a => [a.name.toLowerCase(), a]));
  return (name: string) => name ? by.get(name.toLowerCase()) : list.length === 1 ? list[0] : undefined;
}
/** Text without the spaces and quotes around it. */
export function unquote(s: string): string {
  let a = 0, b = s.length; const edge = (i: number) => /[\s"]/.test(s[i]!);
  while (a < b && edge(a)) a++; while (b > a && edge(b - 1)) b--; return s.slice(a, b);
}
const CLOSED: Record<string, string> = { '"': '"', '<': '>', '(': ')' };
/** Splits at commas and semicolons that are not inside quotes, angle brackets or a comment. One that is never closed splits too. */
function splitAddresses(v: string): string[] {
  const out: string[] = [], never = new Set<string>(); let from = 0;
  for (let i = 0; i < v.length && out.length < 5000; i++) {
    const c = v[i]!, end = CLOSED[c]; if (!end && c !== ',' && c !== ';') continue;
    let j = end && !never.has(end) ? i + 1 : v.length; while (j < v.length && v[j] !== end) j += c === '"' && v[j] === '\\' ? 2 : 1;
    if (j < v.length) { i = j; continue; }
    if (end) never.add(end); out.push(v.slice(from, i)); from = i + 1;
  }
  return [...out, v.slice(from)];
}
function readAddresses(v: string): Address[] {
  return splitAddresses(v).flatMap(s => {
    const address = /<([^<>\s@]+@[^<>\s@]+)>/.exec(s)?.[1] ?? /^\s*([^\s<>"'(),;:@]+@[^\s<>"'(),;:@]+)\s*(\(.*)?$/.exec(s)?.[1]; if (!address) return [];
    const name = decodeWords(unquote(s.replace(`<${address}>`, '').replace(address, '')).replace(/\\(.)/g, '$1').replace(/^\((.*)\)$/, '$1')).trim();
    return [{ name: name || address, address }];
  });
}
