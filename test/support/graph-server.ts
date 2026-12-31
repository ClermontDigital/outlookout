import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { simpleParser, type AddressObject } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { MailError, type Context } from '../../src/engine/provider.ts';
import { MailStore, type Secret } from '../../src/engine/store/mailstore.ts';
import { GraphProvider } from '../../src/engine/sync/graph.ts';
import type { AccountStatus } from '../../src/shared/types.ts';

// Whatever a setting says or forgets to say, no test talks to anything but this computer.
const real = globalThis.fetch;
globalThis.fetch = (to, o) => { const { hostname } = new URL(to instanceof Request ? to.url : to); if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) throw new Error(`A test tried to reach ${hostname}.`); return real(to, o); };

/**
 * A stand-in for the parts of Microsoft Graph that Outlookout uses, written from Microsoft's published documentation.
 * It is strict on purpose: whatever the documentation doesn't allow is refused, so passing here means something.
 * It is still only a stand-in. It can't show how a real mailbox behaves where the documentation is silent or wrong.
 */
type Json = Record<string, any>;
interface Reply { status: number; headers?: Record<string, string>; body?: any }
interface Change { seq: number; id: string; props: string[] | null }
interface Feed { log: Change[] }
interface Entry { id: string; props: Set<string> | null; tracked: boolean }
interface Token { kind: 'skip' | 'delta'; path: string; entries: Entry[]; at: number; until: number; params: URLSearchParams }
export interface File { name: string; mime: string; data: Buffer; cid?: string; inline?: boolean }
export interface Folder extends Feed { id: string; name: string; parent: string | null; known?: string; hidden?: boolean; search?: boolean }
export interface Msg { key: string; folder: string; moves: number; rev: number; props: Json; ext: Map<string, string>; raw: Buffer | null; files: File[]; /** Attachments that are part of raw. */ inside: File[]; event?: string }
export interface Ev { key: string; props: Json; every?: number; count?: number; cancelled: Set<number>; changed: Map<number, Json> }
const dateNo = (d: number) => Number(new Date(d).toISOString().slice(0, 10).replace(/-/g, ''));
interface Item extends Json { id: string }
/** What the person signed in may do in a mailbox that isn't theirs, and what an administrator or Microsoft may have decided about it. */
export interface Rights {
  /** some: people can share single folders, which isn't the same as the mailbox. */
  open: 'full' | 'some' | 'none'; send: boolean; calendar: 'write' | 'read' | 'none';
  /** Where the copy of what was sent lands: "the sending user's Sent Items folder, the from user's Sent Items folder, or both. It can also not be saved at all". */
  copy: 'theirs' | 'own' | 'both' | 'none';
  /** How long that takes, in milliseconds. */
  copyAfter: number;
  /** What becomes of somebody else's address in From, in a draft in one's own mailbox: kept, only taken when it is set again, or never. The documentation tells people to set it, and not what happens to it. */
  from: 'kept' | 'set' | 'never';
  /** The documentation doesn't say that these work with the .Shared permissions, so here they can be refused. */
  refuses: ('mail delta' | 'calendar delta' | 'calendar delta later' | 'permanentDelete')[];
}
interface Fault { match: RegExp; times: number; act: Reply | 'drop' | 'lose' | ((r: Reply) => Reply) }

