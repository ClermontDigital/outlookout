import type { ConnectionOptions } from 'node:tls';
import type { FetchMessageObject, ImapFlow, MailboxObject, SearchObject, StatusObject } from 'imapflow';
import type { ServerConfig } from '../../shared/types.ts';
import { ago } from '../clock.ts';
import { MailError, type Context, type Envelope, type Provider } from '../provider.ts';
import { parseMail } from '../mime.ts';
import { imapKey, type FolderRec, type MessageRec, type Op, type RemoteMessage, type RemoteState } from '../store/mailstore.ts';
import { certain, exact, likely, ofRemote, ours, type Traits } from './imap-find.ts';
import { importance, planFolders, type FolderPlan } from './imap-folders.ts';
import { LARGEST, Line, pause } from './imap-line.ts';
import { HEADERS, isDeleted, ranges, toMessage, toState } from './imap-messages.ts';
import { canKeep, Changes, numberIn } from './imap-ops.ts';
import { sendMail, type Login } from './smtp.ts';

export interface ImapOptions {
  token?: () => Promise<string>; tlsOptions?: ConnectionOptions;
  /** How long to listen before asking the server again. Home routers forget quiet connections well before the protocol's 29 minutes. */
  idleMs?: number;
  /** How often to look for new mail when the server can't announce it. */
  pollMs?: number;
  /** How often to look in the Inbox during a long download of other folders. */
  inboxMs?: number;
  /** How often to compare every read and flagged mark on servers that keep no log of changes. */
  sweepMs?: number;
  /** How long to leave the server in peace after the connection broke in the middle of a change. */
  settleMs?: number;
  /** How long to wait before each new attempt when the connection breaks in the middle of something. */
  retryMs?: number[];
}
/** What a folder looked like on the server after the last complete sync. */
interface Mark {
  /** The number the next new message will get. */
  next: number;
  /** Messages the server counts that aren't kept here: marked as deleted, or not readable. */
  extra: number;
  unseen: number; swept: number;
  /** When replies, forwards and categories were last read for every message. */
  read?: number;
  /** The server renumbered the folder and matching the messages up again hasn't finished. */
  rematch?: boolean;
}
const PAGE = 250, LOCAL = 10_000, SWEEP = 5 * 60_000, DAY = 86_400_000;
const HOPELESS = 10; // tries of one change, with longer and longer pauses between them: about half an hour
const ROW = { uid: true, flags: true, internalDate: true, size: true, envelope: true, bodyStructure: true, headers: HEADERS };
const tick = () => new Promise<void>(r => setImmediate(r));

export class ImapProvider implements Provider {
  private ctx: Context;
  private o: ImapOptions;
  private main: Line;
  private content: Line;
  private changes: Changes;
  private smtp: ServerConfig | undefined;
  private plans = new Map<string, FolderPlan>();
  private gmail = false;
  /** Things the server announced about the Inbox since it was last read. */
  private news = { mail: false, other: false };
  private onNews: () => void = () => {};
  private inboxPath: string | null = null;
  private working = false;
  private brokeAt = -Infinity;
  private inboxAt = 0;
  private steps = 0;
  private hurt = new Map<string, number>();
  /** Folders found to be renumbered while sending a change. */
  private outdated = new Set<number>();
  private wants: { m: MessageRec; ok: (b: Buffer) => void; no: (e: unknown) => void; alone?: boolean }[] = [];
  private pumping = false;
  private listening: Promise<unknown> | null = null;
  private todo = { done: 0, total: 0 };

  constructor(ctx: Context, options: ImapOptions = {}) {
    this.ctx = ctx; this.o = options;
    const { config } = ctx.store.account(ctx.accountId);
    if (!config.imap) throw new MailError('auth', 'This account has no incoming mail server. Remove it and add it again.');
    this.smtp = config.smtp;
    this.gmail = /(^|\.)(gmail|googlemail)\.com$/i.test(config.imap.host);
    const line = { config: config.imap, login: () => this.login(), tlsOptions: options.tlsOptions, idleMs: options.idleMs ?? 9 * 60_000, quietMs: 2 * 60_000 };
    this.main = new Line({ ...line, onChange: (path, what) => this.noticed(path, what) });
    this.content = new Line(line);
    this.changes = new Changes({ store: ctx.store, accountId: ctx.accountId, line: this.main, gmail: () => this.gmail, ready: () => this.ready(), relist: () => this.list(), outdated: id => { this.outdated.add(id); } });
    ctx.signal.addEventListener('abort', () => { this.main.drop(); this.content.drop(); }, { once: true });
  }
  private async login(): Promise<Login> {
    if (this.o.token) return { accessToken: await this.o.token() };
    const { password } = await this.ctx.secret();
    if (!password) throw new MailError('auth', 'Enter the password for this account.');
    return { password };
  }
  private noticed(path: string, what: 'mail' | 'gone' | 'flags') {
    if (path !== this.inboxPath || this.working && what !== 'mail') return; // our own changes come back as announcements too
    if (what === 'mail') this.news.mail = true; else this.news.other = true;
    this.onNews();
  }
  private inbox() { const f = this.ctx.store.role(this.ctx.accountId, 'inbox'); this.inboxPath = f.remoteId; return f; }
  private check() { if (this.ctx.signal.aborted) throw new MailError('offline', 'Stopping'); }

