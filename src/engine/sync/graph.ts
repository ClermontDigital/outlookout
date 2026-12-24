import { dayText } from '../../shared/days.ts';
import type { FlagState, FolderRole, Importance } from '../../shared/types.ts';
import { ago } from '../clock.ts';
import { MailError, type Context, type Envelope, type Provider } from '../provider.ts';
import { parseMail, textOf, type Parsed, type Part } from '../mime.ts';
import { sha256 } from '../store/content.ts';
import { isDamage, type Row } from '../store/db.ts';
import type { FolderRec, MessageRec, Op, OpKind, RemoteFolder, RemoteMessage, RemoteState } from '../store/mailstore.ts';
import { busy, GraphError, GraphHttp, sleep, toError, type Call, type GraphOptions, type Reply } from './graph-http.ts';
import { asJson, fileJson, flagStatus, header, isSealed, split, without } from './graph-mime.ts';
import { dayOf, GraphPim } from './graph-pim.ts';

export type { GraphOptions } from './graph-http.ts';

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE, PAGE = 100, POLL = 20_000;
/**
 * How often folders are asked for changes. Microsoft allows 10,000 requests in ten minutes for a mailbox. The Inbox, Drafts and
 * up to NEAR folders in use take part in every round, which is about 200. The rest take turns, at most TURNS in a full pass,
 * which is 400 more: with 200 folders everything is at most five minutes behind, with 2,000 less than an hour.
 */
const NEAR = 5, IN_USE = 15 * MINUTE, TURNS = 200, REFUSED = 6 * 60 * MINUTE;
const SIMPLE_LIMIT = 3_000_000; // a request may be 4 MB, and base64 adds a third
const HOPELESS = 10; // times in a row, each with its own pauses and repeats
const FILE_LIMIT = 150 * 2 ** 20, CHUNK = 12 * 320 * 1024;
const FIELDS = 'internetMessageId,conversationId,subject,from,toRecipients,ccRecipients,bccRecipients,replyTo,receivedDateTime,bodyPreview,isRead,isDraft,flag,importance,hasAttachments,categories';
/** Two things Outlook knows but Graph has no field for: how big a message is, and whether it was replied to or forwarded. */
const SIZE = 0x0e08, LAST_VERB = 0x1081;
const EXTRAS = `singleValueExtendedProperties($filter=id eq 'Integer 0x0E08' or id eq 'Integer 0x1081')`;
const WELL_KNOWN: [FolderRole, string][] = [['inbox', 'inbox'], ['drafts', 'drafts'], ['sent', 'sentitems'], ['trash', 'deleteditems'], ['junk', 'junkemail'], ['archive', 'archive']];
/** Outlook's own housekeeping. The Outbox shown in Outlookout is Outlookout's. */
const SKIPPED = ['outbox', 'syncissues', 'searchfolders'];
const FOLDER_FIELDS = '$top=100&$select=displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount';
const MESSAGE_KEYS = new Set(['id', 'isRead', 'flag', 'importance', 'categories', 'singleValueExtendedProperties', 'singleValueExtendedProperties@odata.context']);
/** A category, so that it is seen in the list of messages, here and in Outlook. */
const OURS = 'From this computer';
const DRAFTS = '/me/mailFolders/drafts/messages';
/** What is noted about a message that has gone. */
const SENT = 'sent';
/** For this long after a try, not finding the message says nothing: the server's own copy can take a while to appear. */
const LATE = 5 * MINUTE;
/** How long the server gets to file its own copy of what was sent from a shared mailbox. */
const PATIENCE = 5000;
const enc = encodeURIComponent;
const quote = (s: string) => enc(`'${s.replace(/'/g, "''")}'`);
const verb = (item: any, tag: number): number | undefined => { const p = item.singleValueExtendedProperties?.find((x: any) => parseInt(String(x.id).split(' ')[1] ?? '', 16) === tag); return p ? Number(p.value) : undefined; };
const person = (r: any) => ({ name: r?.emailAddress?.name ?? '', address: r?.emailAddress?.address ?? '' });
const writeBegun = (b: Begun) => `${b.id}${b.had === undefined ? '' : `,${b.had}`}`, readBegun = (s: string): Begun => { const [id, had] = s.split(','); return { id: id!, had: had === undefined ? undefined : Number(had) }; };
/** Who a message is for, and what it says, the same whether we wrote it or the server tells us. */
const readers = (p: Parsed) => [p.to, p.cc, p.bcc].flatMap(l => l.map(a => a.address.toLowerCase() || a.name).sort());
const gist = (subject: string, text: string, to: string[]) => JSON.stringify([...[subject, text].map(s => s.replace(/\s+/g, ' ').trim()), to.join()]);
/** Which version of a draft is on its way up: what it says, the names of its files, and of those that go along at once. */
type Uploading = { op: number; id: string; gist: string; names: string[]; first: string[] };
const within = (some: string[], all: string[]) => { const left = [...all]; return some.every(n => { const i = left.indexOf(n); if (i >= 0) left.splice(i, 1); return i >= 0; }); };
const same = (a: string[], b: string[]) => a.length === b.length && within(a, b);
/** How a draft is mentioned to the person. */
const named = (subject?: string) => subject ? `The draft “${subject}”` : 'A draft without a subject';
const people = (r: any) => (Array.isArray(r) ? r : []).map(person).filter(a => a.address || a.name);
const flagOf = (f: any): FlagState => f?.flagStatus === 'flagged' ? 1 : f?.flagStatus === 'complete' ? 2 : 0;
/** Of a completed message only what happened to it is certain, so the days stay as they are here. */
const flagDays = (f: any) => f?.flagStatus === 'flagged' ? { flagStart: f.startDateTime ? dayOf(f.startDateTime) : null, flagDue: f.dueDateTime ? dayOf(f.dueDateTime) : null } : {};
const importanceOf = (i: any): Importance => i === 'high' ? 2 : i === 'low' ? 0 : 1;
const answered = (item: any) => { const v = verb(item, LAST_VERB); return v === undefined ? {} : { isAnswered: v === 102 || v === 103, isForwarded: v === 104 }; };
/** Whether an attachment got there. */
const UNCLEAR = 'unclear';
/** The server has forgotten where we were up to, so the folder has to be read again from the top. */
const lostPlace = (e: unknown) => e instanceof GraphError && (e.status === 410 || /syncStateNotFound|syncStateInvalid|resyncRequired|ErrorInvalidSyncStateData/i.test(e.code));
const UNREAD_INBOX = 'Microsoft 365 is having trouble with your Inbox. New mail still arrives, but changes made on other devices may take a while to show.';
/** A draft on the server that isn't complete yet, and how many attachments it had before ours were added. */
type Begun = { id: string; had?: number };
type Place = { mode: 'next' | 'check' | 'delta'; link: string } | null;
const place = (f: FolderRec): Place => { const m = /^(next|check|delta) (.+)$/.exec(f.cursor ?? ''); return m ? { mode: m[1] as 'next', link: m[2]! } : null; };

export class GraphProvider implements Provider {
  private ctx: Context;
  private http: GraphHttp;
  private pim: GraphPim;
  private started = Date.now();
  private seen = new Map<number, Set<string>>();
  private counts = new Map<string, string>();
  private known = new Map<string, string>();
  private expected = 0;
  private later: Set<string> | null = null;
  private early = new Set<number>();
  private plain = false;
  private noPurge = false;
  /** Microsoft doesn't say whether changes in a shared mailbox can be asked for. If it won't have it, folders are gone through by hand. */
  private byHand = false;
  private checkedInbox = 0;
  private walked = 0;
  private left = 0;
  private sentDue = 0;
  private shown = 0;
  private trouble: GraphError | null = null;
  /** Folders being read again from the top because the server lost our place. */
  private again = new Set<number>();
  /** Folders that can't be read just now, and when to try again. */
  private resting = new Map<number, { times: number; until: number }>();
  private failing = { op: 0, times: 0 };
  private spare = 1000;
  private spareAt = Date.now();

  private o: GraphOptions;
  /** The mailbox of whoever opened this shared one, for what can only be done there. */
  private own: GraphProvider | null = null;

  constructor(ctx: Context, o: GraphOptions) { this.ctx = ctx; this.o = o; this.http = new GraphHttp(ctx, o); this.pim = new GraphPim(ctx, this.http); }
  private get id() { return this.ctx.accountId; }
  private get store() { return this.ctx.store; }
  private kv(key: string) { return `graph:${this.id}:${key}`; }
  private find(role: FolderRole) { return this.store.folders(this.id).find(f => f.role === role && f.remoteId); }
  private rec(id: number): FolderRec | null { try { return this.store.folder(id); } catch { return null; } }

  async close() { this.http.close(); await this.own?.close(); }
  async wait(ms: number, signal: AbortSignal) { await sleep(Math.min(ms, this.sentDue > Date.now() ? 3000 : POLL), AbortSignal.any([signal, this.http.signal])).catch(() => {}); }

  // ---- fetching what changed there ------------------------------------------------------------------
  async sync(quick: boolean) {
    this.trouble = null;
    await this.catchUp();
    const inbox = this.find('inbox'), sent = this.find('sent');
    if (quick && inbox?.complete) {
      this.left = 0;
      await this.turn(inbox, Infinity);
      if (sent && this.sentDue > Date.now()) await this.turn(sent, Infinity);
      await this.peek(this.near());
      // Something left a folder elsewhere: find out where it went now rather than at the next full pass.
      if (this.left && Date.now() - this.walked > MINUTE / 2) { await this.folders(); for (const f of this.due(false)) if (f.role !== 'inbox') await this.turn(f, Infinity); }
    } else {
      await this.folders();
      let todo = this.due(true);
      const near = this.near().filter(f => !todo.some(x => x.id === f.id));
      const step = async (f: FolderRec, pages: number) => { if (await this.turn(f, pages)) todo = todo.filter(x => x.id !== f.id); };
      if (todo[0]?.role === 'inbox') await step(todo[0], 20);
      await this.peek(near);
      await this.pim.sync();
      // The newest of everything first, then the rest a stretch at a time, so no folder waits for another to finish.
      for (let pages = 5; todo.length; pages = 20) for (const f of todo) await step(f, pages);
      const idle = this.tracked().filter(f => Date.now() - (f.syncedAt ?? 0) > MINUTE);
      await this.peek(idle.sort((a, b) => (a.syncedAt ?? 0) - (b.syncedAt ?? 0)).slice(0, TURNS));
    }
    if (this.http.mailbox) await this.twice();
    if (this.trouble) throw this.trouble;
  }