class Refusal extends Error { reply: Reply; constructor(status: number, code: string, message = code, headers?: Record<string, string>) { super(message); this.reply = { status, headers, body: { error: { code, message, innerError: { date: new Date().toISOString() } } } }; } }
const no = (status: number, code: string, message?: string): never => { throw new Refusal(status, code, message); };
const lost = () => no(404, 'ErrorItemNotFound', 'The specified object was not found in the store.');
const denied = () => no(403, 'ErrorAccessDenied', 'Access is denied. Check credentials and try again.');
const sendAsDenied = () => no(403, 'ErrorSendAsDenied', 'The user account which was used to submit this request does not have the right to send mail on behalf of the specified sending account. Cannot submit message.');
export const OWN = ['User.Read', 'Mail.ReadWrite', 'Mail.Send', 'Calendars.ReadWrite', 'Contacts.ReadWrite', 'Tasks.ReadWrite', 'MailboxSettings.Read', 'MailboxSettings.ReadWrite', 'User.ReadBasic.All'];
export const SHARED = ['Mail.ReadWrite.Shared', 'Mail.Send.Shared', 'Calendars.ReadWrite.Shared'];
const LISTED = ['id', 'subject', 'from', 'sender', 'toRecipients', 'ccRecipients', 'bccRecipients', 'replyTo', 'receivedDateTime', 'sentDateTime', 'bodyPreview', 'body', 'isRead', 'isDraft', 'flag', 'importance', 'hasAttachments', 'categories', 'internetMessageId', 'conversationId', 'parentFolderId', 'changeKey', 'lastModifiedDateTime'];
const KNOWN: [string, string][] = [['inbox', 'Inbox'], ['drafts', 'Drafts'], ['sentitems', 'Sent Items'], ['deleteditems', 'Deleted Items'], ['junkemail', 'Junk Email'], ['outbox', 'Outbox'], ['syncissues', 'Sync Issues'], ['archive', 'Archive'], ['searchfolders', 'Search Folders']];
const ZONES: Record<string, number> = { UTC: 0, 'AUS Eastern Standard Time': 10, 'Pacific Standard Time': -8 };
const DAY = 86_400_000, WEEK = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
/** Where clocks change, for series: a moment from a clock reading there. */
const PLACES: Record<string, string> = { UTC: 'UTC', 'AUS Eastern Standard Time': 'Australia/Sydney', 'Pacific Standard Time': 'America/Los_Angeles', 'Eastern Standard Time': 'America/New_York', 'Europe/London': 'Europe/London' };
const clocks = new Map<string, Intl.DateTimeFormat>();
const clock = (zone: string, t: number) => { let f = clocks.get(zone); if (!f) clocks.set(zone, f = new Intl.DateTimeFormat('en-US', { timeZone: PLACES[zone] ?? no(400, 'TimeZoneNotSupportedException', zone), year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' })); const p = Object.fromEntries(f.formatToParts(t).map(x => [x.type, Number(x.value)])); return Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute, p.second); };
const when = (d: any) => { const wall = Date.parse(`${String(d.dateTime).slice(0, 19)}Z`); for (const h of [-14, -12, -11, -10, -9, -8, -7, -5, -4, 0, 4, 5, 7, 8, 9, 10, 11, 12]) if (clock(d.timeZone, wall + h * 3_600_000) === wall) return wall + h * 3_600_000; return no(400, 'ErrorInvalidRequest'); };
/** The server writes property tags its own way: lower case, without leading zeros. */
const tag = (id: string) => { const m = /^(\w+) 0x0*([0-9a-f]+)$/i.exec(id); return m ? `${m[1]} 0x${m[2]!.toLowerCase()}` : id; };
const dt = (t: number) => ({ dateTime: new Date(t).toISOString().slice(0, 19) + '.0000000', timeZone: 'UTC' });
const at = (d: any) => { if (!(d?.timeZone in ZONES)) no(400, 'TimeZoneNotSupportedException', `A valid TimeZone value must be specified: ${d?.timeZone}`); return Date.parse(`${String(d.dateTime).slice(0, 19)}Z`) - ZONES[d.timeZone]! * 3_600_000; };
/** "To set the due date, you must also specify the startDateTime; otherwise, you get a 400 Bad Request." What isn't mentioned stays; null takes a day off. */
const flag = (old: any, f: any) => {
  if (f.dueDateTime && !f.startDateTime) no(400, 'ErrorInvalidArgument', 'The start date is missing.');
  if (f.flagStatus !== 'flagged' && (f.dueDateTime || f.startDateTime)) no(400, 'ErrorInvalidArgument', 'Only a flagged message has dates.');
  const next = { ...(f.flagStatus === 'flagged' ? old : {}), ...f };
  for (const k of ['startDateTime', 'dueDateTime']) if (next[k] === null) delete next[k]; else if (f[k]) next[k] = dt(at(f[k]));
  return next;
};
const recipients = (a: AddressObject | AddressObject[] | undefined) => (a ? [a].flat() : []).flatMap(x => x.value).filter(x => x.address).map(x => ({ emailAddress: { name: x.name || x.address, address: x.address } }));

export class GraphServer {
  url = ''; loginUrl = '';
  folders = new Map<string, Folder>(); messages = new Map<string, Msg>(); events = new Map<string, Ev>();
  calendar: Feed = { log: [] };
  contacts = new Map<string, Feed & { items: Map<string, Item> }>(); lists = new Map<string, Feed & { items: Map<string, Item>; name: string; known: string }>();
  /** Every request, batched ones included. */
  requests: { method: string; path: string; headers: Record<string, string>; body: any; batched: boolean }[] = [];
  delivered: { from: string; to: string[]; raw: Buffer; files: File[] }[] = [];
  answers: { event: string; how: string }[] = [];
  faults: Fault[] = [];
  peak = 0; early = 0; refreshes = 0;
  // Ways a mailbox can differ or misbehave.
  /** Mailboxes of other people and of nobody in particular, by address. */
  others = new Map<string, { box: GraphServer; rights: Rights; name: string; /** The address on its mail, if this is another one. */ mail: string }>();
  /** What has been approved, by the person or an administrator, and what the present access covers. */
  approved = new Set(OWN); held = new Set(OWN);
  access = 'access-0'; refresh = `refresh-${randomUUID()}`; revoked = false; noPermanentDelete = false; noExtended = false; noAnswered = false; namedContacts = false; sameTransaction: 'return' | 'refuse' = 'return';
  /** Repeat items between pages and slip in empty pages, as the documentation warns can happen. */
  untidy = false; latency = 0;
  /** Everyone in the organisation. */
  users: User[] = [];
  /** What somebody who may only read basic profiles gets for a title or a phone number. */
  beyondBasic: 'given' | 'empty' | 'refused' = 'given';
  zone = 'AUS Eastern Standard Time'; me = 'me@contoso.com';
  /** What the sign-in may do with the mailbox's settings, whose clock its answers go by, and whether a time range may have begun already: the documentation leaves that open. */
  settings: 'write' | 'read' | 'none' = 'write'; repliesZone = 'UTC'; begun: 'taken' | 'refused' = 'taken';
  replies: Json = { status: 'disabled', externalAudience: 'all', start: Date.UTC(2026, 0, 1), end: Date.UTC(2026, 0, 2), internalReplyMessage: '', externalReplyMessage: '' };
  private seq = 0; private n = 0; private active = 0; private lines = new Map<string, number>(); private quiet = [0, 0];
  private tokens = new Map<string, Token>();
  private uploads = new Map<string, { msg: string; file: Omit<File, 'data'>; size: number; got: Buffer[]; at: number }>();
  private server = createServer((q, r) => void this.serve(q, r));

  private seed() {
    for (const [known, name] of KNOWN) this.addFolder(name, null, { known, hidden: known === 'searchfolders' || known === 'syncissues' });
    this.contacts.set('contacts-main', { log: [], items: new Map() });
    this.lists.set('list-main', { log: [], items: new Map(), name: 'Tasks', known: 'defaultList' }); this.lists.set('list-flagged', { log: [], items: new Map(), name: 'Flagged Emails', known: 'flaggedEmails' });
  }
  async start() {
    this.seed();
    await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    this.url = `${base}/v1.0`; this.loginUrl = `${base}/token`;
    return this;
  }
  async close() { this.server.closeAllConnections(); await new Promise(r => this.server.close(r)); }

  // ---- what tests, or somebody at another computer, can do ----------------------------------------------
  private note(feed: Feed, id: string, props: string[] | null) { feed.log.push({ seq: ++this.seq, id, props }); }
  folder(name: string): Folder { return [...this.folders.values()].find(f => f.known === name || f.name === name || f.id === name) ?? no(404, 'ErrorItemNotFound', `No folder ${name}`); }
  addFolder(name: string, parent: string | null = null, o: Partial<Folder> = {}): Folder { const f: Folder = { id: `AQMk-f${++this.n}=`, name, parent, log: [], ...o }; this.folders.set(f.id, f); return f; }
  dropFolder(name: string) { const f = this.folder(name); this.folders.delete(f.id); for (const m of this.messages.values()) if (m.folder === f.id) this.messages.delete(m.key); for (const x of [...this.folders.values()]) if (x.parent === f.id) this.dropFolder(x.id); }
  /** A message as if it had just been delivered. */
  add(folder: string, p: Json = {}, raw: Buffer | null = null): string {
    const f = this.folder(folder), key = `k${++this.n}`, when = p.receivedDateTime ?? new Date().toISOString().replace(/\.\d+Z/, 'Z');
    this.messages.set(key, { key, folder: f.id, moves: 0, rev: 0, raw, files: [], inside: [], ext: new Map([['Integer 0xe08', '4321']]), props: {
      subject: `Message ${key}`, from: { emailAddress: { name: 'Ann Lee', address: 'ann@fabrikam.com' } }, toRecipients: [{ emailAddress: { name: 'Me', address: this.me } }], ccRecipients: [], bccRecipients: [], replyTo: [], receivedDateTime: when, sentDateTime: when, bodyPreview: `Hello from ${key}`,
      isRead: false, isDraft: false, flag: { flagStatus: 'notFlagged' }, importance: 'normal', hasAttachments: false, categories: [], internetMessageId: `<${key}@fabrikam.com>`, conversationId: `conv-${key}`, ...p } });
    this.note(f, key, null);
    return key;
  }
  change(key: string, p: Json) { const m = this.messages.get(key)!; m.rev++; Object.assign(m.props, p); this.note(this.folders.get(m.folder)!, key, Object.keys(p)); }
  move(key: string, to: string) { const m = this.messages.get(key)!, f = this.folder(to); this.note(this.folders.get(m.folder)!, key, null); m.folder = f.id; m.moves++; m.rev++; this.note(f, key, null); }
  /** Somebody writes in a draft on their phone. Outlook changes it in place, so its id stays. */
  write(key: string, subject: string, text: string) { const m = this.messages.get(key)!; m.raw = Buffer.from(`From: ${this.me}\r\nTo: ${(m.props.toRecipients ?? []).map((x: any) => x.emailAddress.address).join(', ')}\r\nSubject: ${subject}\r\nMessage-ID: ${m.props.internetMessageId}\r\n\r\n${text}`); this.change(key, { subject, body: { contentType: 'text', content: text }, bodyPreview: text }); }
  remove(key: string) { const m = this.messages.get(key)!; this.messages.delete(key); this.note(this.folders.get(m.folder)!, key, null); }
  in(folder: string) { const f = this.folder(folder); return [...this.messages.values()].filter(m => m.folder === f.id); }
  /** The id Outlookout should know a message by. */
  id(key: string) { return `AAk-${key}=`; }
  forgetTokens() { this.tokens.clear(); }
  expireAccess() { this.access = `access-${++this.n}`; }
  fail(match: RegExp, act: Fault['act'], times = 1) { this.faults.push({ match, act, times }); }
  throttle(match: RegExp, seconds: number, times = 1) { this.fail(match, { status: 429, headers: { 'Retry-After': String(seconds) }, body: { error: { code: 'ApplicationThrottled', message: 'Application is over its MailboxConcurrency limit.' } } }, times); }
  seen(match: RegExp) { return this.requests.filter(r => match.test(`${r.method} ${r.path}`)); }
  addEvent(p: Json, o: { every?: number; count?: number } = {}): string { const key = `e${++this.n}`; this.events.set(key, { key, cancelled: new Set(), changed: new Map(), ...o, props: { subject: '', body: { contentType: 'text', content: '' }, bodyPreview: '', location: { displayName: '' }, isAllDay: false, showAs: 'busy', isReminderOn: true, reminderMinutesBeforeStart: 15, categories: [], attendees: [], organizer: { emailAddress: { name: 'Me', address: this.me } }, isOrganizer: true, isOnlineMeeting: false, iCalUId: `uid-${key}`, ...p } }); this.note(this.calendar, key, null); const e = this.events.get(key)!; if (this.repeats(e)) for (const i of this.dates(e)) this.note(this.calendar, i, null); return key; }
  changeEvent(key: string, p: Json) { Object.assign(this.events.get(key)!.props, p); this.note(this.calendar, key, null); }
  changeOccurrence(key: string, i: number, p: Json) { this.events.get(key)!.changed.set(i, p); this.note(this.calendar, `${key}.${i}`, null); }
  cancelOccurrence(key: string, i: number) { this.events.get(key)!.cancelled.add(i); this.note(this.calendar, `${key}.${i}`, null); }
  dropEvent(key: string) { const e = this.events.get(key)!; this.events.delete(key); if (this.repeats(e)) for (const i of this.dates(e)) this.note(this.calendar, i, null); this.note(this.calendar, key, null); }
  private bag(kind: 'contacts' | 'lists', id: string) { return (this[kind] as Map<string, Feed & { items: Map<string, Item> }>).get(id) ?? no(404, 'ErrorItemNotFound'); }
  putItem(kind: 'contacts' | 'lists', bag: string, p: Json, id = `AAk-${kind[0]}${++this.n}=`): string { const b = this.bag(kind, bag), old = b.items.get(id); b.items.set(id, { ...old, ...p, id }); this.note(b, id, old ? Object.keys(p) : null); return id; }
  dropItem(kind: 'contacts' | 'lists', id: string) { for (const b of this[kind].values()) if (b.items.delete(id)) { this.note(b, id, null); return true; } return false; }

  /** Another mailbox in the same organisation. Without rights to it, it exists and stays shut. */
  share(address: string, o: Partial<Rights> & { name?: string; mail?: string } = {}) {
    const { name = address.split('@')[0]!, mail = address, ...r } = o, box = new GraphServer(); box.seed(); box.me = mail; box.url = this.url; box.loginUrl = this.loginUrl; box.n = 1000 * (this.others.size + 1); // ids are never the same in two mailboxes
    box.delivered = this.delivered;
    const x = { box, name, mail, rights: { open: 'full', send: true, calendar: 'write', copy: 'theirs', copyAfter: 0, from: 'kept', refuses: [], ...r } as Rights }; this.others.set(address.toLowerCase(), x); return x;
  }

  // ---- the wire -----------------------------------------------------------------------------------------
  private async serve(q: IncomingMessage, r: ServerResponse) {
    const send = (x: Reply) => { if (r.destroyed) return; const raw = Buffer.isBuffer(x.body) ? x.body : x.body === undefined ? '' : JSON.stringify(x.body); r.writeHead(x.status, { 'content-type': Buffer.isBuffer(x.body) ? 'text/plain' : 'application/json', ...x.headers }).end(raw); };
    const chunks: Buffer[] = [], came = Date.now();
    this.active++; this.peak = Math.max(this.peak, this.active); let who = '';
    try {
      for await (const c of q) chunks.push(c);
      const data = Buffer.concat(chunks), url = new URL(q.url!, 'http://x'), headers = Object.fromEntries(Object.entries(q.headers).map(([k, v]) => [k, String(v)]));
      // Four at a time for each mailbox.
      who = /^\/v1\.0\/users\/([^/?]+)/.exec(q.url!)?.[1] ?? /"url":"\/users\/([^/"?]+)/.exec(url.pathname.endsWith('$batch') ? data.toString() : '')?.[1] ?? 'me'; this.lines.set(who, (this.lines.get(who) ?? 0) + 1);
      if (this.latency) await new Promise(f => setTimeout(f, this.latency));
      if (url.pathname === '/token') return send(this.token(new URLSearchParams(data.toString())));
      if (url.pathname.startsWith('/upload/')) return send(this.act(q.method!, url.pathname, () => this.upload(q.method!, url.pathname.slice(8), headers, data), r));
      if (this.lines.get(who)! > 4) return send(new Refusal(429, 'ApplicationThrottled', 'Application is over its MailboxConcurrency limit.', { 'Retry-After': '1' }).reply);
      if (headers.authorization !== `Bearer ${this.access}`) return send({ status: 401, body: { error: { code: 'InvalidAuthenticationToken', message: 'Access token has expired or is not yet valid.' } } });
      if (data.length > 4 * 2 ** 20) return send(new Refusal(413, 'RequestEntityTooLarge').reply);
      if (came > this.quiet[0]! && came < this.quiet[1]!) this.early++;
      const path = q.url!.slice('/v1.0'.length), type = headers['content-type'] ?? '';
      const body = !data.length ? undefined : type.startsWith('application/json') ? JSON.parse(data.toString()) : type.startsWith('text/plain') ? mime(data.toString()) : no(415, 'UnsupportedMediaType');
      if (path === '/$batch') { this.requests.push({ method: 'POST', path, headers, body, batched: false }); send(this.act('POST', path, () => null, r) ?? await this.batch(body)); return; }
      send(await this.one(q.method!, path, headers, body, false, r));
    } catch (e) { if (e instanceof Refusal) send(e.reply); else if (!r.destroyed) { console.error('fake Graph', q.method, q.url, e); send({ status: 500, body: { error: { code: 'InternalServerError', message: String(e) } } }); } }
    finally { this.active--; if (who) this.lines.set(who, this.lines.get(who)! - 1); }
  }
  /** Run a request unless a fault has been arranged for it. */
  private act<T>(method: string, path: string, run: () => T, r?: ServerResponse): any {
    const f = this.faults.find(x => x.times > 0 && x.match.test(`${method} ${decodeURIComponent(path)}`));
    if (!f) return run();
    f.times--;
    if (f.act === 'drop') { r?.destroy(); return { status: 0 }; }
    if (f.act === 'lose') { const done = run(); if (done instanceof Promise) return done.then(() => { r?.destroy(); return { status: 0 }; }); r?.destroy(); return { status: 0 }; }
    if (typeof f.act === 'function') { const change = f.act, done = run(); return done instanceof Promise ? done.then(x => change(x as Reply)) : change(done as Reply); }
    if (f.act.status === 429) this.quiet = [Date.now() + 50, Date.now() + Number(f.act.headers?.['Retry-After'] ?? 0) * 1000 - 5]; // what was already on its way doesn't count
    return f.act;
  }
  private async one(method: string, path: string, headers: Record<string, string>, body: any, batched: boolean, r?: ServerResponse): Promise<Reply> {
    this.requests.push({ method, path, headers, body, batched });
    try { return await this.act(method, path, async () => this.route(method, path, headers, body), r); } catch (e) { if (e instanceof Refusal) return e.reply; throw e; }
  }
  private async batch(body: any): Promise<Reply> {
    if (!Array.isArray(body?.requests) || body.requests.length > 20 || !body.requests.length) no(400, 'BadRequest', 'Number of requests must be between 1 and 20.');
    if (new Set(body.requests.map((x: any) => x.id)).size !== body.requests.length) no(400, 'BadRequest', 'Request ids must be unique.');
    const responses: any[] = [];
    for (const x of body.requests) {
      const headers = Object.fromEntries(Object.entries(x.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
      if (!x.url.startsWith('/') || (x.body !== undefined && !/json/.test(headers['content-type'] ?? ''))) no(400, 'BadRequest', 'Invalid batch payload format.');
      const a = await this.one(x.method, x.url, headers, x.body, true);
      responses.unshift({ id: x.id, status: a.status, headers: a.headers ?? {}, body: a.body }); // answers may come in any order
    }
    return { status: 200, body: { responses } };
  }
  private token(form: URLSearchParams): Reply {
    this.refreshes++;
    if (this.revoked || form.get('refresh_token') !== this.refresh) return { status: 400, body: { error: 'invalid_grant', error_description: 'AADSTS700082: The refresh token has expired due to inactivity.' } };
    const asked = (form.get('scope') ?? '').split(' ').filter(s => s.includes('.'));
    if (asked.some(s => !this.approved.has(s))) return { status: 400, body: { error: 'invalid_grant', error_description: 'AADSTS65001: The user or administrator has not consented to use the application with ID \'app-1\'. Send an interactive authorization request for this user and resource.', suberror: 'consent_required' } };
    this.refresh = `refresh-${randomUUID()}`; this.held = new Set(asked);
    return { status: 200, body: { access_token: this.access, refresh_token: this.refresh, expires_in: 3600, token_type: 'Bearer', scope: asked.join(' ') } };
  }

  // ---- change tracking ------------------------------------------------------------------------------------
  private delta(path: string, q: URLSearchParams, headers: Record<string, string>, feed: Feed, o: { allowed: string[]; list: () => string[]; show: (id: string, props: Set<string> | null, q: URLSearchParams) => Json | null; name: (id: string) => string }): Reply {
    const size = Number(/odata\.maxpagesize=(\d+)/.exec(headers.prefer ?? '')?.[1] ?? 10), skip = q.get('$skiptoken'), from = q.get('$deltatoken');
    let t: Token;
    if (skip || from) {
      if ([...q.keys()].length > 1) no(400, 'BadRequest', 'Only the token may be given.');
      const old = this.tokens.get(skip ?? from!);
      if (!old || old.path !== path || old.kind !== (skip ? 'skip' : 'delta')) return no(410, 'SyncStateNotFound', 'The sync state generation is not found.');
      if (skip) t = old;
      else {
        const changed = new Map<string, Set<string> | null>();
        for (const c of feed.log) if (c.seq > old.until) { const had = changed.get(c.id); changed.set(c.id, c.props === null || had === null ? null : new Set([...(had ?? []), ...c.props])); }
        t = { kind: 'skip', path, params: old.params, at: 0, until: this.seq, entries: [...changed].map(([id, props]) => ({ id, props, tracked: true })) };
      }
    } else {
      for (const k of q.keys()) if (!o.allowed.includes(k)) no(400, 'ErrorInvalidUrlQuery', `The following parameters are not supported with change tracking over this resource: '${k}'.`);
      t = { kind: 'skip', path, params: q, at: 0, until: this.seq, entries: o.list().map(id => ({ id, props: null, tracked: false })) };
    }
    const keep = (x: Token) => { const k = randomUUID(); this.tokens.set(k, x); return k; }, link = (kind: string, k: string) => `${this.url}${path}?$${kind}token=${k}`;
    if (this.untidy && t.at === 0 && !skip) return { status: 200, body: { value: [], '@odata.nextLink': link('skip', keep(t)) } };
    const start = this.untidy && t.at ? t.at - 1 : t.at, end = t.at + size, value: Json[] = [];
    for (const e of t.entries.slice(start, end)) { const x = o.show(e.id, e.props, t.params); if (x) value.push(x); else if (e.tracked) value.push({ id: o.name(e.id), '@removed': { reason: 'deleted' } }); }
    return { status: 200, body: { '@odata.context': `${this.url}/$metadata`, value, ...(end < t.entries.length ? { '@odata.nextLink': link('skip', keep({ ...t, at: end })) } : { '@odata.deltaLink': link('delta', keep({ ...t, kind: 'delta', entries: [] })) }) } };
  }

  // ---- addresses ------------------------------------------------------------------------------------------
  private async route(method: string, full: string, headers: Record<string, string>, body: any): Promise<Reply> {
    const [path, query] = [full.split('?')[0]!, new URLSearchParams(full.split('?').slice(1).join('?'))], s = path.split('/').slice(1).map(decodeURIComponent);
    if (path === '/users') return this.directory(method, query, headers);
    const root = s.shift(); if (root === 'users') return this.theirs(method, full, s, headers, body);
    if (root !== 'me') return no(400, 'BadRequest', `Resource not found for the segment '${path}'.`);
    for (const k of query.keys()) if (k.startsWith('$') && !['$select', '$top', '$expand', '$filter', '$orderby', '$skiptoken', '$deltatoken', '$skip'].includes(k)) no(400, 'BadRequest', `Unknown option ${k}`);
    switch (s[0]) {
      case 'mailFolders': return this.mailFolders(method, path, s.slice(1), query, headers, body);
      case 'messages': return this.mail(method, path, s.slice(1), query, headers, body, null);
      case 'sendMail': { if (!Buffer.isBuffer(body)) no(400, 'BadRequest'); const m = await this.create(body, this.folder('drafts').id); this.dispatch(m); return { status: 202 }; }
      case 'calendar': return s[1] || method !== 'GET' ? no(400, 'BadRequest') : { status: 200, body: { id: 'AAk-calendar=', name: 'Calendar', canEdit: true, canShare: true } };
      case 'mailboxSettings': return this.mailboxSettings(method, s.slice(1), body);
      case 'calendarView': case 'events': return this.diary(method, path, s, query, headers, body);
      case 'contactFolders': case 'contacts': return this.people(method, path, s, query, headers, body);
      case 'todo': return this.todo(method, path, s.slice(1), query, headers, body);
      default: return no(400, 'BadRequest', `Resource not found for the segment '${s[0]}'.`);
    }
  }
  /** What is asked about somebody by address. Refusals are worded the way Microsoft words them. */
  private async theirs(method: string, full: string, s: string[], headers: Record<string, string>, body: any): Promise<Reply> {
    const [path, query = ''] = [full.split('?')[0]!, full.split('?').slice(1).join('?')], who = s.shift()!, x = this.others.get(who.toLowerCase()) ?? [...this.others.values()].find(o => o.mail.toLowerCase() === who.toLowerCase()), may = (scope: string) => { if (!this.held.has(scope)) denied(); };
    if (!s.length) { may('User.ReadBasic.All'); return !x ? no(404, 'Request_ResourceNotFound', `Resource '${who}' does not exist or one of its queried reference-property objects are not present.`) : { status: 200, body: Object.fromEntries((new URLSearchParams(query).get('$select') ?? 'displayName,mail').split(',').map(k => [k, k === 'displayName' ? x.name : k === 'mail' ? x.mail : null])) }; }
    if (who.toLowerCase() === this.me.toLowerCase()) return this.route(method, full.replace(/^\/users\/[^/]+/, '/me'), headers, body);
    const calendar = ['calendar', 'calendarView', 'events'].includes(s[0]!), send = s[0] === 'sendMail' || s[2] === 'send';
    if (!calendar && !['mailFolders', 'messages', 'sendMail'].includes(s[0]!)) return denied(); // there's no permission for these in somebody else's mailbox
    may(calendar ? 'Calendars.ReadWrite.Shared' : 'Mail.ReadWrite.Shared'); if (send) may('Mail.Send.Shared');
    if (!x) return no(404, 'ErrorInvalidUser', `The requested user '${who}' is invalid.`);
    const { box, rights } = x, first = rights.refuses;
    if (calendar) {
      if (rights.calendar === 'none') return denied();
      if (s[0] === 'calendar') return { status: 200, body: { id: 'AAk-calendar=', name: 'Calendar', canEdit: rights.calendar === 'write', canShare: false } };
      if (method !== 'GET' && rights.calendar === 'read') return denied();
      if (s[1] === 'delta' && (first.includes('calendar delta') || (first.includes('calendar delta later') && /token=/.test(query)))) return denied();
    } else {
      if (rights.open === 'none') return denied();
      if (rights.open === 'some' && !/^inbox$/i.test(s[1] ?? '')) return no(404, 'ErrorItemNotFound', 'The specified object was not found in the store., Default folder Root not found.');
      if (s[3] === 'delta' && first.includes('mail delta')) return denied();
      if (s.at(-1) === 'permanentDelete' && first.includes('permanentDelete')) return denied();
      // A known issue: "With delegated permissions, createUploadSession succeeds only if the message or event is in the signed-in user's mailbox."
      if (s.at(-1) === 'createUploadSession') return denied();
      if (send && !rights.send) sendAsDenied();
    }
    const before = new Set(box.messages.keys()), sent = box.folder('sentitems').id, a = await box.route(method, `/me/${s.map(encodeURIComponent).join('/')}${query ? `?${query}` : ''}`, headers, body);
    if (send) for (const m of box.in(sent)) if (s[0] === 'sendMail' ? !before.has(m.key) : m.key === /k\d+/.exec(s[1]!)![0]) this.copies(box, m, rights, rights.copy === 'own' ? [this] : rights.copy === 'both' ? [box, this] : rights.copy === 'none' ? [] : [box]);
    // Links lead back to where the question was asked.
    for (const k of ['@odata.nextLink', '@odata.deltaLink']) if (a.body?.[k]) a.body[k] = a.body[k].replace(`${box.url}/me/`, `${this.url}${path.split('/').slice(0, 3).join('/')}/`);
    return a;
  }
  private page(q: URLSearchParams, all: Json[], path: string): Reply {
    const top = Math.min(Number(q.get('$top') ?? 10), 1000), skip = Number(q.get('$skip') ?? 0), next = new URLSearchParams(q);
    next.set('$skip', String(skip + top));
    return { status: 200, body: { value: all.slice(skip, skip + top), ...(skip + top < all.length ? { '@odata.nextLink': `${this.url}${path}?${next}` } : {}) } };
  }

  // ---- settings: automatic replies ------------------------------------------------------------------------
  private repliesJson(): Json {
    const { start, end, ...r } = this.replies, on = (t: number) => ({ dateTime: `${new Date(clock(this.repliesZone, t)).toISOString().slice(0, 19)}.0000000`, timeZone: this.repliesZone });
    return { ...r, scheduledStartDateTime: on(start), scheduledEndDateTime: on(end) };
  }
  private mailboxSettings(method: string, s: string[], body: any): Reply {
    const denied = () => no(403, 'ErrorAccessDenied', 'Access is denied. Check credentials and try again.');
    if (this.settings === 'none') denied();
    if (method === 'GET') {
      if (s[0] === 'timeZone') return { status: 200, body: { value: this.zone } };
      return { status: 200, body: s[0] === 'automaticRepliesSetting' ? this.repliesJson() : s[0] ? no(404, 'NotFound') : { automaticRepliesSetting: this.repliesJson(), timeZone: this.zone } };
    }
    if (method !== 'PATCH' || s.length) no(405, 'MethodNotAllowed');
    if (this.settings === 'read') denied();
    const r = body?.automaticRepliesSetting, next = { ...this.replies }, bad = (m: string) => no(400, 'RequestBodyRead', m);
    if (!r || Object.keys(body).length > 1) return bad('Only automatic replies can be changed here.');
    // "Existing properties that are not included in the request body will maintain their previous values." The names of values may be written with or without capitals.
    const value = (k: string, all: string[]) => { if (k in r) next[k] = all.find(x => x.toLowerCase() === String(r[k]).toLowerCase()) ?? bad(`Requested value '${r[k]}' was not found.`); };
    const time = (k: string, to: string) => { if (!(k in r)) return; if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?$/.test(r[k]?.dateTime ?? '')) bad(`Cannot convert the literal '${r[k]?.dateTime}'.`); if (!(r[k].timeZone in PLACES)) no(400, 'InvalidTimeZone', 'Time Zone settings provided are invalid.'); next[to] = when(r[k]); };
    for (const k of Object.keys(r)) if (!['status', 'externalAudience', 'scheduledStartDateTime', 'scheduledEndDateTime', 'internalReplyMessage', 'externalReplyMessage'].includes(k)) bad(`The property '${k}' does not exist.`);
    value('status', ['disabled', 'alwaysEnabled', 'scheduled']); value('externalAudience', ['none', 'contactsOnly', 'all']);
    time('scheduledStartDateTime', 'start'); time('scheduledEndDateTime', 'end');
    for (const k of ['internalReplyMessage', 'externalReplyMessage']) if (k in r) next[k] = typeof r[k] === 'string' ? r[k] : bad(`${k} is not a string.`);
    // What Exchange says about the same settings elsewhere: the end is after the start and still to come, and replies that go out have a text.
    if (next.status === 'scheduled' && (next.end <= next.start || next.end <= Date.now() || (this.begun === 'refused' && next.start <= Date.now()))) no(400, 'ErrorInvalidScheduledOofDuration', 'The specified duration for scheduled OOF is invalid.');
    if (next.status !== 'disabled' && (!next.internalReplyMessage || (next.externalAudience !== 'none' && !next.externalReplyMessage))) no(400, 'ErrorInvalidUserOofSettings', 'An internal or external reply is missing.');
    this.replies = next;
    return { status: 200, body: { automaticRepliesSetting: this.repliesJson() } };
  }

  // ---- mail -----------------------------------------------------------------------------------------------
  private find(id: string): Msg {
    const m = /^AA([kM])-(k\d+)(?:-(\d+))?=$/.exec(id), x = m && this.messages.get(m[2]!);
    // The ordinary kind of id dies when a message moves.
    return x && (m[1] === 'k' || Number(m[3]) === x.moves) ? x : lost();
  }
  private view(m: Msg, q: URLSearchParams, headers: Record<string, string>, only: Set<string> | null = null): Json {
    const name = (x: Msg) => /IdType="ImmutableId"/.test(headers.prefer ?? '') ? this.id(x.key) : `AAM-${x.key}-${x.moves}=`, wanted = q.get('$select')?.split(',') ?? LISTED, out: Json = { '@odata.etag': `W/"${this.seq}"`, id: name(m) };
    for (const k of wanted) { if (!LISTED.includes(k)) no(400, 'BadRequest', `Could not find a property named '${k}' on type 'Microsoft.OutlookServices.Message'.`); if (k !== 'id' && (!only || only.has(k))) out[k] = k === 'parentFolderId' ? m.folder : k === 'changeKey' ? `CQAAABYA-${m.key}-${m.rev}` : k === 'lastModifiedDateTime' ? new Date().toISOString() : m.props[k]; }
    const expand = q.get('$expand');
    if (expand && !only) {
      if (/^microsoft\.graph\.eventMessage\/event/.test(expand)) { if (m.event) out.event = { id: `AAk-${m.event}=` }; return out; }
      const f = /^singleValueExtendedProperties\(\$filter=(.+)\)$/.exec(expand) ?? no(400, 'BadRequest', `Bad $expand ${expand}`), ids = f[1]!.split(' or ').map(x => tag(/^id eq '(.+)'$/.exec(x.trim())?.[1] ?? no(400, 'BadRequest')));
      const got = ids.filter(i => m.ext.has(i)).map(id => ({ id, value: m.ext.get(id) }));
      if (got.length) out.singleValueExtendedProperties = got;
    }
    return out;
  }
  private filter(q: URLSearchParams, list: Msg[]): Msg[] {
    const f = q.get('$filter');
    if (f) { const m = /^internetMessageId eq '((?:[^']|'')+)'$/.exec(f) ?? no(400, 'ErrorInvalidUrlQueryFilter', f), id = m[1]!.replace(/''/g, "'"); list = list.filter(x => x.props.internetMessageId === id); }
    const o = q.get('$orderby');
    if (o && !/^receivedDateTime desc$/i.test(o)) no(400, 'ErrorInvalidUrlQuery', o);
    return list.sort((a, b) => Date.parse(b.props.receivedDateTime) - Date.parse(a.props.receivedDateTime));
  }
  private async mail(method: string, path: string, s: string[], q: URLSearchParams, headers: Record<string, string>, body: any, folder: Folder | null): Promise<Reply> {
    if (!s.length) {
      if (method === 'GET') return this.page(q, this.filter(q, [...this.messages.values()].filter(m => !folder || m.folder === folder.id)).map(m => this.view(m, q, headers)), folder ? `/me/mailFolders/${folder.id}/messages` : '/me/messages');
      if (method !== 'POST' || body === undefined) no(400, 'BadRequest');
      return { status: 201, body: this.view(await this.create(body, folder?.id ?? this.folder('drafts').id), new URLSearchParams(), headers) };
    }
    const m = this.find(s[0]!), home = this.folders.get(m.folder)!;
    if (s.length === 1) {
      if (method === 'GET') return { status: 200, body: this.view(m, q, headers) };
      if (method === 'DELETE') { if (home.known === 'deleteditems') this.remove(m.key); else this.move(m.key, 'deleteditems'); return { status: 204 }; } // the less convenient of the two ways this is said to work
      if (method !== 'PATCH') no(405, 'Request_BadRequest');
      for (const p of body.singleValueExtendedProperties ?? []) { if (this.noAnswered) no(400, 'ErrorInvalidRequest', 'The property can only be set on a draft.'); m.ext.set(tag(p.id), String(p.value)); }
      const p = Object.fromEntries(Object.entries(body as Json).filter(([k]) => k !== 'singleValueExtendedProperties')); m.rev++;
      for (const k of Object.keys(p)) if (!['isRead', 'flag', 'importance', 'categories'].includes(k) && !(m.props.isDraft && ['subject', 'body', 'toRecipients', 'ccRecipients', 'bccRecipients', 'from'].includes(k))) no(400, 'ErrorInvalidPropertySet', k);
      if (p.flag) p.flag = flag(m.props.flag, p.flag);
      if (p.from && this.other({ ...m, props: p })?.rights.from === 'never') delete p.from;
      if (Object.keys(p).length) this.change(m.key, p); else this.note(home, m.key, null);
      return /return=minimal/.test(headers.prefer ?? '') ? { status: 204 } : { status: 200, body: this.view(m, q, headers) };
    }
    if (method === 'GET' && s[1] === '$value') return { status: 200, body: await this.mimeOf(m) };
    if (method === 'POST' && s[1] === 'move') { const to = this.mailFolder(body?.destinationId ?? no(400, 'BadRequest')); this.move(m.key, to.id); return { status: 201, body: this.view(m, q, headers) }; }
    if (method === 'POST' && s[1] === 'copy') { const to = this.mailFolder(body?.destinationId ?? no(400, 'BadRequest')), key = this.add(to.id, structuredClone(m.props), m.raw), x = this.messages.get(key)!; x.files = m.files; x.ext = new Map(m.ext); return { status: 201, body: this.view(x, q, headers) }; }
    if (method === 'POST' && s[1] === 'permanentDelete') { if (this.noPermanentDelete) no(400, 'BadRequest', "Resource not found for the segment 'permanentDelete'."); this.remove(m.key); return { status: 204 }; }
    if (method === 'POST' && s[1] === 'send') { if (!m.props.isDraft) no(400, 'ErrorInvalidRequest', 'Only drafts can be sent.'); this.dispatch(m); return { status: 202 }; }
    if (method === 'GET' && s[1] === 'attachments' && !s[2]) return this.page(q, [...m.inside, ...m.files].map((f, i) => { const all: Json = { name: f.name, contentType: f.mime, size: f.data.length + 200, isInline: f.inline === true, lastModifiedDateTime: m.props.receivedDateTime }; return { '@odata.type': '#microsoft.graph.fileAttachment', id: `AAk-${m.key}-a${i}=`, ...Object.fromEntries((q.get('$select')?.split(',') ?? Object.keys(all)).filter(k => k !== 'id').map(k => [k, k in all ? all[k] : no(400, 'BadRequest', `Could not find a property named '${k}'`)])) }; }), path);
    if (method === 'POST' && s[1] === 'attachments' && !s[2]) {
      if (body?.['@odata.type'] !== '#microsoft.graph.fileAttachment') no(400, 'BadRequest');
      const data = Buffer.from(body.contentBytes, 'base64'); if (data.length > 3 * 2 ** 20) no(413, 'ErrorAttachmentSizeLimitExceeded');
      m.files.push({ name: body.name, mime: body.contentType, data, cid: body.contentId, inline: body.isInline }); m.props.hasAttachments = true; m.rev++; this.note(home, m.key, null);
      return { status: 201, body: { id: randomUUID() } };
    }
    if (method === 'POST' && s[1] === 'attachments' && s[2] === 'createUploadSession') {
      const a = body?.AttachmentItem ?? no(400, 'BadRequest');
      if (a.attachmentType !== 'file' || !a.name || !(a.size > 0)) no(400, 'BadRequest');
      if (a.size > 150 * 2 ** 20) no(413, 'ErrorAttachmentSizeLimitExceeded');
      const id = randomUUID(); this.uploads.set(id, { msg: m.key, file: { name: a.name, mime: a.contentType, cid: a.contentId, inline: a.isInline }, size: a.size, got: [], at: 0 });
      return { status: 201, body: { uploadUrl: `${this.url.replace('/v1.0', '')}/upload/${id}`, expirationDateTime: new Date(Date.now() + DAY).toISOString(), nextExpectedRanges: ['0-'] } };
    }
    return no(400, 'BadRequest', `Resource not found for the segment '${s[1]}'.`);
  }
  private upload(method: string, id: string, headers: Record<string, string>, data: Buffer): Reply {
    const u = this.uploads.get(id), r = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range'] ?? ''), theirs = [...this.others.values()].find(o => o.box.uploads.has(id));
    if (theirs) return theirs.box.upload(method, id, headers, data);
    if (headers.authorization) return new Refusal(401, 'InvalidAudience', 'Do not send an Authorization header here.').reply;
    if (!u) return new Refusal(404, 'ErrorItemNotFound').reply;
    if (method === 'DELETE') { this.uploads.delete(id); return { status: 204 }; }
    if (method !== 'PUT') return new Refusal(405, 'Request_BadRequest').reply; // asking how far it got is only described for OneDrive
    if (!r || Number(r[1]) !== u.at || Number(r[2]) - Number(r[1]) + 1 !== data.length || Number(r[3]) !== u.size || data.length > 4 * 2 ** 20) return new Refusal(400, 'invalidRange').reply;
    u.got.push(data); u.at += data.length;
    if (u.at < u.size) return { status: 200, body: { expirationDateTime: new Date(Date.now() + DAY).toISOString(), nextExpectedRanges: [`${u.at}`] } };
    const m = this.messages.get(u.msg); if (!m) return new Refusal(404, 'ErrorItemNotFound').reply;
    m.files.push({ ...u.file, data: Buffer.concat(u.got) }); m.props.hasAttachments = true; m.rev++; this.uploads.delete(id);
    return { status: 201, headers: { Location: `${this.url}/x` } };
  }
  private async create(body: Buffer | Json, folder: string): Promise<Msg> {
    const now = new Date().toISOString().replace(/\.\d+Z/, 'Z');
    let p: Json, raw: Buffer | null = null, files: File[] = [], inside: File[] = [];
    const ext = new Map<string, string>();
    if (Buffer.isBuffer(body)) {
      raw = body;
      const m = await simpleParser(raw, { skipImageLinks: true }), refs = [m.references ?? []].flat();
      p = { subject: m.subject ?? '', from: recipients(m.from)[0] ?? null, toRecipients: recipients(m.to), ccRecipients: recipients(m.cc), bccRecipients: recipients(m.bcc), replyTo: recipients(m.replyTo), body: m.html ? { contentType: 'html', content: m.html } : { contentType: 'text', content: m.text ?? '' }, bodyPreview: (m.text ?? '').slice(0, 255), internetMessageId: m.messageId ?? `<${randomUUID()}@contoso.com>`, conversationId: `conv-${refs[0] ?? m.messageId}`, hasAttachments: m.attachments.some(a => !a.related), receivedDateTime: now };
      inside = m.attachments.map(a => ({ name: a.filename ?? '', mime: a.contentType, data: a.content, cid: a.cid, inline: a.related }));
    } else {
      const { singleValueExtendedProperties: props = [], attachments = [], ...rest } = body;
      if (rest.flag) rest.flag = flag({}, rest.flag);
      for (const x of props) ext.set(tag(x.id), String(x.value));
      for (const k of Object.keys(rest)) if (!LISTED.includes(k)) no(400, 'BadRequest', `The property '${k}' does not exist on type 'microsoft.graph.message'.`);
      files = attachments.map((a: any) => ({ name: a.name, mime: a.contentType, data: Buffer.from(a.contentBytes, 'base64'), cid: a.contentId, inline: a.isInline }));
      p = { subject: '', internetMessageId: `<${randomUUID()}@contoso.com>`, conversationId: randomUUID(), bodyPreview: '', hasAttachments: files.length > 0, receivedDateTime: ext.get('SystemTime 0xe06')?.replace(/\.\d+Z/, 'Z') ?? now, ...rest };
    }
    const flags = Number(ext.get('Integer 0xe07') ?? 8);
    const key = this.add(folder, { ...p, isDraft: Boolean(flags & 8), isRead: ext.has('Integer 0xe07') ? Boolean(flags & 1) : true }, raw), m = this.messages.get(key)!;
    for (const [k, v] of ext) m.ext.set(k, v);
    m.files = files; m.inside = inside; m.ext.set('Integer 0xe08', String(raw?.length ?? 1000));
    if (Buffer.isBuffer(body) && folder === this.folder('drafts').id && (this.other(m)?.rights.from ?? 'kept') !== 'kept') m.props.from = { emailAddress: { name: 'Me', address: this.me } };
    return m;
  }
  /** What was sent for somebody else, taken from where it lies and filed where it belongs. */
  private copies(lies: GraphServer, m: Msg, { copyAfter }: Rights, to: GraphServer[]) {
    const file = () => { for (const s of to) if (s !== lies || copyAfter) { const c = s.messages.get(s.add('sentitems', structuredClone(m.props), m.raw))!; c.files = m.files; c.inside = m.inside; } };
    if (!to.includes(lies) || copyAfter) lies.remove(m.key);
    if (copyAfter) setTimeout(file, copyAfter).unref(); else file();
  }
  /** Somebody else whose address is in From, in the mailbox of the person signed in. */
  private other(m: Msg) { const from = m.props.from?.emailAddress?.address?.toLowerCase(); return from && from !== this.me.toLowerCase() ? [...this.others.values()].find(o => o.mail.toLowerCase() === from) ?? null : undefined; }
  /** Off it goes, and a moment later it turns up in Sent Items. */
  private dispatch(m: Msg) {
    const other = this.other(m);
    if (other !== undefined && (!other?.rights.send || !this.held.has('Mail.Send.Shared'))) sendAsDenied();
    const all = ['toRecipients', 'ccRecipients', 'bccRecipients'].flatMap(k => m.props[k] ?? []).map((r: any) => r.emailAddress.address);
    if (!all.length) no(400, 'ErrorInvalidRecipients', 'At least one recipient is not valid.');
    this.delivered.push({ from: m.props.from?.emailAddress.address ?? this.me, to: all, raw: m.raw ?? Buffer.alloc(0), files: m.files });
    this.change(m.key, { isDraft: false, isRead: true, receivedDateTime: new Date().toISOString().replace(/\.\d+Z/, 'Z') }); this.move(m.key, 'sentitems');
    if (other) this.copies(this, m, other.rights, other.rights.copy === 'both' ? [this, other.box] : other.rights.copy === 'none' ? [] : [this]);
  }
  private async mimeOf(m: Msg): Promise<Buffer> {
    if (m.raw && !m.files.length) return m.raw;
    const people = (k: string) => (m.props[k] ?? []).map((r: any) => r.emailAddress), body = m.props.body, c = new MailComposer({
      from: m.props.from?.emailAddress, to: people('toRecipients'), cc: people('ccRecipients'), subject: m.props.subject, messageId: m.props.internetMessageId, date: new Date(m.props.receivedDateTime), ...(body?.contentType === 'html' ? { html: body.content } : { text: body?.content ?? `${m.props.bodyPreview}\nThe full text of ${m.key}.` }),
      attachments: [...m.inside, ...m.files].map(f => ({ filename: f.name, contentType: f.mime, content: f.data, cid: f.cid })),
    });
    return m.raw = await c.compile().build();
  }

  // ---- mail folders ----------------------------------------------------------------------------------------
  private mailFolder(id: string): Folder { return this.folders.get(id) ?? [...this.folders.values()].find(f => f.known === id.toLowerCase()) ?? no(404, 'ErrorItemNotFound', 'The specified folder could not be found in the store.'); }
  private folderJson(f: Folder, q: URLSearchParams): Json {
    const mine = [...this.messages.values()].filter(m => m.folder === f.id), all: Json = { displayName: f.name, parentFolderId: f.parent ?? 'AQMk-root=', childFolderCount: [...this.folders.values()].filter(x => x.parent === f.id && !x.hidden).length, totalItemCount: mine.length, unreadItemCount: mine.filter(m => !m.props.isRead).length, isHidden: f.hidden === true, sizeInBytes: 0 };
    return { ...(f.search ? { '@odata.type': '#microsoft.graph.mailSearchFolder' } : {}), id: f.id, ...Object.fromEntries((q.get('$select')?.split(',') ?? Object.keys(all)).filter(k => k !== 'id').map(k => [k, k in all ? all[k] : no(400, 'BadRequest', `Could not find a property named '${k}'`)])) };
  }
  private async mailFolders(method: string, path: string, s: string[], q: URLSearchParams, headers: Record<string, string>, body: any): Promise<Reply> {
    const children = (parent: string | null) => [...this.folders.values()].filter(f => f.parent === parent && !f.hidden).map(f => this.folderJson(f, q));
    const make = (parent: string | null) => { if (!body?.displayName) no(400, 'BadRequest'); if ([...this.folders.values()].some(f => f.parent === parent && f.name.toLowerCase() === body.displayName.toLowerCase())) no(409, 'ErrorFolderExists', 'A folder with the specified name already exists.'); return { status: 201, body: this.folderJson(this.addFolder(body.displayName, parent), q) }; };
    if (!s.length) return method === 'GET' ? this.page(q, children(null), path) : make(null);
    if (/^(msgfolderroot|AQMk-root=)$/i.test(s[0]!) && s.length === 1 && method === 'GET') return { status: 200, body: { id: 'AQMk-root=' } };
    const f = this.mailFolder(s[0]!), within = (x: Folder | undefined, id: string): boolean => !!x && (x.id === id || within(this.folders.get(x.parent ?? ''), id));
    const free = (f: Folder, parent: string | null, name: string) => { if ([...this.folders.values()].some(x => x !== f && x.parent === parent && x.name.toLowerCase() === name.toLowerCase())) no(409, 'ErrorFolderExists', 'A folder with the specified name already exists.'); };
    if (s.length === 1) {
      if (method === 'GET') return { status: 200, body: this.folderJson(f, q) };
      if (f.known) no(403, 'ErrorDeleteDistinguishedFolder', 'Distinguished folders cannot be changed.');
      if (method === 'PATCH') { free(f, f.parent, body.displayName); f.name = body.displayName; return { status: 200, body: this.folderJson(f, q) }; }
      if (method === 'DELETE') { const bin = this.folder('deleteditems'); if (within(f, bin.id)) this.dropFolder(f.id); else f.parent = bin.id; return { status: 204 }; }
    }
    if (s[1] === 'move' && method === 'POST') {
      if (f.known) no(403, 'ErrorMoveDistinguishedFolder', 'Distinguished folders cannot be moved.');
      const to = typeof body?.destinationId !== 'string' ? no(400, 'BadRequest') : /^(msgfolderroot|AQMk-root=)$/i.test(body.destinationId) ? null : this.mailFolder(body.destinationId);
      if (to && within(to, f.id)) no(400, 'ErrorMoveCopyFailed', 'A folder cannot be moved into itself or one of its subfolders.');
      free(f, to?.id ?? null, f.name); f.parent = to?.id ?? null; return { status: 200, body: this.folderJson(f, q) };
    }
    if (s[1] === 'childFolders') return method === 'GET' ? this.page(q, children(f.id), path) : make(f.id);
    if (s[1] === 'permanentDelete' && method === 'POST') { if (this.noPermanentDelete) no(400, 'BadRequest'); this.dropFolder(f.id); return { status: 204 }; }
    if (s[1] === 'messages' && s[2] === 'delta' && method === 'GET') {
      if (this.noExtended && q.has('$expand')) no(400, 'ErrorInvalidUrlQuery', 'The query is not supported.');
      if (q.has('$orderby') && !/^receivedDateTime desc$/i.test(q.get('$orderby')!)) no(400, 'ErrorInvalidUrlQuery');
      const known = (id: string) => { const m = this.messages.get(id); return m?.folder === f.id ? m : null; }, imm = /IdType="ImmutableId"/.test(headers.prefer ?? '');
      return this.delta(path, q, headers, f, { allowed: ['$select', '$expand', '$top', '$orderby', '$filter', 'changeType'], list: () => this.in(f.id).sort((a, b) => Date.parse(b.props.receivedDateTime) - Date.parse(a.props.receivedDateTime)).map(m => m.key), show: (id, props, p) => { const m = known(id); return m && this.view(m, p, headers, props); }, name: id => imm ? this.id(id) : `AAM-${id}-0=` });
    }
    if (s[1] === 'messages') return this.mail(method, path, s.slice(2), q, headers, body, f);
    return no(400, 'BadRequest', path);
  }

  // ---- calendar --------------------------------------------------------------------------------------------
  private worked = new WeakMap<Ev, { key: string; turns: Map<number, { start: number; end: number }> }>();
  /** Every time an event happens, by number, or by date for those that repeat by a pattern. */
  private turns(e: Ev): Map<number, { start: number; end: number }> {
    const r = e.props.recurrence, { start, end } = e.props, key = JSON.stringify([r, start, end]), have = this.worked.get(e);
    if (r && have?.key === key) return have.turns;
    if (!r) return new Map(Array.from({ length: e.every ? e.count! : 1 }, (_, i) => [i, { start: at(start) + (e.every ?? 0) * i * DAY, end: at(end) + (e.every ?? 0) * i * DAY }]));
    const { type, interval, daysOfWeek = [], dayOfMonth, index, month, firstDayOfWeek = 'sunday' } = r.pattern, first = Date.parse(r.range.startDate), time = Date.parse(`${start.dateTime.slice(0, 19)}Z`) % DAY, long = Date.parse(`${end.dateTime.slice(0, 19)}Z`) - Date.parse(`${start.dateTime.slice(0, 19)}Z`), out = new Map<number, { start: number; end: number }>();
    const back = (d: number) => (new Date(d).getUTCDay() - WEEK.indexOf(firstDayOfWeek) + 7) % 7, week0 = first - back(first) * DAY, f = new Date(first);
    for (let d = first; d < first + 1500 * DAY && out.size < (r.range.type === 'numbered' ? r.range.numberOfOccurrences : 5000) && (r.range.type !== 'endDate' || d <= Date.parse(r.range.endDate)); d += DAY) {
      const x = new Date(d), n = x.getUTCDate(), last = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate(), months = (x.getUTCFullYear() - f.getUTCFullYear()) * 12 + x.getUTCMonth() - f.getUTCMonth(), day = (k: number) => WEEK[new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), k)).getUTCDay()]!;
      const all = Array.from({ length: last }, (_, k) => k + 1).filter(k => daysOfWeek.includes(day(k))), nth = n === (index === 'last' ? all.at(-1) : all[['first', 'second', 'third', 'fourth'].indexOf(index ?? 'first')]);
      const fits = type === 'daily' ? (d - first) / DAY % interval === 0 : type === 'weekly' ? (d - back(d) * DAY - week0) / DAY / 7 % interval === 0 && daysOfWeek.includes(day(n)) : /Yearly$/.test(type) ? x.getUTCMonth() + 1 === month && (x.getUTCFullYear() - f.getUTCFullYear()) % interval === 0 && (type === 'relativeYearly' ? nth : n === Math.min(dayOfMonth, last)) : months % interval === 0 && (type === 'relativeMonthly' ? nth : n === Math.min(dayOfMonth, last));
      if (fits) out.set(dateNo(d), { start: when({ dateTime: new Date(d + time).toISOString(), timeZone: start.timeZone }), end: when({ dateTime: new Date(d + time + long).toISOString(), timeZone: end.timeZone }) });
    }
    this.worked.set(e, { key, turns: out });
    return out;
  }
  private repeats = (e: Ev) => Boolean(e.every || e.props.recurrence);
  private span(e: Ev, i?: number) { const own = e.changed.get(i!), t = this.turns(e), turn = i === undefined ? [...t.values()][0]! : t.get(i)!; return own?.start ? { start: at(own.start), end: at(own.end) } : turn; }
  private eventJson(id: string, headers: Record<string, string>, whole = false): Json | null {
    const [key, n] = id.split('.'), e = this.events.get(key!), i = Number(n ?? 0);
    if (!e || (n !== undefined && (e.cancelled.has(i) || !this.turns(e).has(i)))) return null;
    if (!/outlook\.timezone="UTC"/.test(headers.prefer ?? '')) no(400, 'TestExpectsUtc', 'Outlookout should always ask for UTC.');
    const { start, end } = this.span(e, n === undefined ? undefined : i), when = { start: dt(start), end: dt(end) }, name = `AAk-${id}=`, master = `AAk-${key}=`;
    const body = /outlook\.body-content-type="text"/.test(headers.prefer ?? '') && /html/i.test(e.props.body.contentType) ? { contentType: 'text', content: String(e.props.body.content).replace(/<[^>]+>/g, '') } : e.props.body;
    const zone = e.props.recurrence ? { originalStartTimeZone: e.props.start.timeZone, originalEndTimeZone: e.props.end.timeZone } : {};
    if (n === undefined) return { ...e.props, body, ...zone, ...when, id: name, type: this.repeats(e) ? 'seriesMaster' : 'singleInstance', seriesMasterId: null, recurrence: e.every ? { pattern: { type: 'daily', interval: e.every }, range: { type: 'numbered', startDate: dt(start).dateTime.slice(0, 10), numberOfOccurrences: e.count } } : e.props.recurrence ?? null };
    // Unchanged occurrences come bare from the change feed; their details are the series'.
    const { recurrence: _, ...rest } = e.props, own = e.changed.get(i);
    return own || whole ? { ...rest, body, ...zone, ...own, ...when, originalStart: new Date(this.turns(e).get(i)!.start).toISOString().replace('.000Z', 'Z'), id: name, type: own ? 'exception' : 'occurrence', seriesMasterId: master } : { id: name, type: 'occurrence', seriesMasterId: master, ...when };
  }
  private inWindow(id: string, from: number, to: number) { const [key, n] = id.split('.'), e = this.events.get(key!); if (!e) return false; const hits = (i?: number) => { if (i !== undefined && !this.turns(e).has(i)) return false; const s = this.span(e, i); return s.start < to && s.end > from; }; return n !== undefined ? hits(Number(n)) : this.repeats(e) ? [...this.turns(e).keys()].some(hits) : hits(); }
  private eventId(id: string) { const m = /^AAk-(e\d+(?:\.\d+)?)=$/.exec(id); return m && this.eventJson(m[1]!, { prefer: 'outlook.timezone="UTC"' }) ? m[1]! : lost(); }
  /** What the documentation says a pattern and its range must have. */
  private pattern(r: Json, start: Json, fresh: boolean) {
    const p = r.pattern ?? {}, needs: Record<string, string[]> = { daily: [], weekly: ['daysOfWeek'], absoluteMonthly: ['dayOfMonth'], relativeMonthly: ['daysOfWeek', 'index'], absoluteYearly: ['dayOfMonth', 'month'], relativeYearly: ['daysOfWeek', 'index', 'month'] };
    if (!(p.type in needs) || !(p.interval >= 1) || needs[p.type]!.some(k => p[k] === undefined || p[k].length === 0) || (p.daysOfWeek ?? []).some((d: string) => !WEEK.includes(d))) no(400, 'ErrorInvalidRecurrencePattern', JSON.stringify(p));
    const g = r.range ?? {}, date = /^\d{4}-\d\d-\d\d$/; if (!['endDate', 'noEnd', 'numbered'].includes(g.type) || !date.test(g.startDate ?? '') || (g.type === 'endDate' && !(date.test(g.endDate ?? '') && g.endDate >= g.startDate)) || (g.type === 'numbered' && !(g.numberOfOccurrences > 0))) no(400, 'ErrorInvalidRecurrenceRange', JSON.stringify(g));
    if (fresh && g.startDate !== start.dateTime.slice(0, 10)) no(400, 'ErrorInvalidRecurrenceRange', 'startDate must be the same as the start of the event.');
  }
  private dates(e: Ev) { return [...this.turns(e).keys()].filter(i => !e.cancelled.has(i)).map(i => `${e.key}.${i}`); }
  private diary(method: string, path: string, s: string[], q: URLSearchParams, headers: Record<string, string>, body: any): Reply {
    if (s[0] === 'calendarView') {
      const range = (p: URLSearchParams) => [Date.parse(p.get('startDateTime') ?? ''), Date.parse(p.get('endDateTime') ?? '')] as [number, number];
      const all = (p: URLSearchParams, masters: boolean) => { const [a, b] = range(p); if (!(a < b)) no(400, 'ErrorInvalidParameter', 'startDateTime and endDateTime are required.'); return [...this.events.values()].flatMap(e => this.repeats(e) ? [...(masters ? [e.key] : []), ...this.dates(e)] : [e.key]).filter(id => this.inWindow(id, a, b)); };
      if (s[1] !== 'delta') return this.page(q, all(q, false).map(id => ({ ...this.eventJson(id.split('.')[0]!, headers), ...this.eventJson(id, headers) })), path);
      return this.delta(path, q, headers, this.calendar, { allowed: ['startDateTime', 'endDateTime'], list: () => all(q, true), show: (id, _p, p) => this.inWindow(id, ...range(p)) ? this.eventJson(id, headers) : null, name: id => `AAk-${id}=` });
    }
    const check = (b: Json) => {
      if (b.recurrence) { this.pattern(b.recurrence, b.start ?? this.events.get(this.eventId(s[1]!))!.props.start, 'start' in b); b = { ...b, recurrence: structuredClone(b.recurrence) }; }
      for (const k of Object.keys(b)) if (!['recurrence', 'subject', 'body', 'start', 'end', 'isAllDay', 'location', 'showAs', 'categories', 'isReminderOn', 'reminderMinutesBeforeStart', 'attendees', 'transactionId'].includes(k)) no(400, 'BadRequest', k);
      if (b.showAs && !['free', 'tentative', 'busy', 'oof', 'workingElsewhere'].includes(b.showAs)) no(400, 'BadRequest');
      if (b.start || b.end) { const from = b.isAllDay ? at : when, [x, y] = [from(b.start), from(b.end)]; if (y < x) no(400, 'ErrorCalendarEndDateIsEarlierThanStartDate'); if (b.isAllDay && (!/T00:00:00/.test(b.start.dateTime) || !/T00:00:00/.test(b.end.dateTime) || y - x < DAY)) no(400, 'ErrorInvalidRequest', 'The start and end of an all-day event need to be set to midnight.'); }
      // The server keeps whole days as days, whatever the time zone they were given in.
      return b.isAllDay && b.start ? { ...b, start: { ...b.start, timeZone: 'UTC' }, end: { ...b.end, timeZone: 'UTC' } } : b;
    };
    if (!s[1]) {
      if (method === 'GET') { const m = /^iCalUId eq '(.+)'$/.exec(q.get('$filter') ?? '') ?? no(400, 'ErrorInvalidUrlQueryFilter'); return this.page(q, [...this.events.values()].filter(e => e.props.iCalUId === m[1]).map(e => ({ id: `AAk-${e.key}=` })), path); }
      if (!body.start || !body.end) no(400, 'ErrorInvalidRequest');
      const twin = body.transactionId && [...this.events.values()].find(e => e.props.transactionId === body.transactionId);
      if (twin && this.sameTransaction === 'refuse') no(409, 'ErrorDuplicateTransactionId', 'The TransactionId in the request has already been used to create a different event.');
      return { status: 201, body: this.eventJson(twin ? twin.key : this.addEvent(check(body)), headers)! };
    }
    const id = this.eventId(s[1]), key = id.split('.')[0]!, e = this.events.get(key)!;
    if (s[2] === 'instances') {
      const a = Date.parse(q.get('startDateTime') ?? ''), b = Date.parse(q.get('endDateTime') ?? ''); if (!(a < b) || !this.repeats(e) || id.includes('.')) no(400, 'ErrorInvalidParameter');
      return this.page(q, this.dates(e).filter(i => this.inWindow(i, a, b)).map(i => this.eventJson(i, headers, true)!), path);
    }
    if (s[2]) {
      if (method !== 'POST' || !['accept', 'tentativelyAccept', 'decline'].includes(s[2])) no(400, 'BadRequest');
      if (e.props.isOrganizer) no(400, 'ErrorInvalidRequest', "Your request can't be completed. You need to be an attendee.");
      this.answers.push({ event: key, how: s[2] });
      if (s[2] === 'decline') this.dropEvent(key); else this.changeEvent(key, { showAs: s[2] === 'accept' ? 'busy' : 'tentative', responseStatus: { response: s[2] === 'accept' ? 'accepted' : 'tentativelyAccepted', time: new Date().toISOString() } });
      return { status: 202 };
    }
    if (method === 'GET') return { status: 200, body: this.eventJson(id, { prefer: headers.prefer?.includes('timezone') ? headers.prefer : 'outlook.timezone="UTC"' })! };
    if (method === 'DELETE') { if (id.includes('.')) this.cancelOccurrence(key, Number(id.split('.')[1])); else this.dropEvent(key); return { status: 204 }; }
    if ('transactionId' in body) no(400, 'ErrorInvalidRequest', 'transactionId cannot be changed.');
    if (id.includes('.')) {
      const i = Number(id.split('.')[1]), all = [...this.turns(e).keys()].filter(k => !e.cancelled.has(k)), n = all.indexOf(i), p = check(body), on = (k: number | undefined) => k === undefined ? null : Math.floor(this.span(e, k).start / DAY);
      if (p.start && ((on(all[n - 1]) ?? -1e9) >= Math.floor(at(p.start) / DAY) || (on(all[n + 1]) ?? 1e9) <= Math.floor(at(p.start) / DAY))) no(400, 'ErrorOccurrenceCrossingBoundary', 'Modified occurrence is crossing or overlapping adjacent occurrence.');
      this.changeOccurrence(key, i, { ...e.changed.get(i), ...p });
    } else {
      const p = check(body), was = this.repeats(e) ? this.dates(e) : [], times = 'start' in p || JSON.stringify(p.recurrence?.pattern) !== JSON.stringify(e.props.recurrence?.pattern);
      if (e.every && 'recurrence' in p) { delete e.every; delete e.count; }
      if ('recurrence' in p && times) { e.changed.clear(); e.cancelled.clear(); }
      this.changeEvent(key, p); if (p.recurrence === null) delete e.props.recurrence;
      if ('recurrence' in p) for (const i of new Set([...was, ...e.props.recurrence ? this.dates(e) : []])) this.note(this.calendar, i, null);
    }
    return { status: 200, body: this.eventJson(id, headers)! };
  }

  // ---- the directory -----------------------------------------------------------------------------------------
  private directory(method: string, q: URLSearchParams, headers: Record<string, string>): Reply {
    if (method !== 'GET' || !this.approved.has('User.ReadBasic.All') || !this.held.has('User.ReadBasic.All')) no(403, 'Authorization_RequestDenied', 'Insufficient privileges to complete the operation.');
    for (const k of q.keys()) if (!['$select', '$top', '$filter', '$orderby', '$search', '$count'].includes(k)) no(400, 'Request_UnsupportedQuery', `Unrecognized query argument specified: '${k}'.`);
    const search = q.get('$search'), filter = q.get('$filter'), order = q.get('$orderby'), top = Number(q.get('$top') ?? 100), eventual = headers.consistencylevel === 'eventual', wide = eventual && q.get('$count') === 'true';
    if (search !== null && !eventual) no(400, 'Request_UnsupportedQuery', "Request with $search query parameter only works through MSGraph with a special request header: 'ConsistencyLevel: eventual'");
    if (search !== null && !wide) no(400, 'Request_UnsupportedQuery', '$count=true is required with $search.');
    if (filter && order && !wide) no(400, 'Request_UnsupportedQuery', 'Sorting not supported for current query.');
    if (order && !/^(displayName|userPrincipalName)( desc)?$/.test(order)) no(400, 'Request_UnsupportedQuery', 'Sorting not supported for current query.');
    if (!(top >= 1 && top <= 999)) no(400, 'Request_BadRequest', 'Invalid page size specified. Must be between 1 and 999 inclusive.');
    const pick = q.get('$select')?.split(',') ?? ['id', 'displayName', 'mail', 'userPrincipalName', 'jobTitle', 'officeLocation', 'businessPhones', 'mobilePhone', 'givenName', 'surname'];
    for (const k of pick) if (!(k in NOBODY)) no(400, 'Request_BadRequest', `Could not find a property named '${k}' on type 'microsoft.graph.user'.`);
    const basic = ['id', 'displayName', 'givenName', 'surname', 'mail', 'userPrincipalName', 'photo', 'securityIdentifier'], beyond = pick.filter(k => !basic.includes(k));
    if (beyond.length && this.beyondBasic === 'refused') no(403, 'Authorization_RequestDenied', 'Insufficient privileges to complete the operation.');
    let match = (_: User): boolean => true;
    if (search !== null) match = searchOf(search);
    if (filter) { const m = /^mail eq '((?:[^']|'')*)' or userPrincipalName eq '((?:[^']|'')*)'$/.exec(filter) ?? no(400, 'Request_UnsupportedQuery', 'Unsupported or invalid query filter clause specified.'), is = (a: string | null, b: string) => a !== null && loosely(a) === loosely(b.replace(/''/g, "'")); match = u => is(u.mail, m[1]!) || is(u.userPrincipalName, m[2]!); }
    const found = this.users.map(u => ({ ...NOBODY, id: `id-${u.userPrincipalName}`, ...u })).filter(match); if (order) found.sort((a, b) => a.displayName.localeCompare(b.displayName));
    const value = found.slice(0, top).map(u => Object.fromEntries(pick.map(k => [k, beyond.includes(k) && this.beyondBasic === 'empty' ? k === 'businessPhones' ? [] : null : u[k as keyof User]])));
    return { status: 200, body: { '@odata.context': `${this.url}/$metadata#users`, ...(wide ? { '@odata.count': found.length } : {}), value, ...(found.length > top ? { '@odata.nextLink': `${this.url}/users?$skiptoken=more` } : {}) } };
  }

  // ---- contacts and To Do ------------------------------------------------------------------------------------
  private marked(q: URLSearchParams, items: Item[]) { const f = q.get('$filter'); if (!f) return items; const m = /^singleValueExtendedProperties\/Any\(ep: ep\/id eq '(.+)' and ep\/value eq '(.+)'\)$/.exec(f) ?? no(400, 'ErrorInvalidUrlQueryFilter', f); return items.filter(i => i.singleValueExtendedProperties?.some((p: any) => p.id === m[1] && p.value === m[2])); }
  private itemJson(x: Item, q: URLSearchParams, only: Set<string> | null = null): Json { const pick = q.get('$select')?.split(','), { singleValueExtendedProperties: _, ...rest } = x; return Object.fromEntries(Object.entries(rest).filter(([k]) => k === 'id' || ((!pick || pick.includes(k)) && (!only || only.has(k))))); }
  private people(method: string, path: string, s: string[], q: URLSearchParams, _h: Record<string, string>, body: any): Reply {
    const blank = { displayName: '', givenName: '', surname: '', companyName: '', jobTitle: '', emailAddresses: [], businessPhones: [], homePhones: [], mobilePhone: null, businessAddress: {}, homeAddress: {}, otherAddress: {}, personalNotes: '' };
    const check = (b: Json) => { for (const k of Object.keys(b)) if (!(k in blank) && k !== 'singleValueExtendedProperties') no(400, 'BadRequest', k); return b; };
    if (s[0] === 'contactFolders') {
      if (!s[1]) return this.page(q, [...this.contacts.keys()].filter(k => k !== 'contacts-main').map(id => ({ id })), path);
      const id = s[1] === 'contacts' && this.namedContacts ? 'contacts-main' : s[1], b = this.bag('contacts', id);
      if (!s[2]) return { status: 200, body: { id } };
      return this.delta(path, q, _h, b, { allowed: ['$select'], list: () => [...b.items.keys()], show: (i, props, p) => { const x = b.items.get(i); return x ? this.itemJson(x, p, props) : null; }, name: i => i });
    }
    const main = this.contacts.get('contacts-main')!;
    if (!s[1]) {
      if (method === 'GET') return this.page(q, this.marked(q, [...main.items.values()]).map(x => ({ id: x.id, parentFolderId: 'contacts-main', ...this.itemJson(x, q) })), path);
      return { status: 201, body: this.itemJson(main.items.get(this.putItem('contacts', 'contacts-main', { ...blank, ...check(body) }))!, new URLSearchParams()) };
    }
    const home = [...this.contacts].find(([, b]) => b.items.has(s[1]!)) ?? lost();
    if (method === 'DELETE') { this.dropItem('contacts', s[1]); return { status: 204 }; }
    if (method === 'PATCH') { if (!body.displayName) no(400, 'OutlookoutShouldSendDisplayName'); this.putItem('contacts', home[0], check(body), s[1]); }
    return { status: 200, body: this.itemJson(home[1].items.get(s[1])!, q) };
  }
  private todo(method: string, path: string, s: string[], q: URLSearchParams, headers: Record<string, string>, body: any): Reply {
    if (s[0] !== 'lists') no(400, 'BadRequest');
    if (!s[1]) return { status: 200, body: { value: [...this.lists].map(([id, l]) => ({ id, displayName: l.name, wellknownListName: l.known })) } };
    const b = this.bag('lists', s[1]);
    if (s[3] === 'delta') return this.delta(path, q, headers, b, { allowed: ['$select', '$top', '$expand'], list: () => [...b.items.keys()], show: (i, props, p) => { const x = b.items.get(i); return x ? this.itemJson(x, p, props) : null; }, name: i => i });
    if (!s[3]) {
      if (method === 'GET') return this.page(q, this.marked(q, [...b.items.values()]).map(x => this.itemJson(x, q)), path);
      if (body.dueDateTime) at(body.dueDateTime);
      return { status: 201, body: this.itemJson(b.items.get(this.putItem('lists', s[1], { title: '', status: 'notStarted', importance: 'normal', body: { content: '', contentType: 'text' }, ...body }))!, q) };
    }
    const x = b.items.get(s[3]) ?? lost();
    if (method === 'DELETE') { this.dropItem('lists', x.id); return { status: 204 }; }
    if (method === 'PATCH') { if (body.body && body.body.contentType !== 'html') no(400, 'invalidRequest', 'Only HTML is supported.'); if (body.dueDateTime) at(body.dueDateTime); this.putItem('lists', s[1], body, x.id); }
    return { status: 200, body: this.itemJson(b.items.get(x.id)!, q) };
  }
}
function mime(text: string): Buffer { if (!/^[A-Za-z0-9+/=\r\n]+$/.test(text)) no(400, 'ErrorMimeContentInvalidBase64String', 'Invalid base64 string for MIME content.'); return Buffer.from(text, 'base64'); }