  /** Run something, carrying on through lost connections as long as each attempt gets somewhere. */
  private async steady<T>(line: Line, tries: number, run: () => Promise<T>): Promise<T> {
    const waits = this.o.retryMs ?? [500, 2000, 5000, 10_000];
    for (let n = 0; ;) {
      const before = this.steps;
      try { return await run(); } catch (e) {
        const err = line.problem(e);
        if (err.kind !== 'offline' || this.ctx.signal.aborted) throw err;
        if (this.steps > before) n = 0;
        if (n >= tries) throw err;
        await pause(waits[Math.min(n++, waits.length - 1)]!, this.ctx.signal);
        this.check();
      }
    }
  }

  // ---- folders -----------------------------------------------------------------------------------------
  private async ready() { if (!this.plans.size) await this.list(); }
  private async list(): Promise<Map<string, StatusObject>> {
    const { store, accountId } = this.ctx, c = await this.main.get();
    this.gmail ||= c.capabilities.has('X-GM-EXT-1');
    const found = await this.main.must(c, () => c.list({ statusQuery: { messages: true, uidNext: true, uidValidity: true, unseen: true, highestModseq: true } }));
    const plans = planFolders(found, { prefix: this.main.prefix, gmail: this.gmail });
    // Folders missing from this list are removed here, so an obviously broken answer must not be believed.
    if (!plans.some(p => p.role === 'inbox')) throw new MailError('retry', 'The server sent an incomplete list of folders.');
    this.plans = new Map(plans.map(p => [p.remoteId, p]));
    store.syncFolders(accountId, plans);
    const bin = found.find(l => l.path === plans.find(p => p.role === 'trash')?.remoteId);
    store.setFlatTrash(accountId, this.gmail || !!bin && (!bin.delimiter || [...bin.flags].some(f => /^\\noinferiors$/i.test(f))));
    for (const f of store.folders(accountId)) if (f.remoteId && !f.complete && !this.plans.get(f.remoteId)?.selectable) store.setFolderState(f.id, { complete: true });
    return new Map(found.flatMap(l => l.status ? [[l.path, l.status] as const] : []));
  }