  private rests(f: FolderRec) { return (this.resting.get(f.id)?.until ?? 0) > Date.now(); }
  /** Folders worth reading: anything unfinished, or whose counts moved. */
  private due(all: boolean): FolderRec[] {
    const now = this.store.folders(this.id).filter(f => f.remoteId && this.counts.has(f.remoteId) && (!this.rests(f) || f.role === 'inbox') && (!f.complete || place(f)?.mode !== 'delta' || f.modseq !== this.counts.get(f.remoteId!) || (all && f.role === 'inbox')));
    const rank = (f: FolderRec) => f.role === 'inbox' ? 0 : f.role === 'sent' ? 1 : f.role === 'drafts' ? 2 : f.role === 'trash' ? 4 : f.role === 'junk' ? 5 : 3;
    return now.sort((a, b) => rank(a) - rank(b));
  }
  /** Folders that are up to date as far as we know. */
  private tracked() { return this.store.folders(this.id).filter(f => f.remoteId && f.role !== 'inbox' && f.complete && place(f)?.mode === 'delta' && !this.rests(f)); }
  /** Where a change made elsewhere should show at once: drafts, which may be written on two devices, and what the person is looking at. Counts don't give those changes away. */
  private near() {
    const all = this.tracked(), used = this.store.viewed.filter((v, i) => !i || Date.now() - v.at < IN_USE).flatMap(v => all.filter(f => f.id === v.id && f.role !== 'drafts')).slice(0, NEAR);
    return [...all.filter(f => f.role === 'drafts'), ...used];
  }
  /** Ask about folders where nothing is expected, twenty in one go. Only those with news are read. */
  private async peek(list: FolderRec[]) {
    for (let at = 0; at < list.length; at += 20) {
      await this.ctx.breathe();
      const some = list.slice(at, at + 20).flatMap(f => { const now = this.rec(f.id), p = now && place(now); return now?.remoteId && p?.mode === 'delta' && p.link.startsWith(this.http.base) ? [{ f: now, url: p.link.slice(this.http.base.length) }] : []; });
      const r = some.length > 1 ? await this.http.batch(some.map(x => ({ method: 'GET', url: x.url, prefer: `odata.maxpagesize=${PAGE}` }))) : [];
      const news: FolderRec[] = [];
      this.store.db.tx(() => { for (const [i, { f }] of some.entries()) {
        const x = r[i]?.status === 200 ? r[i]!.body : null, delta = x?.['@odata.deltaLink'];
        if (delta && !x.value.length) { this.store.setFolderState(f.id, { cursor: `delta ${delta}`, syncedAt: Date.now() }); this.rested(f); } else news.push(f);
      } });
      for (const f of news) await this.turn(f, Infinity);
      await this.glance();
    }
  }

  /** Read some pages of a folder. True when it's up to date, or can't be read just now. */
  private async turn(folder: FolderRec, pages: number): Promise<boolean> {
    for (let i = 0; i < pages; i++) {
      await this.ctx.breathe();
      const f = this.rec(folder.id);
      if (!f?.remoteId) return true;
      if (this.rests(f)) { if (f.role !== 'inbox') return true; await this.newest(f); this.trouble = new GraphError('retry', UNREAD_INBOX); return true; }
      try {
        if (await this.page(f)) return true;
      } catch (e) {
        if (!(e instanceof GraphError) || !['gone', 'rejected'].includes(e.kind)) throw e;
        if (e.kind === 'gone' && !lostPlace(e)) return true; // deleted elsewhere; the next look at the folder list will notice
        // One folder in difficulty mustn't hold up the others. Reading still works in a full mailbox even when tracking changes doesn't.
        const inbox = f.role === 'inbox';
        this.rest(f, e);
        if (inbox) { this.trouble = lostPlace(e) ? new GraphError('retry', UNREAD_INBOX) : e; await this.newest(f); }
        return true;
      }
      if (f.role !== 'inbox') await this.glance();
      this.progress();
    }
    return false;
  }
  /** Leave a folder be for a while: hours if it was refused, otherwise longer each time. */
  private rest(f: FolderRec, e: GraphError) {
    const times = (this.resting.get(f.id)?.times ?? 0) + 1, lost = lostPlace(e), key = this.kv(`refused:${f.id}`);
    this.resting.set(f.id, { times, until: f.role === 'inbox' && !lost ? 0 : Date.now() + (lost ? Math.min(MINUTE * 2 ** (times - 1), 60 * MINUTE) : REFUSED) });
    if (f.role === 'inbox' || (lost && times < 5) || this.store.kv(key)) return;
    this.store.setKv(key, '1');
    this.store.vault.note('problem', `The folder “${f.name}” in ${this.me().address} can't be read at the moment, so what is new in it doesn't show here. Everything else goes on as usual, and Outlookout tries again every few hours.${lost ? '' : ` ${e.message}`}`);
  }
  private rested(f: FolderRec) { const key = this.kv(`refused:${f.id}`); this.resting.delete(f.id); if (this.store.kv(key)) this.store.setKv(key, null); }
  private progress() {
    if (Date.now() - this.shown < 500) return;
    const mine = this.store.folders(this.id);
    if (mine.every(f => f.complete || !f.remoteId || this.rests(f))) return;
    this.shown = Date.now();
    const done = mine.reduce((n, f) => n + (f.remoteId ? f.total : 0), 0);
    this.ctx.status({ state: 'syncing', message: 'Downloading your mail…', progress: { done: Math.min(done, this.expected), total: Math.max(this.expected, 1) } });
  }
  /** During a long download, keep new mail coming in. */
  private async glance() {
    if (Date.now() - this.checkedInbox < POLL) return;
    const inbox = this.find('inbox');
    if (!inbox) return;
    if (inbox.complete) await this.turn(inbox, Infinity); else await this.newest(inbox);
  }
  private async newest(f: FolderRec) {
    this.checkedInbox = Date.now();
    let r: any;
    try { r = await this.http.get(`/me/mailFolders/${enc(f.remoteId!)}/messages?$top=50&$orderby=receivedDateTime%20desc&${this.wanted()}`); }
    catch (e) { if (!(e instanceof GraphError) || e.kind !== 'rejected') throw e; this.trouble = e; return; }
    const [fresh, older] = [true, false].map(x => r.value.filter((m: any) => (Date.parse(m.receivedDateTime) > this.started) === x));
    this.take(f, fresh, false); this.take(f, older, !f.complete);
  }

  private wanted() { return `$select=${FIELDS}${this.plain ? '' : `&$expand=${enc(EXTRAS)}`}`; }
  /** One page of changes, stored before our place in the list is. True when there's nothing more for now. */
  private async page(f: FolderRec): Promise<boolean> {
    if (f.role === 'inbox') this.checkedInbox = Date.now();
    let at = place(f);
    if (at?.mode === 'check' && !this.seen.has(f.id)) at = null; // restarted part way through checking, so start again
    if (!at) {
      // Anything already here has to be checked against the full list, or mail deleted meanwhile would linger.
      if (this.store.db.get('SELECT 1 FROM messages WHERE folder_id=? AND remote_id IS NOT NULL LIMIT 1', f.id)) this.seen.set(f.id, new Set()); else this.seen.delete(f.id);
    }
    const seen = at?.mode === 'next' || at?.mode === 'delta' ? undefined : this.seen.get(f.id);
    const all = `/me/mailFolders/${enc(f.remoteId!)}/messages`, order = '$orderby=receivedDateTime%20desc', link = at?.link ?? (this.byHand ? `${all}?$top=${PAGE}&${order}&${this.wanted()}` : `${all}/delta?${this.wanted()}&${order}`), tracked = /\/delta\W/.test(link);
    let r: any;
    try { r = await this.http.get(link, { prefer: `odata.maxpagesize=${PAGE}` }); }
    catch (e) {
      if (this.http.mailbox && tracked && e instanceof GraphError && e.status === 403 && await this.http.get(`${all}?$top=1&$select=id`).then(() => true, () => false)) { this.byHand = true; this.seen.delete(f.id); this.store.setFolderState(f.id, { cursor: null, modseq: null }); return false; }
      if (lostPlace(e)) {
        this.seen.delete(f.id); this.store.setFolderState(f.id, { cursor: null, modseq: null });
        if (at && !this.again.has(f.id)) { this.again.add(f.id); return false; } // once. A server that keeps forgetting is given time
      }
      if (!at && !this.plain && e instanceof GraphError && e.status === 400) { this.plain = true; return false; }
      throw e;
    }
    this.take(f, r.value, !f.complete, seen);
    if (!tracked && at?.mode === 'delta') { // the newest have been looked at. If there are more or fewer than there were, so is everything else
      const same = f.modseq === this.counts.get(f.remoteId!); this.store.setFolderState(f.id, same ? { syncedAt: Date.now() } : { cursor: null }); return same;
    }
    const next = r['@odata.nextLink'], delta = r['@odata.deltaLink'] ?? (tracked ? undefined : this.http.address(`${all}?$top=${PAGE}&${order}&${this.wanted()}`));
    if (next) { this.store.setFolderState(f.id, { cursor: `${seen ? 'check' : 'next'} ${next}` }); return false; }
    if (!delta) throw new GraphError('retry', 'Microsoft 365 is busy. Trying again shortly.', { code: 'noDeltaLink' });
    if (seen) await this.prune(f, seen);
    this.seen.delete(f.id); this.again.delete(f.id);
    this.rested(f);
    this.store.setFolderState(f.id, { cursor: `delta ${delta}`, complete: true, syncedAt: Date.now(), modseq: this.counts.get(f.remoteId!) });
    return true;
  }