// ---- searching the directory ----------------------------------------------------------------------------------------
export interface User { displayName: string; userPrincipalName: string; mail: string | null; id?: string; givenName?: string | null; surname?: string | null; jobTitle?: string | null; department?: string | null; officeLocation?: string | null; companyName?: string | null; businessPhones?: string[]; mobilePhone?: string | null }
const NOBODY: Required<User> = { displayName: '', userPrincipalName: '', mail: null, id: '', givenName: null, surname: null, jobTitle: null, department: null, officeLocation: null, companyName: null, businessPhones: [], mobilePhone: null };
/** It takes letters with and without accents for the same. */
const loosely = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
/** "Extracts words using spaces, numbers, different casing, and symbols", and also combines those with only symbols between them. */
const tokens = (s: string) => s.split(/\s+/).flatMap(w => { const parts = w.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').match(/[\p{L}\p{M}]+|\p{N}+/gu) ?? []; return [...parts, ...(/[^\p{L}\p{M}\p{N}]/u.test(w) ? [w.replace(/[^\p{L}\p{M}\p{N}]/gu, '')] : [])]; }).filter(Boolean).map(loosely);
/** "clause" AND ("clause" OR "clause"), each "property:text" with quotes and backslashes escaped. Anything else is refused. */
function searchOf(text: string): (u: User) => boolean {
  if (text.includes('&')) no(400, 'BadRequest', "Unrecognized query argument specified: ''."); // a known issue of theirs
  const bad = () => no(400, 'Request_BadRequest', `Syntax error in $search: ${text}`), parts: string[] = [];
  for (let at = 0; at < text.length;) { const m = /^(?:"(?:[^"\\]|\\["\\])*"|AND(?=[\s(])|OR(?=[\s(])|[()]|\s+)/.exec(text.slice(at)) ?? bad(); if (m[0].trim()) parts.push(m[0]); at += m[0].length; }
  let i = 0;
  const either = (): (u: User) => boolean => { let a = both(); while (parts[i] === 'OR') { i++; const x = a, b = both(); a = u => x(u) || b(u); } return a; };
  const both = (): (u: User) => boolean => { let a = one(); while (parts[i] === 'AND') { i++; const x = a, b = one(); a = u => x(u) && b(u); } return a; };
  const one = (): (u: User) => boolean => {
    const p = parts[i++]; if (p === '(') { const a = either(); if (parts[i++] !== ')') bad(); return a; }
    const m = /^"(\w+):([^]+)"$/.exec(p ?? '') ?? bad(), field = m[1] as keyof User, want = m[2]!.replace(/\\(.)/g, '$1');
    if (!['displayName', 'givenName', 'surname', 'mail', 'userPrincipalName'].includes(field)) no(400, 'Request_UnsupportedQuery', `Property '${field}' isn't searchable.`);
    if (field !== 'displayName') return u => typeof u[field] === 'string' && loosely(u[field] as string).startsWith(loosely(want));
    const words = tokens(want); if (!words.length) bad();
    return u => { const have = tokens(u.displayName); return words.every(w => have.some(h => h.startsWith(w))); };
  };
  const all = either(); if (i !== parts.length) bad();
  return all;
}

// ---- a Outlookout account connected to it -----------------------------------------------------------------------
export class Connected {
  server: GraphServer; store: MailStore; account: string; provider!: GraphProvider;
  secret: Secret;
  arrived: { ids: number[]; folder: string; first: boolean }[] = [];
  statuses: Partial<AccountStatus>[] = [];
  refused: string[] = [];
  /** Outlookout is closed after this many more pauses. */
  stopIn = Infinity;
  private stopper = new AbortController();
  private mailbox?: string; private owner?: Connected;
  constructor(server: GraphServer, dir: string, shared?: { owner: Connected; address: string }) {
    this.server = server; this.secret = { refreshToken: server.refresh, accessToken: server.access, expires: Date.now() + 3_600_000 }; this.owner = shared?.owner; this.mailbox = shared?.address;
    this.store = shared?.owner.store ?? new MailStore(dir); this.account = this.store.addAccount({ kind: 'graph', email: shared?.address ?? server.me, name: shared ? 'Info' : 'Me', config: shared ? { sharedFrom: shared.owner.account } : {} }); this.reopen();
  }
  /** Somebody else's mailbox, opened next to one's own with the same sign-in. */
  shared(address: string, o: Parameters<GraphServer['share']>[1] = {}) {
    const x = this.server.share(address, o); for (const s of SHARED) { this.server.approved.add(s); this.server.held.add(s); } this.secret = { ...this.secret, scopes: [...this.server.held].join(' ') };
    return Object.assign(new Connected(this.server, '', { owner: this, address }), { box: x.box, rights: x.rights });
  }
  /** As if Outlookout had been closed and started again. */
  reopen() {
    this.stopper.abort(); this.stopper = new AbortController(); this.stopIn = Infinity;
    const { store, account: accountId } = this;
    const ctx: Context = {
      store, accountId, signal: this.stopper.signal, secret: async () => (this.owner ?? this).secret, saveSecret: async s => { (this.owner ?? this).secret = s; }, status: s => { this.statuses.push(s); }, arrived: (ids, folder, first) => { this.arrived.push({ ids, folder: folder.name, first }); },
      breathe: async () => { if (--this.stopIn < 0) { this.stopper.abort(); throw new MailError('offline', 'Stopping'); } await new Promise(r => setImmediate(r)); await this.flush(); },
    };
    return this.provider = new GraphProvider(ctx, { mailbox: this.mailbox, clientId: 'app-1', baseUrl: this.server.url, endpoints: { authorize: '', token: this.server.loginUrl } });
  }
  /** Send waiting changes as the manager does. */
  async flush() {
    for (let op = this.store.nextOp(this.account); op; op = this.store.nextOp(this.account)) {
      try { await this.provider.execute(op); } catch (e) { if (!(e instanceof MailError) || !['gone', 'rejected'].includes(e.kind)) throw e; if (e.kind === 'rejected') { this.refused.push(`${op.kind}: ${e.message}`); if (op.kind === 'move') this.store.undoMove(op); this.store.opDone(op.id); for (const f of [op.payload.from, op.payload.to]) if (typeof f === 'number') this.store.setFolderState(f, { cursor: null, modseq: null, complete: false }); } }
      this.store.opDone(op.id);
    }
  }
  async sync(quick = false) { await this.flush(); await this.provider.sync(quick); }
  folder(name: string) { const f = this.store.folders(this.account).find(x => x.role === name) ?? this.store.folders(this.account).find(x => x.name === name); if (!f) throw new Error(`No folder ${name}`); return f; }
  in(name: string) { return this.store.page({ folder: this.folder(name).id, filter: 'all', sort: 'date', desc: true }, 0, 100_000); }
  msg(key: string) { const r = this.store.db.get<{ id: number }>('SELECT id FROM messages WHERE account_id=? AND remote_id=?', this.account, this.server.id(key)); return r ? this.store.message(r.id) : null; }
  async body(key: string) { const m = this.msg(key)!, raw = await this.provider.fetchBody(m); this.store.saveBodies([{ id: m.id, raw }]); return raw; }
}
export async function connect(t: TestContext): Promise<Connected> {
  const server = await new GraphServer().start(), dir = mkdtempSync(path.join(tmpdir(), 'outlookout-graph-')), c = new Connected(server, dir);
  t.after(async () => { await c.provider.close(); await server.close(); c.store.close(); rmSync(dir, { recursive: true, force: true }); });
  return c;
}