  // ---- reading -----------------------------------------------------------------------------------------
  async sync(quick: boolean): Promise<void> {
    await this.steady(this.main, quick ? 2 : 3, async () => { // a few seconds, then the person is told; the manager keeps trying
      this.check();
      // Everything else done here waits behind the change that ran into it, so these can't wait for the next full sync.
      for (const id of this.outdated) {
        if (this.alive(id)) try { await this.syncFolder(id); } catch (e) { if (!['gone', 'rejected'].includes(this.main.problem(e).kind)) throw e; }
        this.outdated.delete(id);
      }
      if (quick && this.inbox().remoteId) return this.syncInbox();
      const status = await this.list(), { store, accountId } = this.ctx;
      if (quick) return this.syncInbox();
      // Counts for the folder that's open can be out of date, so that one is always read again.
      const open = this.main.live?.mailbox, due = store.folders(accountId).filter(f => f.remoteId && this.plans.get(f.remoteId)?.selectable && (open && open.path === f.remoteId || !this.unchanged(f, status.get(f.remoteId))))
        .sort((a, b) => importance(a.role) - importance(b.role));
      this.todo = { done: 0, total: due.reduce((n, f) => n + Math.max(0, (status.get(f.remoteId!)?.messages ?? 0) - this.count(f.id)), 0) };
      for (const f of due) {
        await this.between(null);
        // One folder that can't be opened, such as someone's shared mailbox, mustn't hold up the rest.
        if (this.alive(f.id)) try { await this.syncFolder(f.id); } catch (e) { if (f.role === 'inbox' || !['gone', 'rejected'].includes(this.main.problem(e).kind)) throw e; }
      }
      this.todo = { done: 0, total: 0 };
    });
  }
  private async syncInbox() {
    const f = this.inbox();
    const c = this.main.live, quiet = () => !this.news.mail && !this.news.other;
    // Still listening to the Inbox and nothing was announced: one question proves the connection works and collects anything missed.
    if (c?.mailbox && c.mailbox.path === f.remoteId && quiet() && ago(this.inboxAt) < SWEEP && await this.main.get(true) === c && quiet() && c.mailbox && this.current(f, c.mailbox)) return;
    await this.syncFolder(f.id, true);
  }
  private alive(id: number) { return Boolean(this.ctx.store.db.get('SELECT 1 FROM folders WHERE id=?', id)); }
  private count(id: number) { return this.ctx.store.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE folder_id=? AND uid IS NOT NULL', id)!.n; }
  private get sweep() { return this.o.sweepMs ?? SWEEP; }
  private mark(f: FolderRec): Mark { return { next: 1, extra: 0, unseen: -1, swept: 0, ...JSON.parse(f.cursor ?? '{}') }; }
  /** Whether an open folder still looks as it did after the last sync. Mail can arrive while another folder is open, and then nobody announces it. */
  private current(f: FolderRec, box: MailboxObject): boolean {
    const m = this.mark(f);
    return f.complete && String(box.uidValidity) === f.uidvalidity && (box.uidNext ?? 0) <= m.next && box.exists - this.count(f.id) === m.extra && (!f.modseq || !box.highestModseq || String(box.highestModseq) === f.modseq);
  }
  private unchanged(f: FolderRec, s?: StatusObject): boolean {
    const m = this.mark(f);
    return Boolean(s && f.complete && f.uidvalidity === String(s.uidValidity) && s.uidNext === m.next && s.messages! - this.count(f.id) === m.extra
      && (s.highestModseq ? String(s.highestModseq) === f.modseq : s.unseen === m.unseen && ago(m.swept) < 6 * this.sweep));
  }
  private async open(f: FolderRec, again = false) {
    const o = await this.main.open(f.remoteId!, { again });
    if (!again && f.uidvalidity !== String(o.box.uidValidity)) throw new MailError('retry', 'The server reorganised this folder. Reading it again.', 1000);
    return o;
  }

  private async syncFolder(id: number, quick = false): Promise<void> {
    const { store } = this.ctx;
    let f = store.folder(id);
    if (f.role === 'inbox') { quick &&= !this.news.other; this.inboxAt = Date.now(); this.news = { mail: false, other: false }; }
    const { c, box } = await this.open(f, true);
    // Taken now: imapflow moves these along as it reads, and anything that changes from here on belongs to the next sync.
    const at = { next: box.uidNext ?? 0, modseq: box.highestModseq && !box.noModseq ? String(box.highestModseq) : null }, validity = String(box.uidValidity);
    if (f.uidvalidity !== validity) {
      const before = f.uidvalidity !== null;
      store.db.tx(() => {
        if (before) { this.changes.renumbered(id); store.forgetRemoteIds(id); }
        // Content kept for mail that may come back goes by number too, and would end up under another message.
        store.db.run('DELETE FROM departed WHERE account_id=? AND remote_id>=? AND remote_id<?', this.ctx.accountId, `${id}:`, `${id};`);
        store.setFolderState(id, { uidvalidity: validity, modseq: null, cursor: before ? JSON.stringify({ rematch: true }) : null, complete: false });
      });
      f = store.folder(id);
    }
    const old = this.mark(f), first = f.syncedAt === null || Boolean(old.rematch), only = this.plans.get(f.remoteId!)?.only, empty = !this.count(id);
    if (!f.complete) {
      // Flags can change on messages already fetched while a long first download is still going, so remember where it began.
      // Messages moved here before that have marks of unknown age. With no starting point, every mark is compared below.
      if (first && empty && f.modseq === null && at.modseq) { store.setFolderState(id, { modseq: at.modseq }); f = store.folder(id); }
      if (!await this.compare(f, first)) return;
    } else if (!only && !(at.next && at.next <= old.next)) {
      const near = at.next && at.next - old.next <= PAGE;
      const uids = near ? Array.from({ length: at.next - old.next }, (_, i) => old.next + i) : (await this.search(c, { uid: `${old.next}:*`, deleted: false })).filter(u => u >= old.next);
      if (!await this.download(f, this.unknown(id, uids), false)) return;
    }
    const { swept, strays } = await this.flags(f, at.modseq, old, quick, empty);
    const extra = () => { const l = this.main.live; return (l?.mailbox && l.mailbox.path === f.remoteId ? l.mailbox.exists : box.exists) - this.count(id); };
    if (f.complete && (strays || extra() !== old.extra) && !await this.compare(f, false)) return;
    if (old.rematch) store.dropUnmatched(id);
    const waiting = store.pendingOps(this.ctx.accountId) > 0;
    store.setFolderState(id, {
      // It also leaves out messages being moved or deleted, so the lists are compared once more when those are done.
      cursor: JSON.stringify({ next: Math.max(at.next, old.next), extra: waiting ? -1 : extra(), unseen: swept?.unseen ?? old.unseen, swept: swept?.at ?? old.swept, read: swept ? swept.read : old.read } satisfies Mark),
      // The store ignores news about messages with changes still queued, so ask for it again once those are through.
      modseq: waiting && f.modseq ? f.modseq : at.modseq, complete: true, syncedAt: Date.now(),
    });
  }

  private async search(c: ImapFlow, query: SearchObject): Promise<number[]> { return this.main.must(c, () => c.search(query, { uid: true, strict: true })); }
  /** Known numbers in a folder, a page at a time and in order. */
  private *known(id: number): Generator<{ uid: number; is_read: number; flag: number }[]> {
    for (let after = 0; ;) {
      const rows = this.ctx.store.db.all<{ uid: number; is_read: number; flag: number }>('SELECT uid, is_read, flag FROM messages WHERE folder_id=? AND uid>? ORDER BY uid LIMIT ?', id, after, LOCAL);
      if (!rows.length) return;
      yield rows;
      after = rows.at(-1)!.uid;
    }
  }
  private *knownUids(id: number): Generator<number[]> {
    for (let after = 0; ;) {
      const rows = this.ctx.store.db.all<{ uid: number }>('SELECT uid FROM messages WHERE folder_id=? AND uid>? ORDER BY uid LIMIT ?', id, after, LOCAL).map(r => r.uid);
      if (!rows.length) return;
      yield rows;
      after = rows.at(-1)!;
    }
  }
  private unknown(id: number, uids: number[]): number[] {
    if (!uids.length) return uids;
    const have = new Set(this.ctx.store.db.all<{ uid: number }>('SELECT uid FROM messages WHERE folder_id=? AND uid>=?', id, uids[0]!).map(r => r.uid));
    return uids.filter(u => !have.has(u));
  }

  /** Line up the server's list of messages with ours, drop what's gone and fetch what's missing. False if the folder was deleted meanwhile. */
  private async compare(f: FolderRec, first: boolean): Promise<boolean> {
    const { store } = this.ctx, { c, box } = await this.open(f), server = await this.search(c, this.plans.get(f.remoteId!)?.only ?? { deleted: false });
    if (!server.length && box.exists && !this.plans.get(f.remoteId!)?.only && (await this.search(c, { deleted: true })).length < box.exists)
      throw new MailError('retry', 'The server sent an incomplete list of messages.');
    const missing: number[] = [], gone: number[] = [];
    let i = 0;
    for (const page of this.knownUids(f.id)) {
      for (const uid of page) {
        while (i < server.length && server[i]! < uid) missing.push(server[i++]!);
        if (server[i] === uid) i++; else gone.push(uid);
      }
      await tick();
    }
    while (i < server.length) missing.push(server[i++]!);
    for (let n = 0; n < gone.length; n += 500) { if (!this.alive(f.id)) return false; store.removeRemote(f.id, gone.slice(n, n + 500).map(u => imapKey(f.id, u))); await tick(); }
    return this.download(f, missing, first, server.at(-1) ?? 0);
  }

  /** Fetch messages newest first, saving every page, so stopping at any point loses nothing. top: the newest message known about when this began. */
  private async download(f: FolderRec, uids: number[], first: boolean, top = 0): Promise<boolean> {
    const { store } = this.ctx, queue = [...uids].sort((a, b) => b - a), rematch = this.mark(f).rematch;
    // Messages that may be one filed here or known by an old number, but not beyond doubt. They wait until every better claim is settled.
    const doubtful = new Map<string, number[]>();
    const keep = async (list: number[], isFirst: boolean, last = false) => {
      const rows = await this.rows(f, list);
      if (!this.alive(f.id)) return false;
      const ids = store.db.tx(() => {
        const { sure, doubt } = this.adopt(f, rows, last ? m => !rematch || doubtful.get(m.messageId!)!.length === 1 : null);
        for (const m of doubt) if (!last) doubtful.set(m.messageId!, [...doubtful.get(m.messageId!) ?? [], m.uid!]);
        // Told apart by more than the store looks at, so these are added without asking it.
        return [...store.upsert(f.id, sure), ...last ? doubt.map(m => store.insert(this.ctx.accountId, f.id, m)) : []];
      });
      if (last) store.onChange({ messages: [f.id], folders: true });
      if (ids.length) this.ctx.arrived(ids, f, isFirst);
      this.steps++;
      return true;
    };
    if (this.todo.total < queue.length) this.todo = { done: 0, total: queue.length };
    for (let i = 0; i < queue.length; i += PAGE) {
      if (i && !await this.between(f)) return false;
      if (f.role === 'inbox' && this.news.mail && top) {
        this.news.mail = false;
        const { c } = await this.open(f), late = (await this.search(c, { uid: `${top + 1}:*`, deleted: false })).filter(u => u > top);
        if (late.length) { top = late.at(-1)!; if (!await keep(late, false)) return false; }
      }
      if (!await keep(queue.slice(i, i + PAGE), first)) return false;
      this.todo.done = Math.min(this.todo.total, this.todo.done + PAGE);
      if (queue.length > PAGE) this.ctx.status({ state: 'syncing', message: `Downloading ${f.name}…`, progress: { ...this.todo } });
    }
    const later = [...doubtful.values()].flat();
    for (let i = 0; i < later.length; i += PAGE) if (i && !await this.between(f) || !await keep(later.slice(i, i + PAGE), first, true)) return false;
    return true;
  }
  /**
   * Give rows that have no number yet the one of the message that is really theirs. That's mail filed or moved here, or a whole
   * folder the server renumbered. The Message-ID alone could tie someone's message to a stranger's that copies it.
   * sure: for the store to add or update. doubt: shares a Message-ID with such a row, and too little else.
   */
  private adopt(f: FolderRec, list: RemoteMessage[], accept: ((m: RemoteMessage) => boolean) | null): { sure: RemoteMessage[]; doubt: RemoteMessage[] } {
    const { store, accountId } = this.ctx, wanted = list.flatMap(m => m.messageId ?? []), own = f.role === 'sent' || f.role === 'drafts';
    const waiting = wanted.length ? store.db.all<{ id: number; message_id: string; size: number; received: number; subject: string; from_addr: string; moving: number }>(`SELECT id, message_id, size, received, subject, from_addr, EXISTS(SELECT 1 FROM ops WHERE message_id=m.id AND kind NOT IN ('read','flag','answered','categories')) moving
      FROM messages m WHERE +folder_id=? AND remote_id IS NULL AND message_id IN (${wanted.map(() => '?').join(',')}) AND id NOT IN (SELECT message_id FROM outbox)`, f.id, ...wanted) : [];
    if (!waiting.length) return { sure: list, doubt: [] };
    const rows = Map.groupBy(waiting.map(w => ({ ...w, is: { id: w.message_id, size: w.size, received: w.received, subject: w.subject, from: w.from_addr } satisfies Traits, taken: false })), w => w.message_id), sure: RemoteMessage[] = [], doubt: RemoteMessage[] = [];
    for (const m of list) {
      const same = (m.messageId ? rows.get(m.messageId) ?? [] : []).filter(w => !w.taken), is = ofRemote(m);
      if (!same.length || store.db.get('SELECT 1 FROM messages WHERE account_id=? AND remote_id=? UNION ALL SELECT 1 FROM ops WHERE account_id=? AND remote_key=?', accountId, m.remoteId, accountId, m.remoteId)) { sure.push(m); continue; }
      const maybe = same.filter(w => own ? ours(w.is, is) : likely(w.is, is)), row = same.find(w => exact(w.is, is)) ?? (accept?.(m) ? maybe.find(w => own || !w.moving || certain(w.is, is)) : undefined);
      if (row) { row.taken = true; store.setRemoteId(row.id, m.remoteId, m.uid); }
      (row || !maybe.length ? sure : doubt).push(m);
    }
    return { sure, doubt };
  }
  /** A pause in a long job: send what the person just did, look for new mail, then go back to the folder. False if the folder is gone. */
  private async between(f: FolderRec | null): Promise<boolean> {
    await this.ctx.breathe(); this.check();
    if (f?.role !== 'inbox' && ago(this.inboxAt) > (this.o.inboxMs ?? 45_000) && this.inbox().complete) await this.syncFolder(this.inbox().id, true);
    if (!f) return true;
    if (!this.alive(f.id) || this.ctx.store.folder(f.id).remoteId !== f.remoteId) return false;
    await this.open(f);
    return true;
  }

  private async rows(f: FolderRec, uids: number[]): Promise<RemoteMessage[]> {
    const { c } = await this.open(f), keywords = canKeep(c, '\\*'), out: RemoteMessage[] = [], seen = new Set<number>(), wanted = new Set(uids), key = `${f.id}:${uids[0]}`;
    // A page that broke the connection twice contains something this server chokes on, so ask for less about each message.
    if ((this.hurt.get(key) ?? 0) < 2) try {
      for await (const m of c.fetch(ranges(uids), ROW, { uid: true })) {
        if (!wanted.has(m.uid) || !m.flags || !m.envelope) continue;
        seen.add(m.uid);
        if (!isDeleted(m.flags)) out.push(toMessage(f, m, keywords));
      }
      this.main.heard();
    } catch (e) { if (!c.usable) { this.hurt.set(key, (this.hurt.get(key) ?? 0) + 1); throw e; } }
    const basic = async (list: number[]) => {
      for await (const m of c.fetch(ranges(list), { uid: true, flags: true, internalDate: true, size: true, headers: true }, { uid: true })) {
        if (!wanted.has(m.uid) || seen.has(m.uid) || !m.flags || !m.headers) continue;
        seen.add(m.uid);
        if (!isDeleted(m.flags)) out.push(await this.fromHeaders(f, m, keywords));
      }
    };
    const left = () => uids.filter(u => !seen.has(u)), fatal = (e: unknown) => { if (!c.usable) throw e; };
    if (left().length && !(this.hurt.get(key)! >= 2)) await basic(left()).catch(fatal);
    // Still not everything, so go one at a time and step over any that can't be read at all.
    if (this.hurt.get(key)! >= 2 || (left().length && await this.search(c, { uid: ranges(left()), deleted: false }).then(r => r.length))) for (const uid of left()) {
      const one = `${f.id}:${uid}:one`;
      if (this.hurt.has(one)) continue;
      this.hurt.set(one, 1);
      await basic([uid]).catch(fatal);
      if (seen.has(uid)) this.hurt.delete(one);
    }
    return out;
  }
  private async fromHeaders(f: FolderRec, m: FetchMessageObject, keywords: boolean): Promise<RemoteMessage> {
    const p = await parseMail(m.headers!).catch(() => null), base = toMessage(f, m, keywords);
    return p ? { ...base, messageId: p.messageId, inReplyTo: p.inReplyTo, references: p.references, subject: p.subject, from: p.from, to: p.to, cc: p.cc, bcc: p.bcc, replyTo: p.replyTo } : base;
  }

  /** Bring read, flagged and similar marks up to date. */
  private async flags(f: FolderRec, now: string | null, old: Mark, quick: boolean, fresh: boolean): Promise<{ swept?: { at: number; unseen: number; read?: number }; strays?: boolean }> {
    const { store, accountId } = this.ctx, { c, box } = await this.open(f), keywords = canKeep(c, '\\*');
    let strays = false; // news about messages that aren't here: no longer marked as deleted, perhaps
    const apply = (list: FetchMessageObject[]) => {
      const there = list.filter(m => !isDeleted(m.flags)).map(m => m.uid);
      strays ||= there.length > store.db.get<{ n: number }>(`SELECT COUNT(*) n FROM messages WHERE folder_id=? AND uid IN (${there.join(',')})`, f.id)!.n;
      const mine = keywords ? null : new Map(list.length ? store.db.all<{ uid: number; flag: number }>(`SELECT uid, flag FROM messages WHERE folder_id=? AND uid IN (${list.map(m => m.uid).join(',')})`, f.id).map(r => [r.uid, r.flag]) : []);
      store.updateStates(accountId, list.filter(m => !isDeleted(m.flags)).map((m): RemoteState => {
        const s = toState(m.flags!, keywords);
        return { remoteId: imapKey(f.id, m.uid), ...s, flag: s.flag === 0 && mine?.get(m.uid) === 2 ? undefined : s.flag };
      }));
      const deleted = list.filter(m => isDeleted(m.flags)).map(m => imapKey(f.id, m.uid));
      if (deleted.length) store.removeRemote(f.id, deleted);
    };
    const read = async (range: string, since?: string) => {
      const batch: FetchMessageObject[] = [];
      for await (const m of c.fetch(range, { uid: true, flags: true }, { uid: true, ...(since ? { changedSince: BigInt(since) } : {}) })) {
        if (m.uid && m.flags) batch.push(m);
        if (batch.length >= 500) { if (!this.alive(f.id)) return; apply(batch.splice(0)); await tick(); }
      }
      this.main.heard();
      if (this.alive(f.id)) apply(batch);
    };
    if (now && f.modseq && c.enabled.has('CONDSTORE')) {
      if (now === f.modseq || !box.exists) return {};
      const gone: number[] = [], on = (e: { path: string; uid?: number; earlier?: boolean }) => { if (e.uid && e.path === f.remoteId) gone.push(e.uid); };
      c.on('expunge', on);
      try { await read('1:*', f.modseq); } finally { c.off('expunge', on); }
      for (let n = 0; n < gone.length && this.alive(f.id); n += 500) { store.removeRemote(f.id, gone.slice(n, n + 500).map(u => imapKey(f.id, u))); await tick(); }
      return { strays };
    }
    // Without a change log: ask which messages are unread and which are flagged, and compare. Everything is right already after a first download.
    if (quick && f.complete && ago(old.swept) < this.sweep && old.unseen >= 0 && this.unseenHere(f.id) === old.unseen) return {};
    const unseen = new Set(await this.search(c, { seen: false })), flagged = new Set(await this.search(c, { flagged: true, deleted: false }));
    for (const page of this.known(f.id)) {
      const off = page.filter(m => Boolean(m.is_read) === unseen.has(m.uid) || (m.flag === 1) !== flagged.has(m.uid));
      if (off.length) store.updateStates(accountId, off.map(m => ({ remoteId: imapKey(f.id, m.uid), isRead: !unseen.has(m.uid), flag: flagged.has(m.uid) ? 1 as const : m.flag === 2 ? 2 as const : 0 as const })));
      await tick();
    }
    // Replied, forwarded and categories can only be read message by message: all of them in ordinary folders, and in huge ones the latest, with the rest once a day.
    const all = box.exists <= 5000 || ago(old.read ?? 0) > DAY;
    const recent = fresh || all ? [] : store.db.all<{ uid: number }>('SELECT uid FROM messages WHERE folder_id=? AND uid IS NOT NULL ORDER BY uid DESC LIMIT 1000', f.id).map(r => r.uid);
    if (!fresh && box.exists && (all || recent.length)) await read(all ? '1:*' : ranges(recent));
    return { swept: { at: Date.now(), unseen: unseen.size, read: fresh || all ? Date.now() : old.read }, strays: strays || !fresh && old.extra !== 0 };
  }
  private unseenHere(id: number) { return this.ctx.store.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE folder_id=? AND is_read=0 AND uid IS NOT NULL', id)!.n; }

  // ---- listening ---------------------------------------------------------------------------------------
  async wait(ms: number, signal: AbortSignal): Promise<void> {
    const f = this.inbox(), end = performance.now() + ms;
    if (signal.aborted) return;
    if (!f.remoteId || !f.complete) return pause(ms, signal);
    let opened: { c: ImapFlow; box: MailboxObject; fresh: boolean };
    try { opened = await this.main.open(f.remoteId); } catch (e) { if (signal.aborted) return; throw this.main.problem(e); }
    const { c, box, fresh } = opened;
    if (this.news.mail || this.news.other || fresh && !this.current(f, box)) return;
    const stop = new AbortController(), enough = () => stop.abort(), all = AbortSignal.any([signal, stop.signal]);
    // Mail tends to come in bursts, so give the rest a moment to land.
    this.onNews = () => { setTimeout(enough, 100); };
    c.once('close', enough);
    void this.listen(c, all);
    try { await pause(Math.max(0, end - performance.now()), all); }
    finally { this.onNews = () => {}; c.off('close', enough); enough(); }
  }
  private async listen(c: ImapFlow, signal: AbortSignal) {
    while (!signal.aborted && c.usable) {
      if (c.capabilities.has('IDLE')) {
        const began = performance.now();
        await (this.listening ??= c.idle().catch(() => false).finally(() => { this.listening = null; }));
        this.main.heard();
        if (performance.now() - began > 1000) continue;
      }
      // No announcements from this server, or it turned the request down: look every so often instead.
      await pause(this.o.pollMs ?? 60_000, signal);
      if (!signal.aborted) await c.noop().catch(() => {});
    }
  }

  // ---- changes made here -------------------------------------------------------------------------------
  async execute(op: Op): Promise<void> {
    try { await this.attempt(op); }
    catch (e) {
      // "Try later" has to be true. If the server keeps failing on this one change while it answers other things, it won't ever take it, and everything behind it is stuck.
      if (!(e instanceof MailError && e.kind === 'retry' && e.fault) || op.attempts + 1 < HOPELESS) throw e;
      const c = await this.main.get().catch(() => null); if (!c || !await c.noop().then(() => true, () => false)) throw e;
      throw new MailError('rejected', `${this.ctx.store.account(this.ctx.accountId).config.imap?.host ?? 'The server'} could not make that change.`);
    }
  }
  private async attempt(op: Op): Promise<void> {
    let tries = 0;
    await this.steady(this.main, 1, async () => {
      // The server may still be busy with what it was sent just before the connection broke, and the same move twice at once makes two copies.
      const rest = this.brokeAt + (this.o.settleMs ?? 1500) - performance.now();
      if (rest > 0) { await pause(rest, this.ctx.signal); this.check(); }
      this.working = true;
      // A second try means the first may have worked and only its answer was lost.
      try { await this.changes.run({ ...op, attempts: op.attempts + tries++ }); } catch (e) { if (!this.main.live) this.brokeAt = performance.now(); throw e; } finally { this.working = false; }
    });
  }

  // ---- content -----------------------------------------------------------------------------------------
  /** Requests made together are answered with one command, which is many times faster than one each. */
  fetchBody(m: MessageRec): Promise<Buffer> {
    if (m.size > LARGEST) return Promise.reject(new MailError('rejected', 'This message is too large to download.'));
    return new Promise((ok, no) => { this.wants.push({ m, ok, no }); if (!this.pumping) { this.pumping = true; setImmediate(() => void this.pump()); } });
  }
  private async pump() {
    while (this.wants.length) {
      const first = this.wants[0]!, folder = first.m.folderId;
      let size = 0;
      const group = first.alone ? [first] : this.wants.filter(w => w.m.folderId === folder && !w.alone).filter((w, i) => { size += w.m.size; return !i || i < 25 && size < 8e6; });
      this.wants = this.wants.filter(w => !group.includes(w));
      const open = new Map<number, (typeof group)>();
      let asked = false;
      try {
        const f = this.ctx.store.folder(folder);
        for (const w of group) {
          const now = this.ctx.store.message(w.m.id), uid = numberIn(now, folder);
          if (!now) w.no(new MailError('gone', 'That message was deleted.'));
          else if (!uid || now.folderId !== folder || !f.remoteId) w.no(new MailError('retry', 'This message is being moved. Trying again in a moment.', 2000));
          else open.set(uid, [...open.get(uid) ?? [], w]);
        }
        if (open.size) await this.steady(this.content, 1, async () => {
          const { c, box } = await this.content.open(f.remoteId!, { readOnly: true });
          if (String(box.uidValidity) !== f.uidvalidity) { this.content.drop(); throw new MailError('retry', 'The server reorganised this folder. Trying again in a moment.', 5000); }
          asked = true;
          for await (const r of c.fetch(ranges([...open.keys()]), { uid: true, source: true }, { uid: true })) {
            if (!r.source?.length) continue;
            for (const w of open.get(r.uid) ?? []) w.ok(r.source);
            open.delete(r.uid); this.content.heard();
          }
        });
        for (const w of [...open.values()].flat()) w.no(new MailError('gone', 'That message is no longer on the server.'));
      } catch (e) { let err = e; try { err = this.content.problem(e); } catch { /* not about the server */ }
        // One message the server can't hand over makes it refuse all that were asked for with it.
        const left = [...open.values()].flat();
        if (asked && left.length > 1 && (err as MailError).kind === 'rejected') this.wants.push(...left.map(w => ({ ...w, alone: true }))); else for (const w of group) w.no(err);
      }
    }
    this.pumping = false;
  }

  async send(raw: Buffer, envelope: Envelope): Promise<{ savedToSent: boolean }> {
    if (!this.smtp) throw new MailError('rejected', 'This account has no outgoing mail server, so it can\'t send.');
    await sendMail(this.smtp, await this.login(), raw, envelope, { tlsOptions: this.o.tlsOptions, signal: this.ctx.signal });
    return { savedToSent: /^smtp\.(gmail|googlemail)\.com$/i.test(this.smtp.host) }; // not its relay for organisations, which keeps no copy
  }
  async close(): Promise<void> { await Promise.all([this.main.stop(), this.content.stop()]); }
}