  /** Remote ids with a change of ours still waiting to go. */
  private held(): Set<string> {
    if (!this.store.pendingOps(this.id)) return new Set();
    return new Set(this.store.db.all<Row>('SELECT m.remote_id r FROM ops o JOIN messages m ON m.id=o.message_id WHERE o.account_id=? AND m.remote_id IS NOT NULL UNION SELECT remote_key FROM ops WHERE account_id=? AND remote_key IS NOT NULL', this.id, this.id).map(r => r.r));
  }
  /** Put a page of messages, changes and removals into the store. */
  private take(f: FolderRec, items: any[], first: boolean, seen?: Set<string>) {
    const last = new Map<string, any>();
    for (const m of items) { const had = last.get(m.id); last.delete(m.id); last.set(m.id, had && !had['@removed'] && !m['@removed'] ? { ...had, ...m } : m); }
    if (!last.size) return;
    const ids = [...last.keys()], held = this.held(), marks = ids.map(() => '?').join(',');
    const have = new Map(this.store.db.all<Row>(`SELECT remote_id r, size, folder_id f FROM messages WHERE account_id=? AND remote_id IN (${marks})`, this.id, ...ids).map(r => [r.r as string, r]));
    const moved = new Set(this.store.db.all<Row>(`SELECT remote_id r FROM departed WHERE account_id=? AND remote_id IN (${marks})`, this.id, ...ids).map(r => r.r));
    const full: RemoteMessage[] = [], states: RemoteState[] = [], gone: string[] = [], look: string[] = [], ours = f.role === 'drafts' ? this.unfinished() : null;
    for (const m of last.values()) {
      if (ours?.has(m.id)) { look.push(m.id); seen?.add(m.id); continue; }
      if (held.has(m.id)) look.push(m.id);
      if (m['@removed']) { seen?.delete(m.id); gone.push(m.id); continue; }
      seen?.add(m.id);
      if ('receivedDateTime' in m && 'subject' in m) full.push(this.message(m, have.get(m.id)?.size));
      // Only what changed is mentioned. Anything more than a mark on a message we have is worth reading in full.
      else if (have.has(m.id) && Object.keys(m).every(k => k.startsWith('@') || MESSAGE_KEYS.has(k))) states.push({ remoteId: m.id, isRead: m.isRead, flag: 'flag' in m ? flagOf(m.flag) : undefined, ...flagDays(m.flag), importance: 'importance' in m ? importanceOf(m.importance) : undefined, categories: m.categories, ...answered(m) });
      else look.push(m.id);
    }
    // Remember these first: if we stop here, reading them again is harmless and missing them isn't.
    if (look.length) this.lookAgain(look);
    const added = full.length ? this.store.upsert(f.id, full) : [];
    if (states.length) this.store.updateStates(this.id, states);
    if (gone.length) { this.left += gone.filter(i => have.get(i)?.f === f.id).length; this.store.removeRemote(f.id, gone); }
    if (added.length && f.role === 'sent') this.sentDue = 0;
    const fresh = moved.size ? this.store.messages(added).filter(m => !moved.has(m.remoteId)).map(m => m.id) : added;
    if (fresh.length) this.ctx.arrived(fresh, f, first);
  }
  private message(m: any, size?: number): RemoteMessage {
    const from = person(m.from ?? m.sender), me = this.me();
    return {
      remoteId: m.id, messageId: m.internetMessageId ?? null, conversation: m.conversationId ?? null, subject: m.subject ?? '', from: from.address || from.name ? from : me,
      to: people(m.toRecipients), cc: people(m.ccRecipients), bcc: people(m.bccRecipients), replyTo: people(m.replyTo), received: Date.parse(m.receivedDateTime) || Date.now(), size: verb(m, SIZE) ?? size ?? 0,
      preview: (m.bodyPreview ?? '').replace(/\s+/g, ' ').trim(), isRead: m.isRead === true, flag: flagOf(m.flag), ...flagDays(m.flag), ...answered(m), isDraft: m.isDraft === true, importance: importanceOf(m.importance), hasAttachments: m.hasAttachments === true, categories: m.categories ?? [],
    };
  }
  private me() { const a = this.store.account(this.id); return { name: a.name, address: a.email }; }

  /** The server listed everything in the folder. Drop what it didn't list, asking about each unless there are very many. */
  private async prune(f: FolderRec, seen: Set<string>) {
    let missing = this.store.remoteIds(f.id).map(r => r.remoteId).filter(r => !seen.has(r));
    if (missing.length > 1000) {
      // One wrong answer mustn't empty a folder, so check that the server's own count agrees with its list.
      const { totalItemCount: n } = await this.http.get(`/me/mailFolders/${enc(f.remoteId!)}?$select=totalItemCount`);
      if (n > seen.size * 1.05 + 50) { this.seen.delete(f.id); this.store.setFolderState(f.id, { cursor: null, modseq: null }); throw new GraphError('retry', 'Microsoft 365 sent an incomplete list of messages. Trying again shortly.', { code: 'shortList' }); }
    }
    if (missing.length && missing.length <= 1000) {
      const r = await this.http.batch(missing.map(m => ({ method: 'GET', url: `/me/messages/${enc(m)}?$select=parentFolderId` })));
      const moved = missing.filter((_, i) => r[i]!.status === 200 && r[i]!.body?.parentFolderId !== f.remoteId);
      if (moved.length) this.lookAgain(moved); // the folder it is in may have mentioned it long ago
      missing = missing.filter((m, i) => r[i]!.status === 404 || moved.includes(m));
    }
    if (missing.length) this.store.removeRemote(f.id, missing);
  }

  // ---- messages to look at again, once our own change has gone through ---------------------------------
  private lookList() { return this.later ??= new Set(JSON.parse(this.store.kv(this.kv('look')) ?? '[]') as string[]); }
  private lookAgain(ids: string[]) { const l = this.lookList(), n = l.size; for (const i of ids) l.add(i); if (l.size !== n) this.saveLook(); }
  private saveLook() { const l = this.lookList(); this.store.setKv(this.kv('look'), l.size ? JSON.stringify([...l]) : null); }
  private async catchUp() {
    this.drafts();
    await this.abandoned();
    const list = this.lookList();
    if (!list.size) return;
    const held = new Set([...this.held(), ...this.unfinished()]), ids = [...list].filter(i => !held.has(i));
    for (let at = 0; at < ids.length; at += 100) {
      await this.ctx.breathe();
      const some = ids.slice(at, at + 100), r = await this.http.batch(some.map(i => ({ method: 'GET', url: `/me/messages/${enc(i)}?${this.wanted().replace('$select=', '$select=parentFolderId,')}` })));
      const folders = new Map(this.store.folders(this.id).filter(f => f.remoteId).map(f => [f.remoteId!, f]));
      some.forEach((id, i) => {
        const x = r[i]!;
        if (x.status === 200) { const f = folders.get(x.body.parentFolderId); if (f) this.take(f, [x.body], !f.complete); }
        else if (x.status === 404) { const m = this.store.db.get<Row>('SELECT folder_id f FROM messages WHERE account_id=? AND remote_id=?', this.id, id); if (m) this.store.removeRemote(m.f, [id]); }
      });
      const still = this.held();
      some.forEach((id, i) => { if ([200, 404].includes(r[i]!.status) && !still.has(id)) list.delete(id); });
      this.saveLook();
    }
  }

  // ---- folders ----------------------------------------------------------------------------------------
  /** Read the whole folder tree. Anything short of all of it is thrown away, since a missing folder means a deleted one. */
  private async folders() {
    // Not every mailbox has them all, and one may be made later, so those we don't have are asked for each time.
    const names = [...WELL_KNOWN.map(w => w[1]), ...SKIPPED].filter(n => !this.known.has(n)), asked = await this.http.batch(names.map(n => ({ method: 'GET', url: `/me/mailFolders/${n}?$select=id` })));
    // Only "there is no such folder" may count as that. A wrong guess here gives a second Deleted Items, and mail filed there goes nowhere.
    for (const x of asked) if (x.status !== 200 && (x.status < 400 || x.status >= 500 || ['auth', 'retry'].includes(toError(x).kind))) throw new GraphError('retry', 'Microsoft 365 is busy. Trying again shortly.', { status: x.status, retryAfter: toError(x).retryAfter });
    names.forEach((n, i) => { if (asked[i]!.status === 200) this.known.set(n, asked[i]!.body.id); });
    const skip = new Set(SKIPPED.map(n => this.known.get(n))), roles = new Map(WELL_KNOWN.map(([role, n]) => [this.known.get(n), role]));
    const found: any[] = [], add = (list: any[]) => { const ok = list.filter(f => !skip.has(f.id) && !/searchfolder/i.test(f['@odata.type'] ?? '')); found.push(...ok); return ok.filter(f => f.childFolderCount > 0); };
    const top = await this.http.all(`/me/mailFolders?${FOLDER_FIELDS}`);
    for (let parents = add(top); parents.length;) {
      const r = await this.http.batch(parents.map(p => ({ method: 'GET', url: `/me/mailFolders/${enc(p.id)}/childFolders?${FOLDER_FIELDS}` }))), next: any[] = [];
      for (const x of r) {
        if (x.status === 404) continue;
        if (x.status !== 200) throw new GraphError('retry', 'Microsoft 365 is busy. Trying again shortly.', { status: x.status });
        next.push(...add(x.body.value), ...(x.body['@odata.nextLink'] ? add(await this.http.all(x.body['@odata.nextLink'])) : []));
      }
      parents = next;
    }
    if (!this.known.get('inbox') || !found.some(f => f.id === this.known.get('inbox'))) throw new GraphError('retry', 'Microsoft 365 didn\'t return the folder list. Trying again shortly.', { code: 'noInbox' });
    await this.missing(found, skip);
    if (!this.known.has('archive')) { const a = top.find(f => /^archive$/i.test(f.displayName)); if (a) roles.set(a.id, 'archive'); }
    this.counts = new Map(found.map(f => [f.id, `${f.totalItemCount}/${f.unreadItemCount}`]));
    this.expected = found.reduce((n, f) => n + f.totalItemCount, 0);
    this.walked = Date.now();
    this.store.syncFolders(this.id, found.map((f): RemoteFolder => ({ remoteId: f.id, parentRemoteId: f.parentFolderId ?? null, name: f.displayName, role: roles.get(f.id) ?? null })));
    // One of ours that was waiting to be made there, and has been made by someone else.
    for (const f of this.store.folders(this.id)) {
      const twin = f.role && f.role !== 'outbox' && !f.remoteId && this.find(f.role), { db } = this.store; if (!twin) continue;
      if (f.total || f.favorite || db.get("SELECT 1 FROM folders WHERE parent_id=? UNION ALL SELECT 1 FROM ops WHERE account_id=? AND ? IN (json_extract(payload,'$.to'), json_extract(payload,'$.folderId'))", f.id, this.id, f.id)) this.linkFolder(f.id, twin.remoteId!); else db.run('DELETE FROM folders WHERE id=?', f.id);
    }
  }
  /** Losing a folder means losing the mail in it, so if one we know isn't listed, ask for it by name before believing that. */
  private async missing(found: any[], skip: Set<string | undefined>) {
    const listed = new Set<string>(found.map(f => f.id)), lost = this.store.folders(this.id).filter(f => f.remoteId && !listed.has(f.remoteId));
    if (!lost.length) return;
    const r = await this.http.batch(lost.map(f => ({ method: 'GET', url: `/me/mailFolders/${enc(f.remoteId!)}?${FOLDER_FIELDS.replace('$top=100&', '')}` })));
    if (r.some(x => x.status !== 200 && x.status !== 404)) throw new GraphError('retry', 'Microsoft 365 is busy. Trying again shortly.', { code: 'folderUnsure' });
    // Deleted folders may still answer for a while, but from a place that isn't part of the tree.
    listed.add(found.find(f => f.id === this.known.get('inbox')).parentFolderId);
    let there = r.filter(x => x.status === 200 && !skip.has(x.body.id)).map(x => x.body);
    for (let n = -1; n !== there.length;) { n = there.length; there = there.filter(f => { if (!listed.has(f.parentFolderId)) return true; listed.add(f.id); found.push(f); return false; }); }
  }
  private linkFolder(id: number, remoteId: string) {
    const { db } = this.store;
    db.tx(() => {
      const twin = db.get<Row>('SELECT id, name FROM folders WHERE account_id=? AND remote_id=? AND id<>?', this.id, remoteId, id);
      if (twin) { db.run('UPDATE messages SET folder_id=? WHERE folder_id=?', id, twin.id); db.run('UPDATE folders SET parent_id=? WHERE parent_id=?', id, twin.id); db.run("UPDATE ops SET payload=json_set(payload,'$.to',?) WHERE account_id=? AND json_extract(payload,'$.to')=?", id, this.id, twin.id); db.run('DELETE FROM folders WHERE id=?', twin.id); }
      db.run('UPDATE folders SET remote_id=?, name=COALESCE(?,name), complete=0, cursor=NULL WHERE id=?', remoteId, twin?.name ?? null, id);
    });
  }
  /** The server's id for one of our folders, which is made there if it isn't yet. The Archive folder too is made the first time it's needed, as Outlook does. */
  private async folderId(id: number): Promise<string | null> {
    const f = this.rec(id);
    if (!f || f.remoteId) return f?.remoteId ?? null;
    const known = WELL_KNOWN.find(w => w[0] === f.role)?.[1];
    let rid: string;
    if (!known) rid = await this.makeFolder(f.parentId ? await this.folderId(f.parentId) : null, f.name);
    else try { rid = (await this.http.get(`/me/mailFolders/${known}?$select=id`)).id; }
    catch (e) { if (f.role !== 'archive' || (e as MailError).kind !== 'gone') throw e; rid = await this.makeFolder(null, f.name); }
    this.linkFolder(id, rid);
    return rid;
  }
  private async makeFolder(parent: string | null, name: string): Promise<string> {
    const at = parent ? `/me/mailFolders/${enc(parent)}/childFolders` : '/me/mailFolders';
    try { return (await this.http.post(at, { displayName: name })).id; }
    catch (e) {
      // It may be there already: from an earlier try that got through, or made elsewhere.
      const same = e instanceof GraphError && e.kind !== 'offline' && e.kind !== 'auth' ? (await this.http.all(`${at}?${FOLDER_FIELDS}`)).find(f => f.displayName.toLowerCase() === name.toLowerCase()) : null;
      if (same) return same.id;
      throw e;
    }
  }

  // ---- sending changes made here -----------------------------------------------------------------------
  async execute(op: Op) {
    try { await this.perform(op); }
    catch (e) {
      // "Try later" has to be true. If the server keeps failing on this one change while answering others, it won't ever take it, and everything behind it is stuck.
      const fault = e instanceof GraphError && e.kind === 'retry' && !busy(e.status) && !e.retryAfter;
      this.failing = fault ? { op: op.id, times: this.failing.op === op.id ? this.failing.times + 1 : 1 } : { op: 0, times: 0 };
      if (this.failing.times < HOPELESS || !await this.http.get('/me/mailFolders/inbox?$select=id').then(() => true, () => false)) throw e;
      throw new GraphError('rejected', 'Microsoft 365 could not make that change.', { status: (e as GraphError).status, code: (e as GraphError).code, detail: e });
    }
  }
  private async perform(op: Op) {
    if (this.early.delete(op.id)) return;
    const first = await this.callFor(op);
    if (first === undefined) return this.special(op);
    if (!first) return;
    // Marking or deleting hundreds of messages goes twenty at a time rather than one by one.
    const group = [{ op, ...first }], taken = new Set([first.rid]);
    for (const r of this.store.db.all<Row>('SELECT * FROM ops WHERE account_id=? AND id>? ORDER BY id LIMIT 19', this.id, op.id)) {
      const next: Op = { id: r.id, accountId: r.account_id, kind: r.kind, messageId: r.message_id, remoteKey: r.remote_key, payload: JSON.parse(r.payload), attempts: r.attempts, created: r.created };
      const c = await this.callFor(next).catch(() => null); // it gets its own turn, and its own answer
      if (!c || taken.has(c.rid)) break;
      group.push({ op: next, ...c }); taken.add(c.rid);
    }
    if (group.length > 1) {
      const replies = await this.http.batch(group.map(g => g.call));
      group.forEach((g, i) => { if (replies[i]!.status < 300) { this.settled(g.op, g.rid, replies[i]!); if (i) this.early.add(g.op.id); } });
      if (replies[0]!.status < 300) return;
    }
    await this.single(op, first.rid, first.call);
  }
  private settled(op: Op, rid: string, r: Reply) { if (op.kind === 'move' && op.messageId && r.body?.id && r.body.id !== rid && this.store.message(op.messageId)) this.store.setRemoteId(op.messageId, r.body.id); }

  /** undefined: not a simple request. null: the server never had this message, so there's nothing to tell it. */
  private async callFor(op: Op): Promise<{ rid: string; call: Call } | null | undefined> {
    const simple: OpKind[] = ['read', 'flag', 'categories', 'answered', 'move', 'delete'];
    if (!simple.includes(op.kind)) return undefined;
    const rid = op.remoteKey ?? (op.messageId ? this.store.message(op.messageId)?.remoteId : null), p = op.payload;
    if (!rid) return op.kind === 'delete' && p.messageIdHeader ? undefined : null;
    const url = `/me/messages/${enc(rid)}`, patch = (body: unknown) => ({ rid, call: { method: 'PATCH' as const, url, body, prefer: 'return=minimal' } });
    if (op.kind === 'read') return patch({ isRead: p.value });
    if (op.kind === 'flag') return patch({ flag: await this.flagJson(p.value, p.start, p.due) });
    if (op.kind === 'categories') return patch({ categories: p.value });
    if (op.kind === 'answered') { const f = p.how === 'forwarded'; return patch({ singleValueExtendedProperties: [{ id: 'Integer 0x1081', value: f ? '104' : '102' }, { id: 'SystemTime 0x1082', value: new Date(op.created).toISOString() }, { id: 'Integer 0x1080', value: f ? '262' : '261' }] }); }
    if (op.kind === 'delete') return { rid, call: this.noPurge ? { method: 'DELETE', url } : { method: 'POST', url: `${url}/permanentDelete` } };
    const to = await this.folderId(p.to);
    if (to) return { rid, call: { method: 'POST', url: `${url}/move`, body: { destinationId: to } } };
    this.lookAgain([rid]); // folder deleted since. Here: a later change says where the message went. Elsewhere: it is still where it was
    return null;
  }
  /** Days go as midnight in the mailbox's own time zone, like those of a task. Graph refuses one without the other. null takes them off. */
  private async flagJson(value: FlagState, start?: string | null, due?: string | null) {
    if (start === undefined) return flagStatus(value);
    const day = async (d: string | null | undefined) => d ? { dateTime: `${d}T00:00:00`, timeZone: await this.pim.mailboxZone() } : null;
    return { ...flagStatus(value), startDateTime: await day(start ?? due), dueDateTime: await day(due ?? start) };
  }
  private async single(op: Op, rid: string, call: Call) {
    if (op.kind === 'delete') return this.purge(rid);
    try { this.settled(op, rid, await this.http.call(call.method, call.url, { body: call.body, prefer: call.prefer })); }
    catch (e) {
      if (!(e instanceof GraphError)) throw e;
      if (e.kind === 'gone') this.lookAgain([rid]);
      if (e.kind === 'rejected' && op.kind === 'answered') return; // only the little arrow in other mail programs
      if (e.kind === 'rejected' && op.kind === 'move' && (await this.http.get(`/me/messages/${enc(rid)}?$select=parentFolderId`)).parentFolderId === (call.body as Row).destinationId) return;
      throw e;
    }
  }

  /** Delete for good. Not every Microsoft cloud can; the ordinary kind can still be recovered for a while. */
  private async purge(rid: string) {
    const url = `/me/messages/${enc(rid)}`;
    let refused: GraphError | null = null;
    if (!this.noPurge) try { await this.http.post(`${url}/permanentDelete`); return; }
    catch (e) {
      if (!(e instanceof GraphError) || !['gone', 'rejected'].includes(e.kind)) throw e;
      if (e.kind === 'gone' && /ItemNotFound/i.test(e.code)) return;
      refused = e;
    }
    try { await this.http.call('DELETE', url); if (refused && (refused.status !== 403 || this.http.mailbox)) this.noPurge = true; } catch (e) { if ((e as MailError).kind !== 'gone') throw e; }
  }

  private async special(op: Op) {
    const p = op.payload, m = op.messageId ? this.store.message(op.messageId) : null;
    switch (op.kind) {
      case 'append': {
        const raw = m && this.store.raw(m.id), of = p.copyOf as string | undefined;
        if (!m || !raw && !of || m.remoteId) return;
        const to = await this.folderId(p.to) ?? await this.folderId(m.folderId);
        if (!to) throw new GraphError('rejected', 'That folder is not on the server.');
        const at = `/me/mailFolders/${enc(to)}/messages`;
        if (p.sent && raw && !this.begun(op)) {
          const there = await this.filed(raw, m, at, op.created), now = this.store.message(m.id);
          if (there && there !== 'mine') return this.adopt(op, m.id, there);
          if (there && now?.folderId === p.to && !this.store.db.get('SELECT 1 FROM ops WHERE message_id=? AND id>?', m.id, op.id)) return this.store.forget(m.id);
        }
        const { id } = await this.make(op, async (mark, begun) => {
          // The server's own copy is complete, and nothing has to be sent. If the original has gone meanwhile, there is still ours.
          if (of && !begun) try { return (await this.http.post(`/me/messages/${enc(of)}/copy`, { destinationId: to }, { once: true })).id as string; }
          catch (e) {
            if (!['gone', 'rejected'].includes((e as MailError).kind)) throw e;
            if (!raw) { this.store.dropCopy(m.id); throw new GraphError('rejected', 'The original is no longer on the server.'); }
          }
          return this.append(raw!, m, at, mark, begun, Boolean(p.sent));
        }, () => this.search((raw && header(raw, 'message-id')) ?? m.messageId ?? '', at, m, this.rec(p.to)?.role, m.id));
        if (p.sent && raw) this.store.setKv(this.kv('filed'), JSON.stringify([...JSON.parse(this.store.kv(this.kv('filed')) ?? '[]'), { id, header: m.messageId ?? header(raw, 'message-id'), at: Date.now() }].slice(-50)));
        return this.adopt(op, m.id, id);
      }
      case 'draft': {
        const raw = m && this.store.raw(m.id), old = op.remoteKey ?? m?.remoteId ?? null;
        if (!m || !this.draftHere(m)) { // sent, discarded or moved to another account since
          if (!await this.outdated(op, null)) this.store.vault.note('problem', `${named(m?.subject)} was also changed on another device. That version is still in the Drafts folder of ${this.me().address}.`);
          return;
        }
        if (!raw) return; // It can't be read here any more, so whatever is on the server is all there is.
        // Saved again since, so only the latest version needs to go.
        if (op.attempts === 0 && !this.begun(op) && this.store.db.get("SELECT 1 FROM ops WHERE message_id=? AND id>? AND kind='draft'", m.id, op.id)) return;
        const hash = sha256(raw), from: string[] = op.payload.base ?? [];
        if (old && old === m.remoteId && this.written(old)?.hash === hash) return; // went up along with an earlier change
        // MIME can't be edited in place: put the new draft up, then take the old one down.
        const alone = await this.outdated(op, raw), { id, fresh } = await this.make(op, (mark, begun) => this.upload(raw, undefined, mark, begun), () => this.search(header(raw, 'message-id'), DRAFTS, m, 'drafts', m.id, op.remoteKey));
        if (!this.draftHere(this.store.message(m.id))) return this.discard(id, true); // the change that came meanwhile sees to the old one
        await this.adopt(op, m.id, id);
        if (fresh && (m.flag || m.categories.length)) await this.http.call('PATCH', `/me/messages/${enc(id)}`, { body: { flag: flagStatus(m.flag), categories: m.categories }, prefer: 'return=minimal' });
        // One that has been there for a while may have been changed since. Without a note about its version it is read again.
        const now = await this.version(id);
        if (now && (fresh || await this.says(now, raw))) this.note(id, hash, now);
        if ((!old || old === id || await this.retire(old, from)) && alone) return;
        this.store.setCategoriesOf([m.id], [...m.categories, OURS]);
        return this.store.vault.note('problem', `${named(m.subject)} was changed here and on another device at the same time. Both versions are in Drafts. The one from this computer has the category “${OURS}”.`);
      }
      case 'draft-delete':
        if (op.remoteKey && !await this.retire(op.remoteKey, p.base ?? [])) this.store.vault.note('problem', `${named(p.subject)} was also changed on another device. That version is still in the Drafts folder of ${this.me().address}.${p.why === 'sent' ? ' The version from this computer is the one that was sent.' : ''}`);
        return;
      case 'delete': {
        // Deleted here before we heard its id. If it did reach the server, take it down, in the way that can be undone: we only know it by its looks.
        const f = this.rec(p.from), at = f?.remoteId, about = p.about ?? {};
        const id = at && await this.search(p.messageIdHeader, `/me/mailFolders/${enc(at)}/messages`, { subject: about.subject ?? '', fromAddr: about.from ?? '', received: about.received ?? 0 }, f!.role, Infinity);
        if (id) await this.http.call('DELETE', `/me/messages/${enc(id)}`).catch(e => { if ((e as MailError).kind !== 'gone') throw e; });
        return;
      }
      case 'folder-create': await this.folderId(p.folderId); return;
      case 'folder-rename': {
        const rid = op.remoteKey ?? this.rec(p.folderId)?.remoteId;
        if (rid) try { await this.http.call('PATCH', `/me/mailFolders/${enc(rid)}`, { body: { displayName: p.name } }); }
        catch (e) { throw e instanceof GraphError && e.status === 409 ? new GraphError('rejected', 'There is already a folder with that name on the server.', { status: 409, code: e.code }) : e; }
        return;
      }
      case 'folder-move': {
        const rid = this.rec(p.folderId)?.remoteId, to = p.parentId === null ? (await this.http.get('/me/mailFolders/msgfolderroot?$select=id')).id : await this.folderId(p.parentId);
        return rid && to ? this.moveFolder(p.folderId, rid, to, p.name, p.parentId !== null && this.store.inTrash(p.parentId)) : undefined; // without either it has been deleted for good since
      }
      case 'folder-delete': {
        const rid = op.remoteKey ?? p.remoteId;
        if (!rid) return;
        const url = `/me/mailFolders/${enc(rid)}`;
        try {
          // What was in it has been dealt with. If something arrived since, delete it the recoverable way.
          const f = await this.http.get(`${url}?$select=totalItemCount,childFolderCount`);
          if (!f.totalItemCount && !f.childFolderCount && !this.noPurge) try { await this.http.post(`${url}/permanentDelete`); return; } catch (e) { if (!['rejected', 'gone'].includes((e as MailError).kind)) throw e; }
          await this.http.call('DELETE', url);
        } catch (e) { if ((e as MailError).kind !== 'gone') throw e; }
        return;
      }
      case 'folder-empty': {
        const rid = op.remoteKey ?? this.rec(p.folderId)?.remoteId;
        for (let before = ''; rid;) {
          const ids: string[] = (await this.http.get(`/me/mailFolders/${enc(rid)}/messages?$select=id&$top=100`)).value.map((x: any) => x.id);
          if (!ids.length) return;
          if (ids[0] === before) throw new GraphError('retry', 'Some messages could not be deleted yet.');
          before = ids[0]!;
          const r = await this.http.batch(ids.map(i => ({ method: this.noPurge ? 'DELETE' : 'POST', url: `/me/messages/${enc(i)}${this.noPurge ? '' : '/permanentDelete'}` })));
          if (!this.http.mailbox || r.some(x => x.status !== 403)) continue;
          if (this.noPurge) throw toError(r[0]!);
          this.noPurge = true; before = '';
        }
        return;
      }
      default: return this.pim.execute(op);
    }
  }
  /** To another place, or under another name there. Can be repeated after it was cut short. */
  private async moveFolder(id: number, rid: string, to: string, name: string, bin: boolean) {
    let url = `/me/mailFolders/${enc(rid)}`; const at = await this.http.get(`${url}?$select=displayName,parentFolderId`), was: string = at.displayName;
    // Two folders side by side can't have the same name. That answer comes as a conflict, which otherwise means to try again.
    const free = async (go: () => Promise<unknown>) => { try { await go(); return true; } catch (e) { if (e instanceof GraphError && (e.status === 409 || /FolderExists/i.test(e.code))) return false; throw e; } };
    let now = was, there = at.parentFolderId === to;
    const move = () => free(async () => { const f = await this.http.post(`${url}/move`, { destinationId: to }); if (f?.id && f.id !== rid) { this.linkFolder(id, f.id); url = `/me/mailFolders/${enc(f.id)}`; } }), rename = (n: string) => free(async () => { await this.http.call('PATCH', url, { body: { displayName: n } }); now = n; });
    there ||= await move();
    for (let n = 1; !there && n < (bin ? 20 : 2); n++) { const next = n > 1 ? `${name} (${n})` : name; if (next !== was && await rename(next)) there = await move(); }
    if (!there) { if (now !== was) await rename(was); throw new GraphError('rejected', 'There is already a folder with that name there.', { status: 409 }); }
    if (now !== name && !(bin && now !== was)) await rename(name);
    if (now !== name && this.rec(id)) { this.store.db.run('UPDATE folders SET name=? WHERE id=?', now, id); this.store.saveProfile(); this.store.onChange({ folders: true }); }
  }
  private draftHere(m: MessageRec | null) { return m?.isDraft === true && m.accountId === this.id && !this.store.db.get('SELECT 1 FROM outbox WHERE message_id=?', m.id); }
  /** Create something once, even if we're interrupted between the server making it and us writing that down. What was only half there is finished. */
  private async make(op: Op, create: (mark: (b: Begun) => void, begun?: Begun) => Promise<string>, search: () => Promise<string | null>): Promise<{ id: string; fresh: boolean }> {
    const key = this.kv('making'), [last, made, part] = (this.store.kv(key) ?? '').split(' '), again = last === String(op.id);
    if (again && made && made !== 'part') return { id: made, fresh: false };
    const found = again && part ? readBegun(part) : again || op.payload.look ? await search().then(id => id ? { id } : undefined) : undefined; // look: after a rebuild nobody knows whether it is there already
    if (!again) this.store.setKv(key, `${op.id}`);
    const id = found && !again ? found.id : await create(b => this.store.setKv(key, `${op.id} part ${writeBegun(b)}`), found);
    this.store.setKv(key, `${op.id} ${id}`);
    return { id, fresh: !found };
  }
  private begun(op: Op) { return this.store.kv(this.kv('making'))?.split(' ')[0] === String(op.id); }
  /**
   * A draft can be written in again, sent or thrown away while its last version is still on its way up. Then that one has to go, whether or
   * not we heard that it had arrived. But only if it is still what went up from here, word for word and file for file. False if it isn't:
   * then somebody has been writing in it on another device, or has sent it from there, and it stays.
   */
  private async outdated(op: Op, raw: Buffer | null): Promise<boolean> {
    const key = this.kv('making'), of = this.kv('making-of'), was = this.begun(op) ? JSON.parse(this.store.kv(of) ?? 'null') as Uploading | null : null, id = raw && header(raw, 'message-id');
    let free = true;
    if (was?.op === op.id && was.id !== id) {
      const [, made, part] = this.store.kv(key)!.split(' '), at = made === 'part' ? readBegun(part!).id : made ?? await this.search(was.id, DRAFTS, { subject: '', fromAddr: '', received: 0 }, 'drafts', op.messageId!, op.remoteKey);
      const there = at ? await this.version(at) : null;
      if (there?.open) {
        // Its files follow one by one, so until all of it is there some can be missing.
        const files = made === undefined ? same(there.names, was.first) : made === 'part' ? within(was.first, there.names) && within(there.names, was.names) : same(there.names, was.names);
        free = files && sha256(Buffer.from(gist(there.subject, there.text, there.to))) === was.gist;
        // Names are all there is to go by for files, so with those it goes to Deleted Items, from where it can be had back.
        if (free) await (was.names.length ? this.http.call('DELETE', `/me/messages/${enc(at!)}`).catch(e => { if ((e as MailError).kind !== 'gone') throw e; }) : this.discard(at!, true));
      }
      this.store.setKv(key, `${op.id}`);
    }
    if (!raw) { this.store.setKv(of, null); return free; }
    const p = await parseMail(raw), names = p.parts.map(f => f.name), later = raw.length > SIMPLE_LIMIT ? (await split(raw, SIMPLE_LIMIT))?.files.map(f => f.name) ?? [] : [];
    const now: Uploading = { op: op.id, id: id!, gist: sha256(Buffer.from(gist(p.subject, textOf(p), readers(p)))), names, first: later.reduce((l, n) => l.toSpliced(l.indexOf(n), 1), names) };
    this.store.setKv(of, JSON.stringify(now));
    return free;
  }
  private async adopt(op: Pick<Op, 'id'>, messageId: number, id: string) {
    const { db } = this.store;
    if (!this.store.message(messageId)) return this.discard(id, true); // deleted here while it was going up
    db.tx(() => {
      db.run('DELETE FROM messages WHERE account_id=? AND remote_id=? AND id<>?', this.id, id, messageId);
      this.store.setRemoteId(messageId, id);
      // What was done to it meanwhile still names the version this one replaces.
      db.run("UPDATE ops SET remote_key=? WHERE account_id=? AND message_id=? AND id>? AND remote_key<>? AND kind<>'draft-delete'", id, this.id, messageId, op.id, id);
    });
  }

  // ---- which version of a draft we have ------------------------------------------------------------------
  // A draft can be changed on another device at any moment, behind the same id. For each one we keep which version of it the content here is.
  private written(id: string) { const [hash, key, print] = this.store.kv(this.kv(`draft:${id}`))?.split(' ') ?? []; return hash ? { hash, key, print } : null; }
  private note(id: string, hash: string, v: { key: string; print: string } | null) { this.store.setKv(this.kv(`draft:${id}`), v && `${hash} ${v.key} ${v.print}`); }
  /** The number of the version on the server, and what was written in it. The number also changes with a flag. Null if it's gone. */
  private async version(id: string) {
    const at = `/me/messages/${enc(id)}`, r = await this.http.batch([`${at}?$select=changeKey,isDraft,parentFolderId,subject,body,toRecipients,ccRecipients,bccRecipients,importance`, `${at}/attachments?$select=name,size`].map(url => ({ method: 'GET', url })));
    if (r.some(x => x.status === 404)) return null;
    for (const x of r) if (x.status !== 200) throw toError(x);
    const m = r[0]!.body, files = r[1]!.body.value as { name: string; size: number }[], to = (l: any) => people(l).map(a => a.address.toLowerCase() || a.name).sort();
    return { key: m.changeKey as string, open: m.isDraft === true && m.parentFolderId !== this.find('trash')?.remoteId, print: sha256(Buffer.from(JSON.stringify([m.subject, m.body?.content, to(m.toRecipients), to(m.ccRecipients), to(m.bccRecipients), m.importance, files.map(f => `${f.size} ${f.name}`).sort()]))).slice(0, 32),
      subject: String(m.subject ?? ''), text: textOf({ html: m.body?.contentType === 'html' ? m.body.content : null, text: m.body?.content ?? '' } as Parsed), to: [...to(m.toRecipients), ...to(m.ccRecipients), ...to(m.bccRecipients)], names: files.map(f => f.name) };
  }
  /** Whether a draft says what this computer wrote, so that nobody has been writing in it since. */
  private async says(v: NonNullable<Awaited<ReturnType<GraphProvider['version']>>>, raw: Buffer) {
    const p = await parseMail(raw);
    return gist(p.subject, textOf(p), readers(p)) === gist(v.subject, v.text, v.to) && p.parts.length === v.names.length;
  }
  /** Take down a draft that was replaced, sent or thrown away here. False if it isn't the version that was opened here: then it is somebody's work, and stays. */
  private async retire(id: string, from: string[]): Promise<boolean> {
    const now = await this.version(id), had = this.written(id);
    if (!now?.open) return true; // sent or deleted on another device
    if (!had || !from.includes(had.hash) || (had.key !== now.key && had.print !== now.print)) { this.lookAgain([id]); return false; }
    await this.discard(id, true);
    return true;
  }
  /** Read drafts again whose version isn't known, and forget versions of drafts that are no more. */
  private drafts() {
    const { db } = this.store, box = this.find('drafts'), key = this.kv('draft:');
    if (box) db.run("UPDATE messages SET body_state=0 WHERE folder_id=? AND is_draft=1 AND body_state=1 AND remote_id IS NOT NULL AND id NOT IN (SELECT message_id FROM drafts) AND id NOT IN (SELECT message_id FROM ops WHERE message_id IS NOT NULL) AND COALESCE((SELECT value FROM kv WHERE key=?||messages.remote_id),'') NOT LIKE content_hash||' %'", box.id, key);
    db.run('DELETE FROM kv WHERE key>=? AND key<? AND substr(key,?) NOT IN (SELECT remote_id FROM messages WHERE account_id=? AND remote_id=substr(key,?)) AND substr(key,?) NOT IN (SELECT remote_key FROM ops WHERE account_id=? AND remote_key=substr(key,?))', key, `${key}\uffff`, key.length + 1, this.id, key.length + 1, key.length + 1, this.id, key.length + 1);
  }
  /**
   * The message on the server that is this one of ours. The Message-ID alone doesn't prove that: the sender chooses it, and a copy
   * through a mailing list has the same one. For a draft it does, as nobody else has seen it. For sent mail the subject settles it.
   * Elsewhere the sender and the moment of arrival have to agree too, unless it is marked as a draft, as everything is that we upload
   * whole. after: one that was here before our own message can't be it.
   */
  private async search(messageId: string, at: string, m: Pick<MessageRec, 'subject' | 'fromAddr' | 'received'>, role: FolderRole | null | undefined, after: number, not?: string | null): Promise<string | null> {
    if (!messageId) return null;
    const flat = (s: unknown) => String(s ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 200), second = (t: number) => Math.floor(t / 1000);
    const all = await this.http.all(`${at}?$filter=internetMessageId%20eq%20${quote(messageId)}&$select=subject,from,receivedDateTime,isDraft`);
    const same = (x: any) => role === 'drafts' ? x.isDraft === true : flat(x.subject) === flat(m.subject) && (role === 'sent' || x.isDraft === true || (flat(person(x.from).address) === flat(m.fromAddr) && second(Date.parse(x.receivedDateTime)) === second(m.received)));
    return all.find(x => x.id !== not && same(x) && !this.store.db.get('SELECT 1 FROM messages WHERE account_id=? AND remote_id=? AND id<?', this.id, x.id, after))?.id ?? null;
  }
  private async discard(id: string, must = false) {
    try { await this.purge(id); } catch (e) { if (must) throw e; }
  }

  private async append(raw: Buffer, m: MessageRec, at: string, mark: (b: Begun) => void, begun?: Begun, sent = false): Promise<string> {
    if (isSealed(raw)) return this.upload(raw, at, mark, begun); // an intact signature matters more than being shown as a draft
    const { message, files: all } = await asJson(raw, m), big = this.http.mailbox ? all.filter(f => f.data.length >= SIMPLE_LIMIT) : [], files = all.filter(f => !big.includes(f));
    if (big.length && !sent) throw this.tooLarge();
    if (big.length) without(message, big); // better than no sign of it for everyone else who works in there
    const send = files.reduce((n, f) => n + f.data.length, 0) * 4 / 3 + JSON.stringify(message).length < SIMPLE_LIMIT;
    if (m.flag === 1 && (m.flagStart || m.flagDue)) message.flag = await this.flagJson(1, m.flagStart ? dayText(m.flagStart) : null, m.flagDue ? dayText(m.flagDue) : null);
    if (begun && send) return begun.id;
    return this.complete(() => this.http.post(at, send ? { ...message, attachments: files.map(fileJson) } : message, { once: true }), send ? [] : files, mark, begun);
  }
  /** A known issue of Microsoft's: "createUploadSession succeeds only if the message or event is in the signed-in user's mailbox", and larger files can't be added in another way. */
  private tooLarge(draft = false) { return new GraphError('rejected', `Microsoft 365 doesn’t let files of 3 MB or more be kept in a shared mailbox.${draft ? ' You can still send it.' : ''}`, { code: 'tooLarge' }); }
  /** The files that only an upload session can take. */
  private async heavy(raw: Buffer) { return raw.length > SIMPLE_LIMIT ? (await split(raw, SIMPLE_LIMIT))?.files.filter(f => f.data.length >= SIMPLE_LIMIT) ?? [] : []; }
  /** A draft from MIME. Attachments too big for one request follow in pieces. */
  private async upload(raw: Buffer, at = '/me/messages', mark: (b: Begun) => void = () => {}, begun?: Begun): Promise<string> {
    const s = await split(raw, SIMPLE_LIMIT);
    if (!s) throw new GraphError('rejected', isSealed(raw) ? 'Signed or encrypted messages can\'t be larger than 3 MB with Microsoft 365.' : 'The text of this message is too large to send. Attach it as a file instead.', { code: 'tooLarge' });
    if (this.http.mailbox && s.files.some(f => f.data.length >= SIMPLE_LIMIT)) throw this.tooLarge(at === '/me/messages');
    if (s.files.some(f => f.data.length > FILE_LIMIT)) throw new GraphError('rejected', 'Microsoft 365 can\'t take attachments larger than 150 MB. Send a link to the file instead.', { code: 'tooLarge' });
    return this.complete(() => this.http.post(at, undefined, { mime: s.rest.toString('base64'), once: true, timeout: 3 * MINUTE }), s.files, mark, begun);
  }
  /** Make a message and put its attachments on, or go on with one that was left half done. */
  private async complete(create: () => Promise<any>, files: Part[], mark: (b: Begun) => void, begun?: Begun): Promise<string> {
    if (begun) try { await this.attachAll(begun, files, mark); return begun.id; } catch (e) { if ((e as MailError).kind !== 'gone') throw e; } // deleted meanwhile: from the top
    const id = (await create()).id as string;
    mark({ id });
    if (files.length) await this.attachAll({ id }, files, mark).catch(e => { throw (e as MailError).kind === 'gone' ? new GraphError('retry', 'Part of this message got lost on the way to Microsoft 365. Trying again shortly.', { detail: e }) : e; });
    return id;
  }
  /**
   * One after the other, so that their number says which ones are there. That is asked again whenever an answer was lost,
   * so that none is left out and none goes twice.
   */
  private async attachAll(b: Begun, files: Part[], mark: (b: Begun) => void) {
    if (!files.length) return;
    const at = `/me/messages/${enc(b.id)}/attachments`, count = async () => (await this.http.all(`${at}?$select=name`)).length;
    try {
      let there = await count(); const had = b.had ?? there;
      mark({ id: b.id, had });
      for (let failed = 0; there - had < files.length;) {
        try { await this.attach(at, files[there - had]!); there++; failed = 0; }
        catch (e) {
          const x = e as GraphError, lost = x instanceof GraphError && (x.uncertain || x.kind === 'offline' || x.kind === 'gone' || x.code === UNCLEAR || /range/i.test(x.code));
          if (!lost || ++failed >= 3) throw e;
          const now = await count(); if (now > there) failed = 0;
          there = now;
        }
      }
    } catch (e) { if ((e as MailError).kind === 'rejected') await this.discard(b.id).catch(() => {}); throw e; }
  }
  private async attach(at: string, f: Part) {
    if (f.data.length < SIMPLE_LIMIT) { await this.http.post(at, fileJson(f), { once: true, timeout: 3 * MINUTE }); return; }
    const { uploadUrl } = await this.http.post(`${at}/createUploadSession`, { AttachmentItem: { attachmentType: 'file', name: f.name, size: f.data.length, contentType: f.mime, isInline: f.inline, ...(f.cid ? { contentId: f.cid } : {}) } });
    try {
      for (let pos = 0, done = false; !done;) {
        const end = Math.min(pos + CHUNK, f.data.length), r = await this.http.put(uploadUrl, f.data.subarray(pos, end), `bytes ${pos}-${end - 1}/${f.data.length}`);
        const next = parseInt((r.body?.nextExpectedRanges ?? r.body?.NextExpectedRanges)?.[0] ?? '');
        done = r.status === 201; pos = next > pos ? next : end;
        if (!done && pos >= f.data.length) throw new GraphError('retry', 'Microsoft 365 did not confirm an attachment. Trying again shortly.', { code: UNCLEAR });
      }
    } catch (e) { await this.http.put(uploadUrl).catch(() => {}); throw e; }
  }
  /** Drafts on the server that Outlookout is still putting together or about to send. They aren't anybody's drafts. */
  private unfinished(): Set<string> {
    const { db } = this.store, key = this.kv('sending:'), out = new Set<string>(), [op, made, part] = (this.store.kv(this.kv('making')) ?? '').split(' ');
    if (made === 'part' && part && db.get('SELECT 1 FROM ops WHERE id=?', Number(op))) out.add(readBegun(part).id);
    const states = db.all<Row>('SELECT key k, value v FROM kv WHERE key>=? AND key<?', key, `${key}\uffff`); if (!states.length) return out;
    const waiting = new Set(db.all<Row>('SELECT substr(m.content_hash,1,32) h FROM outbox o JOIN messages m ON m.id=o.message_id').map(x => x.h)); // of a shared mailbox too: its large mail starts out here
    for (const x of states) if (waiting.has(x.k.slice(key.length)) && !x.v.startsWith('direct') && !['part ?', SENT].includes(x.v)) out.add(readBegun(x.v.replace(/^(part|drop) /, '')).id);
    return out;
  }
  /** Sending was cancelled when part of the message was already there. And what has gone and left the Outbox needs no note any more. */
  private async abandoned() {
    const { db } = this.store, key = this.kv('sending:');
    for (const x of db.all<Row>("SELECT key k, value v FROM kv WHERE key>=? AND key<? AND (value LIKE 'part %' OR value LIKE 'drop %' OR value='sent') AND substr(key,?) NOT IN (SELECT substr(m.content_hash,1,32) FROM outbox o JOIN messages m ON m.id=o.message_id)", key, `${key}\uffff`, key.length + 1)) {
      if (x.v !== 'part ?' && x.v !== SENT) await this.purge(readBegun(x.v.slice(5)).id).catch(e => { if ((e as MailError).kind !== 'rejected') throw e; });
      this.store.setKv(x.k, null);
    }
  }

  // ---- messages in full ---------------------------------------------------------------------------------
  async fetchBody(m: MessageRec): Promise<Buffer> {
    if (!m.remoteId) throw new GraphError('gone', 'This message is no longer on the server.');
    await this.pace(m.isDraft ? 3 : 1);
    // The version first. If somebody is writing in it right now, what we get is newer than we think, and nothing is lost by that.
    const v = m.isDraft ? await this.version(m.remoteId).catch(e => { if ((e as MailError).kind !== 'rejected') throw e; return { key: '?', print: '?' }; }) : null;
    const raw: Buffer = (await this.http.call('GET', `/me/messages/${enc(m.remoteId)}/$value`, { raw: true, timeout: 5 * MINUTE })).body;
    if (v) this.note(m.remoteId, sha256(raw), v);
    return raw;
  }

  /** Microsoft allows 10,000 requests in ten minutes. After a quick start, downloads keep to ten a second, which leaves room for everything else. */
  private async pace(n: number) {
    const now = Date.now();
    this.spare = Math.min(1000, this.spare + (now - this.spareAt) / 100) - n; this.spareAt = now;
    if (this.spare < 0) await sleep(-this.spare * 100, this.http.signal).catch(() => { throw new GraphError('offline', 'Stopping'); });
  }

  /**
   * Before handing a message over, note on disk that we're about to. If the answer never comes back, or Outlookout is
   * closed, the next try starts by asking the server whether it went, so nobody receives it twice.
   * What is noted: "direct" and when, as it is handed over in one piece. "part" and a draft, while that is put together on the server.
   * The draft alone, when it is about to be sent. "drop" and a draft that wasn't sent and has to go. "sent".
   */
  async send(raw: Buffer, envelope: Envelope): Promise<{ savedToSent: boolean; look?: boolean }> {
    if (this.http.mailbox && (await this.heavy(raw)).length) {
      // Files this large only go into a message in the person's own mailbox. So it is put together there, and goes out from the shared address all the same.
      const own = this.own ??= new GraphProvider({ ...this.ctx, accountId: this.store.account(this.id).config.sharedFrom! }, { ...this.o, mailbox: undefined });
      try { await own.send(raw, envelope); } catch (e) { if (e instanceof GraphError && e.kind === 'rejected') await this.http.open(); throw this.whyNot(e); }
      this.sentDue = Date.now() + 2 * MINUTE;
      return { savedToSent: false, look: true };
    }
    const key = this.kv(`sending:${sha256(raw).slice(0, 32)}`), before = this.store.kv(key);
    // Once it has gone, nothing that happens here may make it look as if it hadn't. The note stays until the message has left the Outbox.
    const sent = () => { this.sentDue = Date.now() + 2 * MINUTE; try { this.store.setKv(key, SENT); } catch (e) { console.error('sent, but that could not be noted', e); } return this.http.mailbox ? { savedToSent: false, look: true } : { savedToSent: true }; };
    if (before === SENT) return sent();
    // First noted, then done. The other way round, a draft that was taken down here could be mistaken for one that has gone out.
    const drop = async (id: string) => { this.store.setKv(key, `drop ${id}`); await this.purge(id).catch(e => { if ((e as MailError).kind !== 'rejected') throw Object.assign(e, { uncertain: false }); }); };
    let begun: Begun | undefined;
    if (before?.startsWith('drop ')) await drop(before.slice(5));
    else if (before?.startsWith('part ')) { const id = before === 'part ?' ? await this.search(header(raw, 'message-id'), DRAFTS, { subject: '', fromAddr: '', received: 0 }, 'drafts', 0) : before.slice(5); if (id) begun = readBegun(id); }
    else if (before) {
      const went = await this.went(raw, before).catch(e => { throw Object.assign(e, { uncertain: true }); });
      if (went) return sent();
      if (went === null && !envelope.unclear) throw this.unsure(true);
      if (went === false && !before.startsWith('direct')) await drop(before);
    }
    let state = '';
    const mark = (s: string) => { state = s; this.store.setKv(key, s); };
    try {
      if (raw.length <= SIMPLE_LIMIT) {
        mark(`direct ${Date.now()}`);
        await this.http.post('/me/sendMail', undefined, { mime: raw.toString('base64'), once: true, timeout: 3 * MINUTE });
      } else {
        mark(begun ? `part ${writeBegun(begun)}` : 'part ?');
        const id = await this.upload(raw, undefined, b => mark(`part ${writeBegun(b)}`), begun);
        if (!this.http.mailbox && envelope.from.toLowerCase() !== this.me().address.toLowerCase()) await this.sender(id, raw, envelope.from);
        mark(id);
        await this.http.post(`/me/messages/${enc(id)}/send`, undefined, { once: true, timeout: 3 * MINUTE });
      }
    } catch (e) {
      if (state.startsWith('part ')) { if (e instanceof GraphError) { e.uncertain = false; if (e.kind === 'rejected') this.store.setKv(key, null); } throw this.whyNot(e, true); } // nothing has been sent yet
      if (!(e instanceof GraphError) || !e.uncertain) {
        // Whatever goes wrong with clearing up, the next try sees to it.
        try { if (!state.startsWith('direct')) await drop(state); this.store.setKv(key, null); } catch (x) { if (isDamage(x)) throw x; }
        throw this.whyNot(e);
      }
      // The answer was lost. Finding the message proves it went. Not finding it proves nothing, as it can take a while to appear.
      for (const ms of [1000, 3000]) if (await sleep(ms, this.http.signal).then(() => this.went(raw, state)).catch(() => null)) return sent();
      throw this.unsure();
    }
    return sent();
  }
  /**
   * The copy the server made of what went out from a shared mailbox, which takes a moment. Mostly it is filed there. An organisation
   * can also have it filed with whoever sent it ('mine'), or nowhere (null), and then ours is added. Only Sent Items count: with
   * somebody's own address among those it went to, the same message is in an Inbox too.
   */
  private async filed(raw: Buffer, m: MessageRec, at: string, since: number): Promise<string | 'mine' | null> {
    const id = header(raw, 'message-id'), whole = !(await this.heavy(raw)).length; // with large files it goes out from the person's own mailbox, so a copy there says nothing
    for (;;) {
      const there = await this.search(id, at, m, 'sent', m.id); if (there) return there;
      if (whole && (await this.http.get(`/me/mailFolders/sentitems/messages?$filter=internetMessageId%20eq%20${quote(id)}&$select=isDraft`, { own: true })).value.length) return 'mine';
      if (ago(since) > PATIENCE) return null;
      await sleep(1000, this.http.signal).catch(() => { throw new GraphError('offline', 'Stopping'); });
    }
  }
  /** The server's own copy came after all, when ours was there already. Then ours goes. */
  private async twice() {
    const { db } = this.store, key = this.kv('filed'), list = JSON.parse(this.store.kv(key) ?? '[]') as { id: string; header: string; at: number }[]; if (!list.length) return;
    const left = [];
    for (const x of list) {
      const ours = db.get<Row>('SELECT id, folder_id f FROM messages WHERE account_id=? AND remote_id=?', this.id, x.id), theirs = ours && db.get<Row>('SELECT remote_id r FROM messages WHERE account_id=? AND folder_id=? AND message_id=? AND remote_id<>?', this.id, ours.f, x.header, x.id);
      if (theirs) { await this.discard(x.id, true); await this.adopt({ id: 0 }, ours!.id, theirs.r); } else if (ours && ago(x.at) < DAY) left.push(x);
    }
    if (left.length !== list.length) this.store.setKv(key, left.length ? JSON.stringify(left) : null);
  }
  /** Puts the shared address in From, in a draft in the person's own mailbox. It never goes until the server says it has that. */
  private async sender(id: string, raw: Buffer, address: string) {
    const at = `/me/messages/${enc(id)}`, is = async () => person((await this.http.get(`${at}?$select=from`)).from).address.toLowerCase() === address.toLowerCase();
    try {
      if (await is()) return;
      await this.http.call('PATCH', at, { body: { from: { emailAddress: { address, name: (await parseMail(Buffer.from(raw.subarray(0, 65536)))).from.name || address } } }, prefer: 'return=minimal' });
      if (!await is()) throw new GraphError('rejected', `Microsoft 365 didn’t take ${address} as the sender of a message with files this large, so it wasn’t sent. Send a link to the files instead.`);
    } catch (e) { if ((e as MailError).kind === 'rejected') await this.discard(id).catch(() => {}); throw e; }
  }
  /** Reading a shared mailbox and sending from it are two permissions, and only an administrator gives the second. */
  private whyNot(e: unknown, uploading = false) {
    if (!this.http.mailbox || !(e instanceof GraphError) || e.kind !== 'rejected' || e.status !== 403 || !/SendAsDenied|AccessDenied/i.test(e.code)) return e;
    if (uploading && !/SendAs/i.test(e.code)) return new GraphError('rejected', `You can open ${this.http.mailbox}, but not add anything to it, and a message this large has to be put together there first. Ask your IT admin to give you Full Access to it.`, { status: 403, code: e.code, detail: e.cause });
    return new GraphError('rejected', `You can open ${this.http.mailbox}, but you aren't allowed to send from it. Ask your IT admin to give you Send As or Send on Behalf permission for it.`, { status: 403, code: e.code, detail: e.cause });
  }
  /** looked: it isn't that the answer was lost just now, but that there is nothing to be found out about it. */
  private unsure(looked = false) { return Object.assign(new GraphError('offline', 'The connection dropped while this was being sent.', { uncertain: true }), { unclear: looked }); }
  /**
   * true: it went, for there is a copy of it that isn't a draft. false: it didn't. null: can't tell. That its draft is no longer in
   * Drafts proves nothing, as it can have been deleted, here or on another device. And where a shared mailbox gets no copies there is never one.
   */
  private async went(raw: Buffer, state: string): Promise<boolean | null> {
    const direct = state.startsWith('direct');
    if (!direct) try {
      const drafts = this.find('drafts')?.remoteId ?? (await this.http.get('/me/mailFolders/drafts?$select=id')).id, x = await this.http.get(`/me/messages/${enc(state)}?$select=isDraft,parentFolderId`);
      if (!x.isDraft) return true;
      if (x.parentFolderId === drafts) return false;
    } catch (e) { if ((e as MailError).kind !== 'gone') throw e; }
    const id = header(raw, 'message-id');
    if (!id) return null;
    const at = `/me/messages?$filter=internetMessageId%20eq%20${quote(id)}&$select=isDraft`, there = async (own: boolean) => (await this.http.get(at, { own })).value.some((x: any) => !x.isDraft);
    // From a shared mailbox, the copy can be with whoever sent it.
    if (await there(false) || this.http.mailbox && await there(true)) return true;
    return direct && !this.http.mailbox && Date.now() - Number(state.slice(7) || NaN) > LATE ? false : null;
  }
}
