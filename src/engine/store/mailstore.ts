import { randomUUID } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { dayStart, dayText } from '../../shared/days.ts';
import { isShared } from '../../shared/accounts.ts';
import { DEFAULT_SETTINGS } from '../../shared/settings.ts';
import type * as T from '../../shared/types.ts';
import { unturned } from '../../shared/unsafe.ts';
import { isDue, LONGEST } from '../clock.ts';
import type { ReminderSource } from '../reminders.ts';
import { Careful } from './careful.ts';
import { ContentAway, ContentDamaged, ContentMissing, ContentStore, sha256, type Origin, type Stored } from './content.ts';
import { Conversations, grouped } from './conversations.ts';
import { Grouping } from './grouping.ts';
import { Db, isDamage, isStorage, keptIn, OWN, trouble, type Param, type Row } from './db.ts';
import { Diary } from './diary.ts';
import type { Key } from './keys.ts';
import { parseSearch, type ParsedSearch } from './query.ts';
import { SearchIndex } from './search.ts';
import { linksOf, Threads, type Links } from './threads.ts';
import { Vault, type Verify } from './vault.ts';

export interface FolderRec extends T.Folder { remoteId: string | null; uidvalidity: string | null; modseq: string | null; cursor: string | null; complete: boolean; syncedAt: number | null }
export interface MessageRec extends T.MessageRow { remoteId: string | null; uid: number | null; messageId: string | null; bodyState: 0 | 1 | 2; content: Stored | null }
export interface RemoteFolder { remoteId: string; parentRemoteId: string | null; name: string; role: T.FolderRole | null; position?: number }
export interface Recipients { to: T.Address[]; cc: T.Address[]; bcc: T.Address[]; replyTo: T.Address[] }
/** A message as a server describes it. */
export interface RemoteMessage extends Partial<Recipients>, Links {
  /** Unique within the account. IMAP uses imapKey(folderId, uid). */
  remoteId: string; uid?: number;
  subject: string; from: T.Address; to: T.Address[];
  received: number; size: number; preview?: string;
  isRead: boolean; flag: T.FlagState; isAnswered?: boolean; isForwarded?: boolean; isDraft?: boolean;
  importance?: T.Importance; hasAttachments: boolean; categories?: string[];
  /** Left out by servers that have no room for them. */ flagStart?: number | null; flagDue?: number | null; remindAt?: number | null;
}
export interface RemoteState { remoteId: string; isRead?: boolean; flag?: T.FlagState; isAnswered?: boolean; isForwarded?: boolean; importance?: T.Importance; categories?: string[]; flagStart?: number | null; flagDue?: number | null }
export type OpKind = 'read' | 'flag' | 'categories' | 'answered' | 'move' | 'delete' | 'append' | 'draft' | 'draft-delete'
  | 'folder-create' | 'folder-rename' | 'folder-move' | 'folder-delete' | 'folder-empty' | 'event-save' | 'event-delete' | 'event-respond' | 'contact-save' | 'contact-delete' | 'task-save' | 'task-delete';
export interface Op { id: number; accountId: string; kind: OpKind; messageId: number | null; remoteKey: string | null; payload: Row; attempts: number; created: number }
export interface Secret { password?: string; refreshToken?: string; accessToken?: string; expires?: number; /** What Microsoft lets us do with these, as asked for and given. */ scopes?: string }

export const imapKey = (folderId: number, uid: number) => `${folderId}:${uid}`;
const ROW = `m.id, m.account_id, m.folder_id, m.subject, m.from_name, m.from_addr, m.to_text, m.received, m.size, m.preview, m.is_read, m.flag, m.is_answered, m.is_forwarded, m.is_draft, m.importance, m.has_attachments, m.categories, m.flag_start, m.flag_due, m.remind_at, (SELECT json_extract(o.envelope, '$.sendAt') FROM outbox o WHERE o.message_id=m.id) send_at`;
const REC = `${ROW}, m.remote_id, m.uid, m.message_id, m.body_state, m.content_hash, m.content_shard`;
const followUp = (r: Row): T.FollowUp => ({ flagStart: r.flag_start ? dayStart(r.flag_start) : null, flagDue: r.flag_due ? dayStart(r.flag_due) : null, remindAt: r.remind_at });
/** The dates to store. What nobody mentions stays; without a flag there are none, and what is done needs no reminder. */
function dates(flag: number, was: T.FollowUp | null, says: Partial<T.FollowUp>): [start: string | null, due: string | null, remind: number | null] {
  const at = (k: keyof T.FollowUp) => says[k] === undefined ? was?.[k] ?? null : says[k], day = (t: number | null) => flag && t !== null ? dayText(t) : null;
  return [day(at('flagStart')), day(at('flagDue')), flag === 1 ? at('remindAt') : null];
}
const toRow = (r: Row): T.MessageRow => ({
  id: r.id, accountId: r.account_id, folderId: r.folder_id, subject: r.subject, fromName: r.from_name, fromAddr: r.from_addr, to: r.to_text,
  received: r.received, size: r.size, preview: r.preview, isRead: !!r.is_read, flag: r.flag, isAnswered: !!r.is_answered, isForwarded: !!r.is_forwarded,
  isDraft: !!r.is_draft, importance: r.importance, hasAttachments: !!r.has_attachments, categories: r.categories === '[]' ? [] : JSON.parse(r.categories), ...followUp(r), ...(r.send_at ? { sendAt: r.send_at } : {}),
});
const toRec = (r: Row): MessageRec => ({ ...toRow(r), remoteId: r.remote_id, uid: r.uid, messageId: r.message_id, bodyState: r.body_state, content: r.content_hash ? { hash: r.content_hash, shard: r.content_shard } : null });
const toFolder = (r: Row): FolderRec => ({ id: r.id, accountId: r.account_id, parentId: r.parent_id, name: r.name, role: r.role, total: r.total, unread: r.unread, favorite: !!r.favorite, position: r.position,
  remoteId: r.remote_id, uidvalidity: r.uidvalidity, modseq: r.modseq, cursor: r.cursor, complete: !!r.complete, syncedAt: r.synced_at });
const names = (a: T.Address[]) => a.map(x => unturned(x.name) || x.address).join('; ');
/** Names without the marks that make text run backwards, which can dress one address up as another. */
const people = (m: { to: T.Address[]; cc?: T.Address[]; bcc?: T.Address[]; replyTo?: T.Address[] }): Recipients => { const plain = (a: T.Address[] = []) => a.map(x => ({ name: unturned(x.name), address: x.address })); return { to: plain(m.to), cc: plain(m.cc), bcc: plain(m.bcc), replyTo: plain(m.replyTo) }; };
const marks = (n: number) => Array(n).fill('?').join(',');
const chunk = <X>(a: X[], n = 500) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const tick = () => new Promise<void>(r => setImmediate(r));
const CHOSEN = "COALESCE(json_extract(envelope,'$.sendAt'),0)";
/** No server has it, and none ever had. */
const NOWHERE = 'm.remote_id IS NULL AND m.was_there=0';
/** A message the server refused: why, and where an earlier version of it is. */
export interface Refused { why: string; older?: { remoteId: string; from: number; fromRemote: string | null; uid: number | null; base?: string[] } }
const messages = (n: number) => n === 1 ? '1 message' : `${n.toLocaleString()} messages`;
const UNREAD = '(This message could not be read completely)';
const ROLE_NAMES: [T.FolderRole, string][] = [['inbox', 'Inbox'], ['drafts', 'Drafts'], ['sent', 'Sent Items'], ['trash', 'Deleted Items'], ['junk', 'Junk Email'], ['outbox', 'Outbox'], ['archive', 'Archive']];
/** What a list can be in order of, other than the date. */
const BY = { from: "COALESCE(NULLIF(m.from_name,''),m.from_addr)", subject: "ltrim(replace(replace(replace(lower(m.subject),'re:',''),'fw:',''),'fwd:',''))", size: 'm.size' }, NOCASE = ' COLLATE NOCASE';
/** What else people call these folders, whatever the server calls them. */
const CALLED: [T.FolderRole, RegExp][] = [['inbox', /^inbox$/], ['drafts', /^drafts?$/], ['sent', /^sent( (items|mail|messages))?$/], ['trash', /^(deleted( (items|messages|mail))?|trash|(recycle )?bin)$/], ['junk', /^(junk( (e-?mail|mail))?|spam)$/], ['outbox', /^outbox$/], ['archive', /^archived?$/]];
/** A name without capitals and accents. */
const simple = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
const ORDER: Record<string, number> = { inbox: 0, drafts: 1, sent: 2, trash: 3, archive: 4, junk: 20000, outbox: 20001 };

export const DEFAULT_CATEGORIES: T.Category[] = [['Blue', '#3A96DD'], ['Green', '#5FBE7D'], ['Orange', '#FF8C00'], ['Purple', '#8764B8'], ['Red', '#E74856'], ['Yellow', '#E8C500']].map(([n, color]) => ({ name: `${n} category`, color: color! }));

/** Something someone did to messages. ids: those it still speaks for. */
interface Undo { id: number; label: string; what: 'read' | 'flag' | 'categories' | 'place' | 'folder'; ids: Set<number>; /** What it's about when it isn't about mail. */ folder?: number; run: (ids: Set<number>) => void }
export type Change = { folders?: boolean; accounts?: boolean; messages?: number[]; /** Folders where only what belongs together has changed. */ conversations?: number[]; body?: number; calendar?: boolean; contacts?: boolean; tasks?: boolean };

export class MailStore {
  readonly dir: string;
  readonly vault: Vault;
  readonly db: Db;
  readonly content: ContentStore;
  readonly search: SearchIndex;
  readonly careful: Careful;
  readonly grouping: Grouping;
  readonly threads: Threads;
  private conversations: Conversations;
  /** Set by the owner to hear about changes and about new queued work. */
  onChange: (c: Change) => void = () => {};
  onOp: (accountId: string) => void = () => {};
  private undoStack: Undo[] = [];
  /** Never one from before a restart: a notice on screen can still hold that. */
  private undoId = Date.now();
  /** The copy of what is in the calendar, contacts and tasks only here. */
  diary!: Diary;
  private settingsCache: T.Settings | null = null;

  /** hung: the engine was stopped last time because it had stopped answering. */
  constructor(dir: string, opts: { shardLimit?: number; hung?: boolean; /** What to encrypt everything with. */ key?: Key | null } = {}) {
    this.dir = dir; this.began = Date.now();
    mkdirSync(dir, { recursive: true }); keptIn(dir);
    this.vault = new Vault(dir, opts.key);
    this.db = this.vault.open();
    const { key } = this.vault;
    this.grouping = new Grouping(this.db);
    this.threads = new Threads(this.db, this.grouping, folders => { if (this.grouping.ready) this.onChange({ conversations: folders }); });
    this.conversations = new Conversations(this.db, () => this.inboxes(), () => this.binned());
    try {
      this.content = new ContentStore(path.join(dir, 'content'), this.vault.quarantineDir, opts.shardLimit, key);
      this.search = new SearchIndex(this.db, path.join(dir, 'search.db'), key?.lock('search'));
      this.careful = new Careful(dir, JSON.parse(this.kv('unreadable') ?? '{}'), s => this.setKv('unreadable', JSON.stringify(s)), Boolean(opts.hung));
      this.content.onDamage = n => void this.repairContent(n);
      this.content.highest = Math.max(0, ...this.shards(), ...this.known(), ...this.content.used()); // a file of which nothing could be saved has left no message behind, and its number is still taken
      this.content.onNew = n => { if (!this.known().has(n)) this.setKnown([...this.known(), n]); };
      if (this.kv('mail-files') === null) this.setKnown(this.vault.restored ? [] : this.shards()); // one that nothing refers to is gone through first
      if (this.kv('profile-back')) this.restoreProfile();
      this.ensureLocal();
      this.carryOver();
      this.diary = new Diary(this.db, this.vault.cabinet);
      this.restoreDiary();
      this.aliveBefore = Number(this.kv('alive-at')) || null; this.alive();
    } catch (e) { if (isDamage(e)) this.vault.suspect(); this.db.close(); this.vault.release(); throw e; }
  }

  // ---- key/value and settings -------------------------------------------------------------------
  kv(key: string): string | null { return this.db.get<{ value: string }>('SELECT value FROM kv WHERE key=?', key)?.value ?? null; }
  setKv(key: string, value: string | null) {
    if (value === null) this.db.run('DELETE FROM kv WHERE key=?', key);
    else this.db.run('INSERT INTO kv VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value);
  }
  settings(): T.Settings { return this.settingsCache ??= { ...DEFAULT_SETTINGS, ...JSON.parse(this.kv('settings') ?? '{}') }; }
  setSettings(patch: Partial<T.Settings>): T.Settings {
    const next = { ...this.settings() };
    for (const k of Object.keys(patch) as (keyof T.Settings)[]) if (k in DEFAULT_SETTINGS && patch[k] !== undefined) (next as Row)[k] = patch[k];
    this.setKv('settings', JSON.stringify(next));
    this.settingsCache = next;
    this.saveProfile();
    return next;
  }
  /** There used to be one choice of signature for all accounts. Also after a repair, which can bring that back from the copy. */
  private carryOver() {
    const { signatureNew, signatureReply, ...s } = JSON.parse(this.kv('settings') ?? '{}') as Partial<T.Settings> & { signatureNew?: string | null; signatureReply?: string | null };
    if (signatureNew === undefined && signatureReply === undefined) return;
    const use = { new: signatureNew ?? null, reply: signatureReply ?? null };
    this.setKv('settings', JSON.stringify({ ...s, signatureFor: s.signatureFor ?? Object.fromEntries(use.new || use.reply ? this.accounts().map(a => [a.id, use]) : []) }));
    this.saveProfile();
  }
  categories(): T.Category[] { return JSON.parse(this.kv('categories') ?? 'null') ?? DEFAULT_CATEGORIES; }
  setCategories(c: T.Category[]) { this.setKv('categories', JSON.stringify(c)); this.saveProfile(); }
  groups(): T.ContactGroup[] { return JSON.parse(this.kv('groups') ?? '[]'); }
  searches(): string[] { return JSON.parse(this.kv('searches') ?? '[]') as string[]; }
  noteSearch(text: string): string[] { const s = text.trim().slice(0, 300), all = [s, ...this.searches().filter(x => x !== s)].filter(Boolean).slice(0, 8); this.setKv('searches', JSON.stringify(all)); return all; }
  setGroups(g: T.ContactGroup[]) { this.setKv('groups', JSON.stringify(g)); this.saveProfile(); this.onChange({ contacts: true }); }

  /** Accounts, folders and settings in a small readable file, so even total loss of the index doesn't mean setting up again. */
  saveProfile() {
    const all = (t: string) => this.db.all(`SELECT * FROM ${t}`);
    // The index already has it, so not being able to write this copy just now must not make the action itself fail.
    try { this.vault.cabinet.write('profile', JSON.stringify({ version: 1, accounts: all('accounts'), folders: this.db.all('SELECT id, account_id, parent_id, name, role, remote_id, position, favorite, complete FROM folders'), rules: all('rules'), kv: this.db.all("SELECT * FROM kv WHERE key IN ('settings','categories','groups','removed-accounts')") }, null, 1)); this.profileWaiting = false; }
    catch (e) { this.profileWaiting = true; console.error('could not save the account list copy', (e as Error).message); }
  }
  private profileWaiting = false;
  private removedAccounts(): string[] { return JSON.parse(this.kv('removed-accounts') ?? '[]'); }
  /** After the index was replaced, before anything is added to it or the copy is written again. A copy that can't be read just now is waited for: starting without it would overwrite it. */
  private restoreProfile() {
    let text: string | null;
    try { text = this.vault.cabinet.read('profile'); } catch (e) { if (isDamage(e) || isStorage(e) || (e as { code?: string }).code) throw e; text = null; this.vault.note('problem', `Account settings could not be read back (${(e as Error).message}).`); this.vault.cabinet.setAside('profile'); }
    if (text === null) { this.setKv('profile-back', null); return; }
    try {
      const p = JSON.parse(text) as { accounts: Row[]; folders?: Row[]; rules: Row[]; kv: Row[] };
      // Mail kept only here is complete by definition; a server's folders are gone through again.
      const locals = new Set(p.accounts.filter(x => x.kind === 'local').map(x => x.id)), a = (f: Row) => Number(locals.has(f.account_id)), target = (r: Row): number | null => (JSON.parse(r.actions) as { moveTo?: number }).moveTo ?? null;
      this.db.tx(() => {
        for (const a of p.accounts) this.db.run('INSERT INTO accounts(id,kind,email,name,config,secret,position,removed) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET secret=excluded.secret, name=excluded.name, config=excluded.config', a.id, a.kind, a.email, a.name, a.config, a.secret, a.position, a.removed);
        for (const k of p.kv) this.setKv(k.key, k.value);
        // An account removed after the backup was made stays removed.
        for (const id of this.removedAccounts()) this.db.run("UPDATE accounts SET removed=1, secret=NULL WHERE id=? AND kind<>'local'", id);
        // Folders keep their numbers, which rules and the labels on stored mail refer to. Parents once they are all there.
        for (const f of p.folders ?? []) this.db.run('INSERT OR IGNORE INTO folders(id,account_id,name,role,remote_id,position,favorite,complete) SELECT ?,id,?,?,?,?,?,? FROM accounts WHERE id=?', f.id, f.name, f.role, f.remote_id, f.position, f.favorite, a(f), f.account_id);
        for (const f of p.folders ?? []) this.db.run('UPDATE folders SET name=?, favorite=?, parent_id=(SELECT id FROM folders WHERE id=?) WHERE id=? AND account_id=?', f.name, f.favorite, f.parent_id, f.id, f.account_id);
        if (!this.db.get('SELECT 1 FROM rules')) for (const r of p.rules) this.db.run('INSERT INTO rules(id,name,enabled,position,stop,conditions,actions) VALUES(?,?,?,?,?,?,?)', r.id, r.name, this.db.get('SELECT 1 WHERE ? IS NULL OR ? IN (SELECT id FROM folders)', target(r), target(r)) ? r.enabled : 0, r.position, r.stop, r.conditions, r.actions);
        this.setKv('profile-back', null);
      });
    } catch (e) { if (isDamage(e) || isStorage(e)) throw e; this.vault.note('problem', `Account settings could not be read back (${(e as Error).message}).`); this.vault.cabinet.setAside('profile'); this.setKv('profile-back', null); }
  }

  /** Once for every time the index was replaced, however often it takes to get there. */
  private restoreDiary() {
    if (!this.vault.restored || this.kv('calendar-back')) return;
    try { this.diary.restore(); }
    catch (e) {
      if (isDamage(e) || isStorage(e) || (e as { code?: string }).code) throw e;
      this.vault.note('problem', `The copy of your calendar, contacts and tasks could not be read back (${(e as Error).message}).`); this.diary.setAside();
    }
    this.setKv('calendar-back', '1');
  }

  // ---- accounts ----------------------------------------------------------------------------------
  accounts(): Omit<T.Account, 'status'>[] {
    return this.db.all('SELECT id, kind, email, name, config, position FROM accounts WHERE removed=0 ORDER BY position, rowid').map(a => ({ id: a.id, kind: a.kind, email: a.email, name: a.name, config: JSON.parse(a.config), position: a.position }));
  }
  account(id: string) { const a = this.accounts().find(x => x.id === id); if (!a) throw new Error('That account no longer exists.'); return a; }
  /** What can be done with the calendar of an account. Not set: everything. */
  calendarOf(a: Pick<T.Account, 'id' | 'kind' | 'config'>): T.Account['calendar'] {
    if (!isShared(a) || a.kind === 'local') return undefined;
    const can = this.kv(`graph:${a.id}:calendar-can`); return can === '"write"' ? undefined : can === '"read"' ? 'read' : 'none';
  }
  addAccount(a: { kind: T.AccountKind; email: string; name: string; config: T.AccountConfig; secret?: string; id?: string }): string {
    const id = a.id ?? randomUUID();
    this.db.tx(() => {
      const n = this.db.get<{ n: number }>("SELECT COUNT(*) n FROM accounts WHERE kind<>'local'")!.n;
      this.db.run('INSERT INTO accounts(id,kind,email,name,config,secret,position) VALUES(?,?,?,?,?,?,?)', id, a.kind, a.email, a.name, JSON.stringify(a.config), a.secret ?? null, a.kind === 'local' ? 1000 : n);
      for (const [role, name] of ROLE_NAMES) if (role !== 'archive' || a.kind !== 'local') this.db.run('INSERT INTO folders(account_id,name,role,position,complete) VALUES(?,?,?,?,?)', id, name, role, ORDER[role]!, a.kind === 'local' ? 1 : 0);
    });
    this.saveProfile();
    this.onChange({ accounts: true, folders: true });
    return id;
  }
  updateAccount(id: string, p: { name?: string; position?: number; config?: T.AccountConfig; secret?: string | null }) {
    if (p.name !== undefined) this.db.run('UPDATE accounts SET name=? WHERE id=?', p.name, id);
    if (p.position !== undefined) this.db.run('UPDATE accounts SET position=? WHERE id=?', p.position, id);
    if (p.config !== undefined) this.db.run('UPDATE accounts SET config=? WHERE id=?', JSON.stringify(p.config), id);
    if (p.secret !== undefined) this.db.run('UPDATE accounts SET secret=? WHERE id=?', p.secret, id);
    this.saveProfile();
    if (p.secret === undefined) this.onChange({ accounts: true });
  }
  encryptedSecret(id: string): string | null { return this.db.get<{ secret: string | null }>('SELECT secret FROM accounts WHERE id=?', id)?.secret ?? null; }
  /** Hidden at once, then cleared out in small steps so nothing freezes on a big mailbox. The shared mailboxes it opened go with it: nothing else can open them. */
  async removeAccount(id: string) {
    const along = this.db.all<{ id: string }>("SELECT id FROM accounts WHERE json_extract(config,'$.sharedFrom')=?", id).map(a => a.id);
    this.db.tx(() => { for (const x of [id, ...along]) this.db.run('UPDATE accounts SET removed=1, secret=NULL WHERE id=?', x); this.setKv('removed-accounts', JSON.stringify([...new Set([...this.removedAccounts(), id, ...along])].slice(-50))); });
    this.saveProfile();
    this.onChange({ accounts: true, folders: true });
    const email = this.db.get<{ email: string }>('SELECT email FROM accounts WHERE id=?', id)?.email ?? '';
    for (;;) {
      const rows = this.db.all<Row>('SELECT id, content_hash h, content_shard s FROM messages WHERE account_id=? LIMIT 1000', id);
      if (!rows.length) break;
      const files = chunk(rows.map(r => r.id as number)).flatMap(c => this.db.all<Row>(`SELECT content_hash h, content_shard s FROM draft_files WHERE message_id IN (${marks(c.length)})`, ...c)); // what was attached to its drafts
      this.db.tx(() => { for (const r of rows) this.db.run('DELETE FROM messages WHERE id=?', r.id); });
      this.dropContent([...rows.filter(r => r.h), ...files].map(r => ({ hash: r.h, shard: r.s })));
      await tick();
    }
    // What the server had taken away is kept for a while in case it comes back. With the account gone it can't, so it goes now.
    const kept = this.db.all<Row>('SELECT content_hash h, content_shard s FROM departed WHERE account_id=? AND content_hash IS NOT NULL', id).map(r => ({ hash: r.h as string, shard: r.s as number }));
    this.db.tx(() => { this.db.run('DELETE FROM accounts WHERE id=?', id); this.db.run('DELETE FROM departed WHERE account_id=?', id); this.db.run('DELETE FROM kv WHERE key LIKE ? OR key LIKE ? OR key=?', `graph:${id}:%`, `sort:${id}:%`, `flat-trash:${id}`); this.db.run("DELETE FROM kv WHERE key LIKE 'refused:%' AND CAST(substr(key,9) AS INTEGER) NOT IN (SELECT id FROM messages)"); this.setKv('forget', '1'); });
    this.dropContent(kept);
    if (email) this.vault.forget(email);
    this.saveProfile();
    this.onChange({ calendar: true, contacts: true, tasks: true });
    for (const x of along) await this.removeAccount(x);
  }
  /** Removals that were cut short. Returns whether there were any. */
  async finishRemovals() { const left = this.db.all<{ id: string }>('SELECT id FROM accounts WHERE removed=1'); for (const a of left) await this.removeAccount(a.id); return left.length > 0; }
  localId(): string { return this.db.get<{ id: string }>("SELECT id FROM accounts WHERE kind='local' AND removed=0")!.id; }
  private ensureLocal() { if (!this.db.get("SELECT 1 FROM accounts WHERE kind='local' AND removed=0")) this.addAccount({ kind: 'local', email: '', name: 'On this computer', config: {} }); }

  // ---- folders -------------------------------------------------------------------------------------
  folders(accountId?: string): FolderRec[] {
    return this.db.all(`SELECT f.* FROM folders f JOIN accounts a ON a.id=f.account_id WHERE a.removed=0 ${accountId ? 'AND f.account_id=?' : ''} ORDER BY a.position, f.position, f.name COLLATE NOCASE`, ...(accountId ? [accountId] : [])).map(toFolder);
  }
  folder(id: number): FolderRec { const r = this.db.get('SELECT * FROM folders WHERE id=?', id); if (!r) throw new Error('That folder no longer exists.'); return toFolder(r); }
  role(accountId: string, role: T.FolderRole): FolderRec {
    const r = this.db.get('SELECT * FROM folders WHERE account_id=? AND role=? ORDER BY remote_id IS NULL LIMIT 1', accountId, role);
    if (r) return toFolder(r);
    const id = Number(this.db.run('INSERT INTO folders(account_id,name,role,position) VALUES(?,?,?,?)', accountId, ROLE_NAMES.find(x => x[0] === role)![1], role, ORDER[role]!).lastInsertRowid);
    this.onChange({ folders: true });
    return this.folder(id);
  }
  setFolderState(id: number, s: { remoteId?: string | null; uidvalidity?: string | null; modseq?: string | null; cursor?: string | null; complete?: boolean; syncedAt?: number }) {
    const now = ([['remoteId', 'remote_id'], ['uidvalidity', 'uidvalidity'], ['modseq', 'modseq'], ['cursor', 'cursor'], ['complete', 'complete'], ['syncedAt', 'synced_at']] as const).filter(([k]) => s[k] !== undefined);
    // All in one go: every write waits for the disk, and with hundreds of folders that adds up.
    if (now.length) this.db.run(`UPDATE folders SET ${now.map(([, col]) => `${col}=?`).join()} WHERE id=?`, ...now.map(([k]) => typeof s[k] === 'boolean' ? Number(s[k]) : s[k] as Param), id);
  }
  /** Folders somebody looked at, the latest first. That one may well still be on screen. */
  viewed: { id: number; at: number }[] = [];
  view(id: number) { this.viewed = [{ id, at: Date.now() }, ...this.viewed.filter(v => v.id !== id)].slice(0, 20); }
  /** Make local folders match the server's list. Built-in folders created offline are matched up by role. */
  syncFolders(accountId: string, remote: RemoteFolder[]) {
    let changed = false;
    this.db.tx(() => {
      const mine = this.folders(accountId), byRemote = new Map(mine.filter(f => f.remoteId).map(f => [f.remoteId!, f])), ids = new Map<string, number>();
      // Changes to folders that the server hasn't heard of yet win over what it says.
      const waiting = this.db.all<Row>("SELECT kind, payload FROM ops WHERE account_id=? AND kind IN ('folder-create','folder-rename','folder-move')", accountId).map(o => ({ kind: o.kind as OpKind, id: JSON.parse(o.payload).folderId as number }));
      const creating = waiting.map(w => w.id), moved = new Set(waiting.filter(w => w.kind === 'folder-move').map(w => w.id)), held = new Set(creating.flatMap(id => this.tree(id)));
      for (const r of remote) {
        const position = r.role ? ORDER[r.role]! : 100 + (r.position ?? 0);
        const f = byRemote.get(r.remoteId) ?? (r.role ? mine.find(x => x.role === r.role && !x.remoteId) : undefined);
        if (f) {
          ids.set(r.remoteId, f.id);
          if (f.remoteId !== r.remoteId || (f.name !== r.name && !creating.includes(f.id)) || f.role !== r.role || f.position !== position) { this.db.run('UPDATE folders SET remote_id=?, name=?, role=?, position=? WHERE id=?', r.remoteId, creating.includes(f.id) ? f.name : r.name, r.role, position, f.id); changed = true; }
        } else { ids.set(r.remoteId, Number(this.db.run('INSERT INTO folders(account_id,name,role,remote_id,position) VALUES(?,?,?,?,?)', accountId, r.name, r.role, r.remoteId, position).lastInsertRowid)); changed = true; }
      }
      const put = (r: RemoteFolder) => {
        const parent = r.parentRemoteId ? ids.get(r.parentRemoteId) ?? null : null, id = ids.get(r.remoteId)!;
        if (parent !== id && this.db.run('UPDATE folders SET parent_id=? WHERE id=? AND parent_id IS NOT ?', parent, id, parent).changes) changed = true;
      };
      for (const r of remote) if (!moved.has(ids.get(r.remoteId)!)) put(r);
      // Moved into a folder that was meanwhile moved into this one by somebody else.
      for (const r of remote) { const id = ids.get(r.remoteId)!; if (moved.has(id) && this.tree(id).includes(this.folder(id).parentId!)) put(r); }
      const keep = new Set(remote.map(r => r.remoteId)), gone = mine.filter(f => f.remoteId && !keep.has(f.remoteId) && !held.has(f.id));
      // Anything the server never received stays: it moves to the Inbox rather than vanishing with the folder.
      for (const f of gone) this.db.run(`UPDATE messages SET folder_id=?, remote_id=NULL, uid=NULL WHERE folder_id=? AND (remote_id IS NULL OR id IN (SELECT message_id FROM drafts UNION SELECT message_id FROM outbox))`, this.role(accountId, 'inbox').id, f.id);
      for (const f of gone) for (const c of this.db.all<{ id: number }>('SELECT id FROM folders WHERE parent_id=?', f.id)) if (!gone.some(g => g.id === c.id)) this.db.run('UPDATE folders SET parent_id=NULL WHERE id=?', c.id);
      for (const f of gone) { this.db.run('DELETE FROM folders WHERE id=?', f.id); changed = true; }
    });
    if (changed) { this.saveProfile(); this.onChange({ folders: true }); }
  }
  /** A folder and everything below it, from the top down. */
  private tree(id: number): number[] { const all = new Set([id]); for (const x of all) for (const c of this.db.all<{ id: number }>('SELECT id FROM folders WHERE parent_id=?', x)) all.add(c.id); return [...all]; }
  private inside(folderId: number): number[] { return this.db.all<{ id: number }>('SELECT id FROM messages WHERE folder_id=?', folderId).map(m => m.id); }
  /** Whether a folder is Deleted Items, or somewhere below it. */
  inTrash(id: number): boolean {
    return !!this.db.get("WITH RECURSIVE up(id, parent_id, role, n) AS (SELECT id, parent_id, role, 0 FROM folders WHERE id=? UNION ALL SELECT f.id, f.parent_id, f.role, n+1 FROM folders f JOIN up ON f.id=up.parent_id WHERE n<50) SELECT 1 FROM up WHERE role='trash'", id);
  }
  private taken(accountId: string, parentId: number | null, name: string, but = 0) { return this.db.all<{ name: string }>('SELECT name FROM folders WHERE account_id=? AND parent_id IS ? AND id<>?', accountId, parentId, but).some(f => f.name.toLowerCase() === name.toLowerCase()); }
  /** The name itself, or with a number behind it if there is one like it already. */
  private freeName(accountId: string, parentId: number | null, name: string) { let free = name; for (let n = 2; this.taken(accountId, parentId, free); n++) free = `${name.slice(0, 190)} (${n})`; return free; }
  private folderName(accountId: string, parentId: number | null, name: string, but = 0): string {
    name = name.trim();
    if (!name) throw new Error('Give the folder a name.');
    if (name.length > 200 || /[\u0000-\u001f]/.test(name)) throw new Error('That name can\'t be used for a folder.');
    if (this.taken(accountId, parentId, name, but)) throw new Error(`There is already a folder called ${name} ${parentId === null ? 'here' : `in ${this.folder(parentId).name}`}.`);
    return name;
  }
  createFolder(accountId: string, parentId: number | null, name: string): FolderRec {
    if (parentId !== null && this.folder(parentId).accountId !== accountId) throw new Error('That folder belongs to another account.');
    name = this.folderName(accountId, parentId, name);
    const local = this.account(accountId).kind === 'local';
    const id = this.db.tx(() => {
      const id = Number(this.db.run('INSERT INTO folders(account_id,parent_id,name,position,complete) VALUES(?,?,?,100,1)', accountId, parentId, name).lastInsertRowid);
      if (!local) this.queue(accountId, 'folder-create', null, null, { folderId: id });
      return id;
    });
    this.saveProfile();
    this.onChange({ folders: true });
    return this.folder(id);
  }
  renameFolder(id: number, name: string) {
    const f = this.folder(id);
    if (f.role) throw new Error('This folder is built in and can\'t be renamed.');
    name = this.folderName(f.accountId, f.parentId, name, id);
    if (name === f.name) return;
    this.db.tx(() => { this.db.run('UPDATE folders SET name=? WHERE id=?', name, id); this.queueRemote(f.accountId, 'folder-rename', null, f.remoteId, { folderId: id, name }); this.relabelTree(id); });
    this.saveProfile();
    this.onChange({ folders: true });
  }
  /** Into another folder of the same account, or to the top level, with everything in it. */
  moveFolder(id: number, parentId: number | null): number | null {
    const f = this.folder(id), to = parentId === null ? null : this.folder(parentId);
    if (f.role) throw new Error('This folder is built in and can\'t be moved.');
    if (to && to.accountId !== f.accountId) throw new Error('A folder can only be moved within its own account. Make a folder in the other account and move the mail there instead.');
    if (to && this.tree(id).includes(to.id)) throw new Error(`${f.name} can't be moved into ${to.id === id ? 'itself' : 'one of its own subfolders'}.`);
    if (to?.role === 'outbox') throw new Error('The Outbox can\'t hold other folders.');
    if (f.parentId === parentId) return null;
    if (to && this.inTrash(to.id) && this.flatTrash(f.accountId)) throw new Error('This account can\'t keep folders in Deleted Items. Delete the folder instead, and its mail goes there.');
    return this.putFolder(f, parentId, to && this.inTrash(to.id) ? this.freeName(f.accountId, parentId, f.name) : this.folderName(f.accountId, parentId, f.name));
  }
  private putFolder(f: FolderRec, parentId: number | null, name: string): number {
    const bin = parentId !== null && this.inTrash(parentId), stars = bin ? this.tree(f.id).filter(x => this.folder(x).favorite) : [];
    this.placeFolder(f.id, parentId, name, stars, false);
    return this.pushUndo(`${bin ? 'Delete' : 'Move'} the folder ${f.name}`, 'folder', [], () => {
      const back = this.scattered.get(f.id), parent = f.parentId !== null && this.db.get('SELECT 1 FROM folders WHERE id=?', f.parentId) ? f.parentId : null;
      if (back) back(parent, f.name); else { this.folder(f.id); this.placeFolder(f.id, parent, this.freeName(f.accountId, parent, f.name), stars, true); }
    }, f.id);
  }
  private placeFolder(id: number, parentId: number | null, name: string, stars: number[], star: boolean) {
    const f = this.folder(id);
    this.db.tx(() => {
      this.db.run('UPDATE folders SET parent_id=?, name=? WHERE id=?', parentId, name, id);
      for (const s of stars) this.db.run('UPDATE folders SET favorite=? WHERE id=?', Number(star), s);
      this.queueRemote(f.accountId, 'folder-move', null, f.remoteId, { folderId: id, parentId, name });
      this.relabelTree(id);
    });
    this.saveProfile();
    this.onChange({ folders: true });
  }
  /** To Deleted Items with everything in it; for good if it's already there. */
  async deleteFolder(id: number): Promise<number | null> {
    const f = this.folder(id);
    if (f.role) throw new Error('This folder is built in and can\'t be deleted.');
    if (this.inTrash(id)) { await this.destroyFolder(id); return null; }
    if (!this.flatTrash(f.accountId)) { const trash = this.role(f.accountId, 'trash').id; return this.putFolder(f, trash, this.freeName(f.accountId, trash, f.name)); }
    await this.scatter(id);
    return this.pushUndo(`Delete the folder ${f.name}`, 'folder', [], () => this.scattered.get(id)?.(f.parentId !== null && this.db.get('SELECT 1 FROM folders WHERE id=?', f.parentId) ? f.parentId : null, f.name), id);
  }
  /** Whether this account's server keeps no folders inside Deleted Items. */
  flatTrash(accountId: string) { return this.kv(`flat-trash:${accountId}`) !== null; }
  setFlatTrash(accountId: string, flat: boolean) { if (flat !== this.flatTrash(accountId)) this.setKv(`flat-trash:${accountId}`, flat ? '1' : null); }
  /** Folders that went without their mail, which is in Deleted Items, and how to put each back together. */
  private scattered = new Map<number, (parentId: number | null, name: string) => void>();
  /** Where Deleted Items can't hold folders: only the mail goes there, and the folder is gone. */
  async scatter(id: number) {
    const f = this.folder(id), trash = this.role(f.accountId, 'trash').id, was: { f: FolderRec; mail: number[] }[] = this.tree(id).map(x => ({ f: this.folder(x), mail: [] }));
    const go = (fid: number, ids: number[]) => { let x = was.find(w => w.f.id === fid); if (!x) was.push(x = { f: this.folder(fid), mail: [] }); this.moveNow(ids, trash); x.mail.push(...ids); };
    // Whatever someone takes out of it meanwhile stays where they put it.
    for (const fid of this.tree(id)) for (const ids of chunk(this.inside(fid))) { if (!this.tree(id).includes(fid)) break; go(fid, this.messages(ids).filter(m => m.folderId === fid).map(m => m.id)); await tick(); }
    this.dropFolders(id, go);
    this.scattered.set(id, (parentId, name) => {
      this.scattered.delete(id);
      this.db.tx(() => {
        for (const w of was) if (!this.db.get('SELECT 1 FROM folders WHERE id=?', w.f.id)) {
          // The same numbers as before, which rules refer to. What was noted about the numbers of mail in it is about a folder that is no more.
          this.db.run('DELETE FROM departed WHERE account_id=? AND remote_id>=? AND remote_id<?', f.accountId, `${w.f.id}:`, `${w.f.id};`);
          const top = w.f.id === id, parent = top ? parentId : w.f.parentId;
          this.db.run('INSERT INTO folders(id,account_id,parent_id,name,position,favorite,complete) VALUES(?,?,?,?,?,?,1)', w.f.id, f.accountId, parent, top ? this.freeName(f.accountId, parent, name) : w.f.name, w.f.position, Number(w.f.favorite));
          this.queueRemote(f.accountId, 'folder-create', null, null, { folderId: w.f.id });
        }
      });
      for (const w of was) for (const ids of chunk(w.mail)) this.moveNow(this.messages(ids).filter(m => m.folderId === trash).map(m => m.id), w.f.id);
      this.saveProfile();
      this.onChange({ folders: true });
    });
  }
  /** For good. What arrives in it meanwhile was never part of the question, so that goes to Deleted Items. */
  private async destroyFolder(id: number) {
    const trash = this.role(this.folder(id).accountId, 'trash').id;
    // Any of it can be taken out again meanwhile, and is safe then.
    for (const fid of this.tree(id)) for (const ids of chunk(this.inside(fid), 200)) { if (!this.inTrash(id) || !this.tree(id).includes(fid)) break; this.destroy(this.messages(ids).filter(m => m.folderId === fid)); await tick(); }
    if (this.inTrash(id)) this.dropFolders(id, (_, ids) => this.moveNow(ids, trash));
  }
  private dropFolders(id: number, rest: (folderId: number, mail: number[]) => void) {
    this.db.tx(() => {
      // Also what arrived in it since, or in a folder made inside it.
      const all = this.tree(id).filter(x => this.db.get('SELECT 1 FROM folders WHERE id=?', x));
      for (const fid of all) rest(fid, this.inside(fid));
      for (const fid of all.reverse()) { const x = this.folder(fid); this.db.run('DELETE FROM folders WHERE id=?', fid); this.queueRemote(x.accountId, 'folder-delete', null, x.remoteId, { remoteId: x.remoteId, name: x.name }); }
    });
    this.saveProfile();
    this.onChange({ folders: true });
  }
  setFavorite(id: number, on: boolean) { this.db.run('UPDATE folders SET favorite=? WHERE id=?', Number(on), id); this.saveProfile(); this.onChange({ folders: true }); }

  // ---- reading lists -----------------------------------------------------------------------------
  /** The folders someone may mean by a name they typed, those inside included: by name or path, by what the folder is for, or by how the name starts. */
  private called(name: string, account: string | null): number[] {
    const s = simple(name), all = this.db.all<{ id: number; name: string; role: string | null; parent: number | null }>(`SELECT id, name, role, parent_id parent FROM folders WHERE account_id IN (SELECT id FROM accounts WHERE removed=0)${account ? ' AND account_id=?' : ''}`, ...(account ? [account] : []));
    const by = new Map(all.map(f => [f.id, f])), path = (f: { name: string; parent: number | null }, n = 0): string => (f.parent !== null && by.has(f.parent) && n < 50 ? path(by.get(f.parent)!, n + 1) + '/' : '') + f.name;
    const role = CALLED.find(([, re]) => re.test(s))?.[0];
    let hits = all.filter(f => simple(f.name) === s);
    if (!hits.length && s.includes('/')) hits = all.filter(f => `/${simple(path(f))}`.endsWith(`/${s}`));
    if (!hits.length && role) hits = all.filter(f => f.role === role);
    if (!hits.length && s.length > 1) hits = all.filter(f => simple(f.name).startsWith(s));
    return [...new Set(hits.flatMap(f => this.tree(f.id)))];
  }
  /** Junk Email and Deleted Items with everything in them, which a search of a whole mailbox leaves out unless asked. */
  private binned(): number[] {
    return this.db.all<{ id: number }>("WITH RECURSIVE t(id) AS (SELECT id FROM folders WHERE role IN ('junk','trash') UNION SELECT f.id FROM folders f JOIN t ON f.parent_id=t.id) SELECT id FROM t").map(f => f.id);
  }
  private where(q: T.MessageQuery): { sql: string; params: Param[]; /** Without leaving out Junk Email and Deleted Items, and the ids of those folders. */ all: string; aside: number[]; found?: ParsedSearch } {
    const parts: string[] = [], params: Param[] = [], search = q.search?.trim();
    const account = q.folder === 'inboxes' || q.scope === 'all' ? null : this.folder(q.folder).accountId;
    const found = search ? parseSearch(search, { folders: name => this.called(name, account), categories: this.categories().map(c => c.name) }) : undefined;
    const wide = !!found && (found.place || (!!q.scope && q.scope !== 'folder'));
    if (wide) {
      if (account) { parts.push('m.account_id=?'); params.push(account); }
      else parts.push('m.account_id IN (SELECT id FROM accounts WHERE removed=0)');
    } else if (q.folder === 'inboxes') { const ids = this.inboxes(); parts.push(`m.folder_id IN (${marks(ids.length)})`); params.push(...ids); }
    else { parts.push('m.folder_id=?'); params.push(q.folder); }
    if (q.filter === 'unread') parts.push('m.is_read=0');
    if (q.filter === 'flagged') parts.push('m.flag=1');
    if (q.filter === 'attachments') parts.push('m.has_attachments=1');
    if (q.filter === 'important') parts.push('m.importance=2');
    if (found) { parts.push(found.sql); params.push(...found.params); }
    const aside = wide && !found!.place && !q.everywhere ? this.binned() : [], all = parts.join(' AND ');
    return { sql: aside.length ? `${all} AND m.folder_id NOT IN (${aside.join()})` : all, params, all, aside, found };
  }
  private order(q: T.MessageQuery) { const d = q.desc ? 'DESC' : 'ASC'; return q.sort === 'date' ? `m.received ${d}, m.id ${d}` : `${BY[q.sort]}${NOCASE} ${d}, m.received DESC, m.id DESC`; }
  /** A message that only stays in a list of unread ones because it is being read. */
  private kept(q: T.MessageQuery): { id: number; received: number } | null {
    if (q.keep === undefined || q.filter !== 'unread' || q.search?.trim()) return null;
    const w = this.where({ ...q, filter: 'all' }); return this.db.get<{ id: number; received: number }>(`SELECT m.id, m.received FROM messages m WHERE m.id=? AND m.is_read=1 AND ${w.sql}`, q.keep, ...w.params) ?? null;
  }
  /** The ids of a list, and what they are in order of. That message comes in between the others: both parts are in order already, so however many are unread, nothing has to be sorted for it. */
  private listed(q: T.MessageQuery): { sql: string; params: Param[]; order: string } {
    const w = this.where(q), k = this.kept(q), dated = q.sort === 'date', d = q.desc ? 'DESC' : 'ASC';
    const part = (where: string) => `SELECT m.id id, m.received received${dated ? '' : `, ${BY[q.sort as keyof typeof BY]} k`} FROM messages m WHERE ${where}`;
    return { sql: part(w.sql) + (k ? ` UNION ALL ${part('m.id=?')}` : ''), params: k ? [...w.params, k.id] : w.params, order: dated ? `received ${d}, id ${d}` : `k${NOCASE} ${d}, received DESC, id DESC` };
  }
  /** Until they have all been worked out it stays a list of messages. */
  private asConversations(q: T.MessageQuery) { return grouped(q) && this.grouping.ready; }
  layout(q: T.MessageQuery): T.ListLayout {
    if (this.asConversations(q)) return this.conversations.layout(q, dateGroups());
    const w = this.where(q), b = dateGroups(), dated = q.sort === 'date';
    if (dated && q.filter === 'all' && !w.found && q.folder !== 'inboxes') {
      // The whole folder's total is already kept, so only the recent groups need counting, however big the folder is.
      const { total } = this.folder(q.folder), n = (from: number, to: number) => this.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE folder_id=? AND received>=? AND received<?', q.folder as number, from, to)!.n;
      const recent = b.slice(0, -1).map((x, i) => ({ key: x.key, label: x.label, count: n(x.from, i ? b[i - 1]!.from : Number.MAX_SAFE_INTEGER) }));
      const groups = [...recent, { key: 'older', label: 'Older', count: total - recent.reduce((k, g) => k + g.count, 0) }].filter(g => g.count > 0);
      return { total, groups: q.desc ? groups : groups.reverse() };
    }
    // What was left out is counted along the way, as group -1.
    const when = [...(w.aside.length ? [`WHEN m.folder_id IN (${w.aside.join()}) THEN -1`] : []), ...(dated ? b.slice(0, -1).map((x, i) => `WHEN m.received>=${x.from} THEN ${i}`) : [])].join(' ');
    const k = this.kept(q), counts = new Map(this.db.all<{ g: number; n: number }>(`SELECT ${when ? `CASE ${when} ELSE ${b.length - 1} END` : b.length - 1} g, COUNT(*) n FROM messages m WHERE ${w.all} GROUP BY g`, ...w.params).map(r => [r.g, r.n]));
    if (k) { const at = dated ? b.findIndex((x, i) => i === b.length - 1 || k.received >= x.from) : b.length - 1; counts.set(at, (counts.get(at) ?? 0) + 1); }
    const groups = b.map((x, i) => ({ key: dated ? x.key : 'all', label: dated ? x.label : '', count: counts.get(i) ?? 0 })).filter(g => g.count);
    return { total: groups.reduce((n, g) => n + g.count, 0), groups: q.desc || !dated ? groups : groups.reverse(), ...(w.found && { found: { words: w.found.words, notes: w.found.notes, aside: counts.get(-1) ?? 0 } }) };
  }
  page(q: T.MessageQuery, offset: number, limit: number): T.MessageRow[] {
    if (this.asConversations(q)) return this.conversations.page(q, offset, limit, ids => this.rows(ids));
    const o = this.listed(q);
    // Walk the narrow index to find the page, then fetch only those rows.
    return this.db.all(`SELECT ${ROW} FROM messages m WHERE m.id IN (SELECT id FROM (${o.sql} ORDER BY ${o.order} LIMIT ? OFFSET ?)) ORDER BY ${this.order(q)}`, ...o.params, Math.min(limit, 1000), offset).map(toRow);
  }
  rows(ids: number[]): T.MessageRow[] { return this.db.all(`SELECT ${ROW} FROM messages m WHERE m.id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids)).map(toRow).sort((a, b) => b.received - a.received || b.id - a.id); }
  ids(q: T.MessageQuery, offset: number, limit: number): number[] {
    if (this.asConversations(q)) return this.conversations.ids(q, offset, limit);
    const o = this.listed(q);
    return this.db.all<{ id: number }>(`SELECT id FROM (${o.sql} ORDER BY ${o.order} LIMIT ? OFFSET ?)`, ...o.params, limit, offset).map(r => r.id);
  }
  /** Whatever is looked for in that folder, and whichever filter is on. What is shown below an open conversation is in the list too. A search of several folders isn't about one, so there they all are. */
  still(q: T.MessageQuery, ids: number[]): number[] {
    const search = q.search?.trim(), wide = !!search && (!!q.scope && q.scope !== 'folder' || !!parseSearch(search, { folders: name => this.called(name, q.folder === 'inboxes' ? null : this.folder(q.folder).accountId), categories: [] }).place); if (wide) return ids;
    const there = new Set(this.db.all<{ id: number }>('SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND folder_id IN (SELECT value FROM json_each(?))', JSON.stringify(ids), JSON.stringify(q.folder === 'inboxes' ? this.inboxes() : [q.folder])).map(r => r.id));
    if (this.asConversations(q)) for (const i of this.conversations.below(q)) there.add(i);
    return ids.filter(i => there.has(i));
  }
  locate(q: T.MessageQuery, id: number, head: boolean | 'around' = false): number {
    if (this.asConversations(q)) return this.conversations.locate(q, id, head);
    const w = this.where(q), k = this.kept(q), m = k?.id === id ? k : this.db.get<{ received: number }>(`SELECT m.received FROM messages m WHERE m.id=? AND ${w.sql}`, id, ...w.params);
    if (!m) return -1;
    if (q.sort !== 'date') { const o = this.listed(q); return this.db.get<{ n: number }>(`SELECT n FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY ${o.order})-1 n FROM (${o.sql})) WHERE id=?`, ...o.params, id)?.n ?? -1; }
    const c = q.desc ? '>' : '<', before = !!k && k.id !== id && (k.received - m.received || k.id - id) > 0 === q.desc;
    return Number(before) + this.db.get<{ n: number }>(`SELECT COUNT(*) n FROM messages m WHERE ${w.sql} AND (m.received${c}? OR (m.received=? AND m.id${c}?))`, ...w.params, m.received, m.received, id)!.n;
  }
  message(id: number): MessageRec | null { const r = this.db.get(`SELECT ${REC} FROM messages m WHERE m.id=?`, id); return r ? toRec(r) : null; }
  messages(ids: number[]): MessageRec[] { return chunk(ids).flatMap(c => this.db.all(`SELECT ${REC} FROM messages m WHERE m.id IN (${marks(c.length)})`, ...c).map(toRec)); }
  /** The person's own inboxes, which All Inboxes shows together. */
  inboxes(): number[] { return this.db.all<{ id: number }>(`SELECT f.id FROM folders f JOIN accounts a ON a.id=f.account_id WHERE f.role='inbox' AND a.removed=0 AND ${OWN}`).map(f => f.id); }
  /** The folders these are in, each once. */
  foldersOf(ids: number[]): number[] { return [...new Set(chunk(ids).flatMap(c => this.db.all<{ f: number }>(`SELECT DISTINCT folder_id f FROM messages WHERE id IN (${marks(c.length)})`, ...c).map(r => r.f)))]; }
  recipients(id: number): Recipients { return { to: [], cc: [], bcc: [], replyTo: [], ...JSON.parse(this.db.get<{ recipients: string }>('SELECT recipients FROM messages WHERE id=?', id)?.recipients ?? '{}') }; }

  // ---- what the server told us ------------------------------------------------------------------
  /** Ids of messages with changes still waiting to go to the server. Those win over what the server says. */
  private busy(ids: number[]): Set<number> {
    return new Set(chunk(ids).flatMap(c => this.db.all<{ id: number }>(`SELECT DISTINCT message_id id FROM ops WHERE message_id IN (${marks(c.length)})`, ...c).map(r => r.id)));
  }
  /**
   * Add or update messages in a folder. Returns the ids that are new to this computer.
   * Safe to repeat after a crash: the same input always gives the same result.
   */
  upsert(folderId: number, items: RemoteMessage[]): number[] {
    const f = this.folder(folderId), added: number[] = [], elsewhere: number[] = [];
    this.db.tx(() => {
      for (const m of items) {
        // Moved or deleted here moments ago and the server hasn't caught up: don't bring it back.
        if (this.db.get("SELECT 1 FROM ops WHERE account_id=? AND remote_key=? AND kind IN ('move','delete','draft-delete')", f.accountId, m.remoteId)) continue;
        let id = this.db.get<{ id: number }>('SELECT id FROM messages WHERE account_id=? AND remote_id=?', f.accountId, m.remoteId)?.id;
        // Something this computer filed here before the server gave it an id. Senders choose the Message-ID, and copies through a mailing list share it, so that alone proves nothing.
        id ??= m.messageId ? this.db.get<{ id: number }>('SELECT id FROM messages WHERE folder_id=? AND remote_id IS NULL AND message_id=? AND lower(from_addr)=lower(?) AND subject=? AND (received/1000=? OR (is_draft=1 AND ?)) AND id NOT IN (SELECT message_id FROM outbox)', folderId, m.messageId, m.from.address, m.subject, Math.floor(m.received / 1000), Number(m.isDraft ?? 0))?.id : undefined;
        const rec = people(m);
        // Sent from another device while it is open here: what is being written here stays a draft of its own.
        if (id !== undefined && !m.isDraft && f.role !== 'drafts' && this.db.get('SELECT 1 FROM drafts WHERE message_id=?', id)) { this.lost(f.accountId, id, m.remoteId); id = undefined; }
        if (id !== undefined) {
          if (this.db.get('SELECT 1 FROM messages WHERE id=? AND folder_id<>?', id, folderId)) elsewhere.push(id);
          if (this.db.get('SELECT 1 FROM ops WHERE message_id=?', id)) { this.db.run('UPDATE messages SET remote_id=COALESCE(remote_id,?), uid=COALESCE(uid,?) WHERE id=?', m.remoteId, m.uid ?? null, id); this.threads.place(id, m); continue; }
          // A draft edited or sent elsewhere has new content behind the same id. One that is open here keeps its own until it is closed.
          this.db.run('UPDATE messages SET body_state=0, index_state=0 WHERE id=? AND (? OR is_draft=1) AND NOT EXISTS(SELECT 1 FROM drafts WHERE message_id=?)', id, Number(m.isDraft ?? 0), id);
          this.db.run("UPDATE drafts SET data=json_set(data,'$.base.newer',json('true')) WHERE message_id=? AND json_extract(data,'$.base.as') IS NOT NULL", id);
          this.db.run(`UPDATE messages SET folder_id=?, remote_id=?, uid=?, was_there=0, message_id=COALESCE(?,message_id), subject=?, from_name=?, from_addr=?, to_text=?, recipients=?, received=?, size=?,
            preview=CASE WHEN ?='' THEN preview ELSE ? END, is_read=?, flag=?, is_answered=MAX(is_answered,?), is_forwarded=MAX(is_forwarded,?), is_draft=?, importance=?, has_attachments=?, categories=COALESCE(?,categories), flag_start=?, flag_due=?, remind_at=? WHERE id=?`,
            folderId, m.remoteId, m.uid ?? null, m.messageId ?? null, m.subject, unturned(m.from.name), m.from.address, names(m.to), JSON.stringify(rec), m.received, m.size, m.preview ?? '', m.preview ?? '',
            Number(m.isRead), m.flag, Number(m.isAnswered ?? 0), Number(m.isForwarded ?? 0), Number(m.isDraft ?? 0), m.importance ?? 1, Number(m.hasAttachments), m.categories ? JSON.stringify(m.categories) : null,
            ...dates(m.flag, followUp(this.db.get<Row>('SELECT flag_start, flag_due, remind_at FROM messages WHERE id=?', id)!), m), id);
          this.threads.place(id, m);
          continue;
        }
        const gone = this.db.get<Row>('SELECT content_hash h, content_shard s FROM departed WHERE account_id=? AND remote_id=?', f.accountId, m.remoteId);
        added.push(this.insert(f.accountId, folderId, { ...m, content: gone?.h ? { hash: gone.h, shard: gone.s } : null }));
        if (gone?.h) elsewhere.push(added.at(-1)!);
        if (gone) this.db.run('DELETE FROM departed WHERE account_id=? AND remote_id=?', f.accountId, m.remoteId);
        if (f.role === 'sent') for (const a of [...rec.to, ...rec.cc]) this.remember(a, m.received);
      }
    });
    this.relabel(elsewhere);
    if (items.length) this.onChange({ messages: [folderId], folders: true });
    return added;
  }
  /** Insert a message row. For local mail (imports, drafts, sent copies) as well as synced mail. beside: a message whose conversation this carries on, before it says so itself. */
  insert(accountId: string, folderId: number, m: Omit<RemoteMessage, 'remoteId'> & { remoteId?: string | null; content?: Stored | null; beside?: number }): number {
    return this.db.tx(() => {
      const rec = people(m);
      const id = Number(this.db.run(`INSERT INTO messages(account_id,folder_id,remote_id,uid,message_id,thread_key,subject,from_name,from_addr,to_text,recipients,received,size,preview,is_read,flag,is_answered,is_forwarded,is_draft,importance,has_attachments,categories,content_hash,content_shard,body_state,flag_start,flag_due,remind_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, accountId, folderId, m.remoteId ?? null, m.uid ?? null, m.messageId ?? null, m.conversation ?? m.references?.[0] ?? m.inReplyTo ?? m.messageId ?? null, m.subject, unturned(m.from.name), m.from.address, names(m.to), JSON.stringify(rec),
        m.received, m.size, (m.preview ?? '').slice(0, 300), Number(m.isRead), m.flag, Number(m.isAnswered ?? 0), Number(m.isForwarded ?? 0), Number(m.isDraft ?? 0), m.importance ?? 1, Number(m.hasAttachments),
        JSON.stringify(m.categories ?? []), m.content?.hash ?? null, m.content?.shard ?? null, m.content ? 1 : 0, ...dates(m.flag, null, m)).lastInsertRowid);
      this.threads.add(id, accountId, m.subject, m, m.beside === undefined ? undefined : this.threads.of(m.beside));
      return id;
    });
  }
  /** What a stored message says about its conversation. Without its text that is only the first it mentions, or what it answers. */
  private links(m: Row): Links {
    const k = m.thread_key as string | null, ref = k && k !== m.message_id ? [k] : [];
    if (k && m.kind === 'graph' && !/[@<]/.test(k)) return { messageId: m.message_id, conversation: k };
    const top = m.content_hash && this.content.top({ hash: m.content_hash, shard: m.content_shard }), l = top ? linksOf(top) : {};
    return l.references?.length || l.inReplyTo ? { ...l, messageId: m.message_id } : { messageId: m.message_id, references: ref };
  }
  /**
   * Conversations are only worked out once someone wants to see them. This goes on with that for about as long as given, or with clearing up
   * after nobody does any more. Returns whether there is more to do.
   */
  gather(ms = 15): boolean {
    return this.grouping.step(this.settings().conversations, ms, id => {
      const m = this.db.get<Row>('SELECT m.id, m.account_id, m.subject, m.message_id, m.thread_key, m.content_hash, m.content_shard, a.kind FROM messages m JOIN accounts a ON a.id=m.account_id WHERE m.id=?', id)!;
      this.threads.add(id, m.account_id, m.subject, this.links(m));
    });
  }
  /** Read/flag changes made on another device. */
  updateStates(accountId: string, items: RemoteState[]) {
    const touched = new Set<number>(), dated: number[] = [];
    this.db.tx(() => {
      for (const s of items) {
        const m = this.db.get<Row>('SELECT id, folder_id, is_read, flag, is_answered, is_forwarded, importance, categories, flag_start, flag_due, remind_at FROM messages WHERE account_id=? AND remote_id=?', accountId, s.remoteId);
        if (!m || this.db.get('SELECT 1 FROM ops WHERE message_id=?', m.id)) continue;
        const next = [Number(s.isRead ?? m.is_read), s.flag ?? m.flag, Number(s.isAnswered ?? m.is_answered), Number(s.isForwarded ?? m.is_forwarded), s.importance ?? m.importance, s.categories ? JSON.stringify(s.categories) : m.categories, ...dates(s.flag ?? m.flag, followUp(m), s)];
        if ([m.is_read, m.flag, m.is_answered, m.is_forwarded, m.importance, m.categories, m.flag_start, m.flag_due, m.remind_at].every((v, i) => v === next[i])) continue;
        this.db.run('UPDATE messages SET is_read=?, flag=?, is_answered=?, is_forwarded=?, importance=?, categories=?, flag_start=?, flag_due=?, remind_at=? WHERE id=?', ...next as Param[], m.id);
        touched.add(m.folder_id); if (m.flag_start || m.flag_due || m.remind_at) dated.push(m.id);
      }
    });
    this.relabel(dated);
    if (touched.size) this.onChange({ messages: [...touched], folders: true });
  }
  /** Gone from this folder on the server. If it moved, its content is kept for when it turns up again. */
  removeRemote(folderId: number, remoteIds: string[]) {
    const f = this.folder(folderId), left: Stored[] = []; let n = 0;
    this.db.tx(() => {
      for (const rid of remoteIds) {
        const m = this.db.get<Row>('SELECT id, folder_id, is_draft, content_hash, content_shard FROM messages WHERE account_id=? AND remote_id=?', f.accountId, rid);
        if (!m || m.folder_id !== folderId || this.db.get('SELECT 1 FROM ops WHERE message_id=?', m.id)) continue;
        n++;
        // Being written or sent here at this moment: only the server's copy is gone, and what is here is saved to it again.
        if (this.db.get('SELECT 1 FROM drafts WHERE message_id=? UNION ALL SELECT 1 FROM outbox WHERE message_id=?', m.id, m.id)) { this.lost(f.accountId, m.id, rid); continue; }
        // What turns up again of a draft is likely to say something else by then.
        this.db.run('INSERT OR REPLACE INTO departed VALUES(?,?,?,?,?)', f.accountId, rid, m.is_draft ? null : m.content_hash, m.is_draft ? null : m.content_shard, Date.now());
        this.db.run('DELETE FROM messages WHERE id=?', m.id);
        if (m.content_hash) left.push({ hash: m.content_hash, shard: m.content_shard });
      }
    });
    this.label(left.filter(r => !this.db.get('SELECT 1 FROM messages WHERE content_hash=? AND content_shard=?', r.hash, r.shard)).map(ref => ({ ref, origin: { gone: true } })));
    this.relabelRest(left);
    if (n) this.onChange({ messages: [folderId], folders: true });
  }
  /** The server's copy of a draft that is open here, or of mail being sent, isn't there any more. */
  private lost(accountId: string, id: number, remoteId: string) {
    this.db.run('UPDATE messages SET remote_id=NULL, uid=NULL WHERE id=?', id);
    this.db.run('INSERT OR REPLACE INTO departed VALUES(?,?,NULL,NULL,?)', accountId, remoteId, Date.now());
  }
  /** All server ids known in a folder. IMAP callers use the uid. */
  remoteIds(folderId: number): { remoteId: string; uid: number | null; isRead: boolean; flag: number }[] {
    return this.db.all<Row>('SELECT remote_id, uid, is_read, flag FROM messages WHERE folder_id=? AND remote_id IS NOT NULL', folderId).map(r => ({ remoteId: r.remote_id, uid: r.uid, isRead: !!r.is_read, flag: r.flag }));
  }
  maxUid(folderId: number): number { return this.db.get<{ n: number | null }>('SELECT MAX(uid) n FROM messages WHERE folder_id=? AND uid IS NOT NULL', folderId)!.n ?? 0; }
  /** The server renumbered this folder. Forget the numbers but keep the mail; it is matched up again by Message-ID. */
  forgetRemoteIds(folderId: number) { this.db.run('UPDATE messages SET remote_id=NULL, uid=NULL, was_there=1 WHERE folder_id=? AND remote_id IS NOT NULL', folderId); }
  /** After re-matching, drop leftovers the server no longer has. Never touches what it never had, such as a copy it refused, nor drafts, unsent mail or queued changes. */
  dropUnmatched(folderId: number) {
    this.db.run('DELETE FROM messages WHERE folder_id=? AND remote_id IS NULL AND was_there=1 AND id NOT IN (SELECT message_id FROM ops WHERE message_id IS NOT NULL) AND id NOT IN (SELECT message_id FROM outbox) AND id NOT IN (SELECT message_id FROM drafts)', folderId);
    this.onChange({ messages: [folderId], folders: true });
  }
  setRemoteId(messageId: number, remoteId: string | null, uid: number | null = null) {
    this.db.run('UPDATE messages SET remote_id=?, uid=?, was_there=0 WHERE id=?', remoteId, uid, messageId);
    if (remoteId && this.kv(`refused:${messageId}`)) this.setKv(`refused:${messageId}`, null);
    // Its label still says the server has never had it.
    if (remoteId && this.db.get("SELECT 1 FROM ops WHERE message_id=? AND kind='append'", messageId)) { this.arrivedThere.add(messageId); this.relabelling ??= setTimeout(() => this.relabelArrived(), 200); }
  }
  private arrivedThere = new Set<number>();
  private relabelling: NodeJS.Timeout | undefined;
  private relabelArrived() { clearTimeout(this.relabelling); this.relabelling = undefined; const ids = [...this.arrivedThere]; this.arrivedThere.clear(); this.relabel(ids); }

  // ---- content ----------------------------------------------------------------------------------
  /** Next messages to download, newest first. */
  wanted(accountId: string, limit = 25, exceptFolders: number[] = [], only?: number[]): MessageRec[] {
    return this.db.all(`SELECT ${REC} FROM messages m WHERE m.account_id=? AND m.body_state=0 AND m.remote_id IS NOT NULL AND (m.body_retry<? OR m.body_retry>?) AND m.folder_id NOT IN (${marks(exceptFolders.length)})${only ? ` AND m.id IN (${marks(only.length)})` : ''} ORDER BY m.received DESC LIMIT ?`, accountId, Date.now(), Date.now() + 25 * 3_600_000, ...exceptFolders, ...only ?? [], limit).map(toRec);
  }
  /** Folder names from the top down. */
  folderPath(id: number): string[] {
    return this.db.all<{ name: string }>('WITH RECURSIVE up(id, parent_id, name, n) AS (SELECT id, parent_id, name, 0 FROM folders WHERE id=? UNION ALL SELECT f.id, f.parent_id, f.name, n+1 FROM folders f JOIN up ON f.id=up.parent_id WHERE n<50) SELECT name FROM up ORDER BY n DESC', id).map(f => f.name);
  }
  private folderAt(accountId: string, names: string[]): number {
    let parent: number | null = null;
    for (const name of names) parent = this.db.get<{ id: number }>('SELECT id FROM folders WHERE account_id=? AND parent_id IS ? AND name=?', accountId, parent, name)?.id
      ?? Number(this.db.run('INSERT INTO folders(account_id,parent_id,name,position,complete) VALUES(?,?,?,100,1)', accountId, parent, name).lastInsertRowid);
    return parent!;
  }
  private origin(m: Row): Origin { const f = this.db.get<Row>('SELECT name, role, remote_id FROM folders WHERE id=?', m.folder_id)!; return { account: m.account_id, folderId: m.folder_id, folder: f.remote_id ?? f.name, path: f.remote_id ? undefined : this.folderPath(m.folder_id), role: f.role, remoteId: m.remote_id, uid: m.uid, received: m.received, isRead: !!m.is_read, flag: m.flag, start: m.flag_start ?? undefined, due: m.flag_due ?? undefined, remind: m.remind_at ?? undefined, row: m.id, mine: m.remote_id === null && !m.was_there || undefined }; }
  /** Content first, then the reference to it. A crash between the two leaves an unused copy, never a broken message. */
  saveBodies(items: { id: number; raw: Uint8Array }[]) {
    const rows = items.map(i => ({ ...i, m: this.db.get<Row>('SELECT * FROM messages WHERE id=?', i.id) })).filter(i => i.m) as { id: number; raw: Uint8Array; m: Row }[];
    if (!rows.length) return;
    // Moved by another program over IMAP, a message comes back as a new one with a flag and no more. The days are still with the old one.
    const dated = rows.filter(r => r.m.flag && !r.m.flag_start && !r.m.flag_due && !r.m.remind_at && !r.m.content_hash && this.datesFrom(r.m, sha256(r.raw)));
    const refs = this.content.put(rows.map(r => ({ raw: r.raw, origin: this.origin(r.m) })));
    this.db.tx(() => rows.forEach((r, i) => {
      this.db.run('UPDATE messages SET content_hash=?, content_shard=?, body_state=1, body_error=NULL, index_state=0, size=MAX(size,?) WHERE id=?', refs[i]!.hash, refs[i]!.shard, r.raw.length, r.id);
      if (this.grouping.on) this.threads.place(r.id, linksOf(r.raw)); // the list from the server can have left out what it answers
    }));
    this.dropContent(rows.filter((r, i) => r.m.content_hash && (r.m.content_hash !== refs[i]!.hash || r.m.content_shard !== refs[i]!.shard)).map(r => ({ hash: r.m.content_hash, shard: r.m.content_shard })));
    for (const r of rows) this.onChange({ body: r.id });
    if (dated.length) this.changed(dated.map(r => ({ folderId: r.m.folder_id })));
  }
  private datesFrom(m: Row, hash: string): boolean {
    const gone = this.db.get<Row>('SELECT content_shard s FROM departed WHERE account_id=? AND content_hash=?', m.account_id, hash), o = gone && this.content.labelOf({ hash, shard: gone.s });
    const d = this.db.get<Row>('SELECT flag_start, flag_due, remind_at FROM messages WHERE account_id=? AND content_hash=? AND id<>? AND flag=1 AND flag_due IS NOT NULL', m.account_id, hash, m.id) ?? (o && { flag_start: o.start ?? null, flag_due: o.due ?? null, remind_at: o.remind ?? null });
    if (!d || !Object.values(d).some(Boolean)) return false;
    Object.assign(m, d); if (m.flag !== 1) m.remind_at = null;
    this.db.run('UPDATE messages SET flag_start=?, flag_due=?, remind_at=? WHERE id=?', m.flag_start, m.flag_due, m.remind_at, m.id);
    return true;
  }
  /** It will be tried again after this many ms, whatever the reason was. */
  bodyFailed(id: number, error: string, retryIn: number) {
    this.db.run('UPDATE messages SET body_error=?, body_retry=? WHERE id=? AND body_state<>1', error, Date.now() + retryIn, id);
    this.onChange({ body: id });
  }
  /** Someone asked to try again, so nothing waits for its turn. */
  retryBodies(accountId: string) { this.db.run('UPDATE messages SET body_retry=0 WHERE account_id=? AND body_state=0 AND body_retry>0', accountId); }
  setDerived(id: number, d: { preview?: string; hasAttachments?: boolean }) {
    this.db.run('UPDATE messages SET preview=CASE WHEN preview=\'\' THEN ? ELSE preview END, has_attachments=? WHERE id=?', d.preview ?? '', Number(d.hasAttachments ?? 0), id);
  }
  /** Raw message source, or null if it isn't on this computer yet. Damaged content is repaired, or downloaded again. Throws if the file can't be read just now. */
  raw(id: number): Buffer | null {
    const m = this.message(id);
    if (!m?.content || m.bodyState !== 1) return null;
    try { return this.content.get(m.content); }
    catch (e) {
      const mended = e instanceof ContentDamaged ? this.repairContent(e.shard) : e instanceof ContentMissing || e instanceof ContentAway ? this.seek(m.content) : null;
      if (!mended) throw isDamage(e) ? e : new Error(trouble(e));
      // Whoever is waiting to read it hears as soon as it is somewhere else.
      void mended.then(() => { if (this.message(id)?.content?.shard !== m.content!.shard) this.onChange({ body: id }); }).catch(x => { if (isDamage(x)) throw x; console.error('looking for content', x); });
      if (e instanceof ContentAway && !m.remoteId) throw e;
      return null;
    }
  }

  // ---- mail files that are damaged, or not there ----------------------------------------------------
  private turn: Promise<unknown> = Promise.resolve();
  private shut = false;
  /** Repairs and searches for content go one after another: each moves things that another could be pointing at. */
  private inTurn<X>(fn: () => Promise<X>): Promise<X | undefined> { const p = this.turn.then(() => this.shut ? undefined : fn()); this.turn = p.catch(() => {}); return p; }
  private seeking = new Map<number, { hashes: Set<string>; done: Promise<unknown> }>();
  private notElsewhere = new Set<string>();
  /** Look for something that isn't in the file it should be in. What is asked for at about the same time is looked for together. */
  private seek(ref: Stored): Promise<unknown> {
    if (this.notElsewhere.has(ref.hash)) return Promise.resolve();
    let s = this.seeking.get(ref.shard);
    if (!s) {
      const hashes = new Set<string>();
      s = { hashes, done: this.inTurn(() => { this.seeking.delete(ref.shard); return this.locateContent([...hashes], ref.shard); }) };
      this.seeking.set(ref.shard, s);
    }
    s.hashes.add(ref.hash);
    return s.done;
  }
  /** The mail files the index refers to. */
  private shards(): number[] { return this.db.all<{ n: number }>('SELECT DISTINCT content_shard n FROM messages WHERE content_hash IS NOT NULL UNION SELECT content_shard FROM draft_files').map(r => r.n); }
  /** Mail files whose contents the index knows: those made here, and those gone through after a rebuild. */
  private known(): Set<number> { return new Set(JSON.parse(this.kv('mail-files') ?? '[]')); }
  private setKnown(all: Iterable<number>) { this.setKv('mail-files', JSON.stringify([...new Set(all)].sort((a, b) => a - b))); }
  /** Mail files the index knows nothing about: they were away when it was rebuilt, and there may be mail in them that is nowhere else. */
  strangers(): number[] { const known = this.known(); return this.content.list().filter(n => !known.has(n)); }
  /** Mail files that should be there and aren't. */
  away(): number[] { return this.shards().filter(n => !this.content.has(n) && !this.content.retired(n)); }
  private gone = new Set<number>();
  private lookedBack = false;
  /** Notice files that are missing, and those that have come back. */
  async watchFiles() {
    const now = new Set(this.away());
    for (const n of now) if (!this.gone.has(n)) { this.gone.add(n); this.vault.note('problem', new ContentAway(n).message); }
    const back = [...this.gone].filter(n => !now.has(n));
    // Also those that came back while Outlookout was closed. Drafts aside: those are fetched again when they change elsewhere.
    if (!this.lookedBack) { this.lookedBack = true; back.push(...this.db.all<{ n: number }>('SELECT DISTINCT content_shard n FROM messages WHERE body_state=0 AND is_draft=0 AND content_hash IS NOT NULL').map(r => r.n).filter(n => !back.includes(n) && this.content.has(n))); }
    for (const n of back) {
      this.gone.delete(n); this.notElsewhere.clear();
      if (!this.content.has(n)) continue;
      this.db.run('UPDATE messages SET body_state=1, body_error=NULL WHERE content_shard=? AND content_hash IS NOT NULL AND body_state=0 AND is_draft=0', n);
      this.db.run('UPDATE messages SET index_state=0 WHERE content_shard=? AND content_hash IS NOT NULL AND index_state=1', n);
      this.vault.note('ok', `Mail file ${n} is back, and the mail in it can be read again.`);
      // Mail has been moved since, and the labels in there don't know.
      for (const ids of chunk(this.db.all<{ id: number }>('SELECT id FROM messages WHERE content_shard=? AND content_hash IS NOT NULL', n).map(m => m.id), 200)) { this.relabel(ids); await tick(); }
      this.onChange({ messages: this.folders().map(f => f.id) });
    }
  }
  /**
   * The index says these are in a file, and they aren't. Point at a copy elsewhere if there is one, or fetch them again.
   * copies: what a repair of that file has just saved, and then nothing else in it could be read. Only inTurn().
   */
  private async locateContent(hashes: string[], shard: number, copies?: Map<string, number>): Promise<{ again: number; gone: number; lost: number[] }> {
    const at = new Map(copies), rest = hashes.filter(h => !at.has(h)), none = { again: 0, gone: 0, lost: [] };
    if (rest.length) for (const [h, n] of await this.content.find(rest, shard)) at.set(h, n);
    let left = rest.filter(h => !at.has(h)), away = false;
    if (left.length && !copies) {
      if (!this.content.has(shard)) away = !this.content.retired(shard);
      else {
        // It is in there after all, so it's the file's own lookup table that is wrong. A repair doesn't need that.
        const here = await this.content.holds(shard, left);
        if (here.size) { this.content.damaged(shard); left = left.filter(h => !here.has(h)); hashes = hashes.filter(h => !here.has(h)); }
      }
    }
    if (away) {
      // Nobody knows what has become of the file, so nothing is given up. What a server also has is fetched from there meanwhile.
      this.vault.note('problem', new ContentAway(shard).message); this.gone.add(shard);
      for (const some of chunk(left)) { this.db.tx(() => { for (const h of some) { this.notElsewhere.add(h); this.db.run('UPDATE messages SET body_state=0, body_retry=0 WHERE content_hash=? AND content_shard=? AND remote_id IS NOT NULL', h, shard); } }); await tick(); }
      hashes = hashes.filter(h => at.has(h));
      for (const a of this.accounts()) this.onOp(a.id);
      if (!hashes.length) return none;
    }
    const lost: { id: number; remote_id: string | null }[] = []; let files = 0;
    for (const some of chunk(hashes)) { this.db.tx(() => {
      for (const h of some) {
        const to = at.get(h);
        if (to !== undefined) { for (const t of ['messages', 'draft_files', 'departed']) this.db.run(`UPDATE ${t} SET content_shard=? WHERE content_hash=? AND content_shard=?`, to, h, shard); continue; }
        lost.push(...this.db.all<{ id: number; remote_id: string | null }>('SELECT id, remote_id FROM messages WHERE content_hash=? AND content_shard=?', h, shard));
        this.db.run("UPDATE messages SET content_hash=NULL, content_shard=NULL, body_retry=0, body_state=CASE WHEN remote_id IS NULL AND was_there=0 THEN 2 ELSE 0 END, body_error=CASE WHEN remote_id IS NULL AND was_there=0 THEN 'This message was stored only on this computer and its file was damaged.' END WHERE content_hash=? AND content_shard=?", h, shard);
        this.db.run('UPDATE departed SET content_hash=NULL, content_shard=NULL WHERE content_hash=? AND content_shard=?', h, shard);
        files += Number(this.db.run('DELETE FROM draft_files WHERE content_hash=? AND content_shard=?', h, shard).changes);
      }
    }); await tick(); }
    if (files) this.vault.note('problem', `${files === 1 ? 'A file' : `${files} files`} attached to a draft could not be read any more. Please attach ${files === 1 ? 'it' : 'them'} again before sending.`);
    for (const l of lost) this.onChange({ body: l.id });
    if (lost.length) for (const a of this.accounts()) this.onOp(a.id);
    return { again: lost.filter(l => l.remote_id).length, gone: lost.filter(l => !l.remote_id).length, lost: lost.map(l => l.id) };
  }
  private repairing = new Map<number, Promise<void>>();
  private repairAgain = new Map<number, NodeJS.Timeout>();
  /**
   * Copy what is sound, point the index at the copies, and only then set the damaged file aside. If anything else gets in
   * the way (no space, no access) nothing has been given up: the file is still in place and this is tried again.
   */
  repairContent(shard: number): Promise<void> {
    let p = this.repairing.get(shard);
    if (!p) {
      if (this.repairAgain.has(shard) || !this.content.has(shard)) return Promise.resolve();
      p = this.inTurn(async () => {
        if (!this.content.has(shard)) return;
        const known = () => this.db.all<{ h: string }>('SELECT content_hash h FROM messages WHERE content_shard=? AND content_hash IS NOT NULL UNION SELECT content_hash FROM draft_files WHERE content_shard=? UNION SELECT content_hash FROM departed WHERE content_shard=? AND content_hash IS NOT NULL', shard, shard, shard).map(r => r.h);
        const { saved, dropped, finish } = await this.content.repair(shard, known());
        let again = 0, gone = 0;
        // Until nothing refers to it any more, and then at once.
        for (let left = known(), n = 0; left.length; left = known()) {
          if (++n > 20) throw new Error('The index keeps changing.');
          const r = await this.locateContent(left, shard, saved); again += r.again; gone += r.gone;
        }
        // Nobody has gone through this file yet, so somebody still has to go through the ones its mail is in now.
        if (!this.known().has(shard)) { const to = new Set(saved.values()); this.setKnown([...this.known()].filter(n => !to.has(n))); }
        finish();
        // The copies carry the labels from before: things may have been moved or deleted while they were being made.
        this.dropContent([...dropped].filter(h => saved.has(h)).map(h => ({ hash: h, shard: saved.get(h)! })));
        for (const some of chunk([...saved.keys()], 200)) { this.relabel(this.db.all<{ id: number }>(`SELECT id FROM messages WHERE content_hash IN (${marks(some.length)})`, ...some).map(m => m.id)); await tick(); }
        this.vault.note('repair', `Mail file ${shard} was damaged. ${saved.size.toLocaleString()} items were recovered from it${again ? `, ${again.toLocaleString()} will be downloaded again` : ''}${gone ? `, and ${gone.toLocaleString()} that existed only on this computer could not be read` : ''}.`);
      }).catch(e => {
        if (isDamage(e)) throw e;
        this.repairAgain.set(shard, setTimeout(() => { this.repairAgain.delete(shard); void this.repairContent(shard); }, 60_000));
        this.vault.note('problem', `Mail file ${shard} has some damage that can't be repaired yet. Nothing has been given up. ${trouble(e)}`);
      }).finally(() => this.repairing.delete(shard));
      this.repairing.set(shard, p);
    }
    return p;
  }
  /** Remove content nothing refers to any more. */
  dropContent(refs: Stored[]) {
    const free = refs.filter(r => !this.db.get('SELECT 1 FROM messages WHERE content_hash=? AND content_shard=? UNION ALL SELECT 1 FROM draft_files WHERE content_hash=? AND content_shard=? UNION ALL SELECT 1 FROM departed WHERE content_hash=? AND content_shard=?', r.hash, r.shard, r.hash, r.shard, r.hash, r.shard));
    if (free.length) try { this.content.remove(free); } catch (e) {
      if (isDamage(e)) throw e;
      console.error('content left for later', (e as Error).message);
      // Until it is gone, a rebuild would bring this mail back.
      this.undeleted.push(...free); this.deleting ??= setTimeout(() => { this.deleting = undefined; this.dropContent(this.undeleted.splice(0)); }, 60_000);
    }
  }
  private undeleted: Stored[] = [];
  private began: number;
  /** When this index last said that it was in use, before this start. null if it never did. */
  private aliveBefore: number | null = null;
  /** Said every minute and on closing, so that an index can tell what was stored after its time: see behind(). */
  alive() { this.setKv('alive-at', String(Date.now())); }
  private referred = (r: Stored) => !!this.db.get('SELECT 1 FROM messages WHERE content_hash=? AND content_shard=? UNION ALL SELECT 1 FROM draft_files WHERE content_hash=? AND content_shard=? UNION ALL SELECT 1 FROM departed WHERE content_hash=? AND content_shard=?', r.hash, r.shard, r.hash, r.shard, r.hash, r.shard);
  /**
   * Whether a mail file holds something that was stored while this index was not in use, and that it knows nothing of. Then the index is an older
   * copy, put back by a backup or a sync tool, and what it doesn't know is mail to be put back and not what a deletion left behind.
   */
  private async behind(n: number): Promise<boolean> {
    if (this.aliveBefore === null) return false;
    for await (const page of this.content.walk(n)) if (page.some(b => b.stored > this.aliveBefore! && b.stored < this.began && !this.referred({ hash: b.hash, shard: n }))) return true;
    return false;
  }
  private deleting: NodeJS.Timeout | undefined;
  /** Clear out content left behind by deletions more than a week ago. Not while the index may still be missing mail that is only in there. */
  async tidy() {
    if (this.profileWaiting) this.saveProfile();
    if (this.vault.restored) return;
    const old = Date.now() - 7 * 86_400_000;
    this.db.run('DELETE FROM departed WHERE at<?', old);
    const known = this.known(); // what the others hold hasn't been looked at yet
    for (const n of this.content.list()) if (known.has(n)) try {
      if (await this.behind(n)) { this.setKnown([...this.known()].filter(k => k !== n)); this.vault.note('repair', 'The list of your messages was older than the mail itself, as after a restore from a backup. The mail it did not know is being put back.'); continue; } // gone through like a file that turns up
      for await (const page of this.content.walk(n)) this.dropContent(page.filter(b => b.stored < old).map(b => ({ hash: b.hash, shard: n }))); } catch (e) { if (e instanceof ContentAway) continue; if (!(e instanceof ContentDamaged)) throw e; await this.repairContent(n); }
  }
  /**
   * After restoring an older index or starting a new one: put back every stored message the index doesn't know, and let go of
   * what an older index still lists though it has been deleted since. Can be interrupted at any point; the next start goes on
   * until every file has been read to its end. A file that can't be opened just now doesn't hold up the others: this throws
   * once they are done, and is to be tried again. Files that turn up later, having been away at the time, are gone through as well.
   */
  async reconcile(parse: (raw: Buffer) => Promise<Omit<RemoteMessage, 'remoteId' | 'isRead' | 'flag' | 'received'>>, opts: { progress?: (done: number) => void; signal?: AbortSignal } = {}): Promise<number> {
    let found = 0, done = 0, waiting: unknown = null;
    const whole = this.vault.restored, before = this.known(), tried = new Set<number>(), walked: number[] = [];
    const accounts = new Map(this.db.all<{ id: string; kind: string; removed: number }>('SELECT id, kind, removed FROM accounts').map(a => [a.id, a])), removed = new Set(this.removedAccounts()), local = this.localId();
    // An account can be removed while its mail is being read.
    const still = (id: string) => !accounts.has(id) || !!this.db.get('SELECT 1 FROM accounts WHERE id=? AND removed=0', id);
    const readable = async (n: number, read: () => Promise<void>) => {
      try { await read(); }
      catch (e) {
        // Repaired while this was going through it. What was in it is in the newest file now, and that one is still to come.
        if (e instanceof ContentAway && !this.content.has(n) && this.content.retired(n)) return;
        if (!(e instanceof ContentDamaged)) throw e;
        await this.repairContent(n);
        if (this.content.has(n)) throw Object.assign(new Error('One of the damaged mail files can\'t be repaired yet.'), { code: 'EAWAY' });
      }
    };
    for (let n: number | undefined; !opts.signal?.aborted && (n = this.content.list().find(x => !tried.has(x) && (whole || !this.known().has(x)))) !== undefined;) try { tried.add(n); await readable(n, async () => {
      for await (const page of this.content.walk(n!)) {
        const ready: { ref: Stored; origin: Origin; meta: Awaited<ReturnType<typeof parse>> }[] = [];
        for (const b of page) {
          if (opts.signal?.aborted) return;
          const o = b.origin, ref = { hash: b.hash, shard: n! }, account = accounts.get(o.account);
          if (o.kind === 'file' || removed.has(o.account) || account?.removed) continue;
          const have = this.db.all<{ id: number; a: string; f: number }>('SELECT id, account_id a, folder_id f FROM messages WHERE content_hash=? LIMIT 100', b.hash);
          // Mail kept only here goes where its label says, which is newer than an index from a backup. A server's mail is matched with the server.
          if (whole && have.length === 1 && !o.also && account?.kind === 'local' && have[0]!.a === o.account && o.folderId && have[0]!.f !== o.folderId) this.db.run('UPDATE messages SET folder_id=? WHERE id=? AND EXISTS(SELECT 1 FROM folders WHERE id=? AND account_id=?) AND id NOT IN (SELECT message_id FROM drafts)', o.folderId, have[0]!.id, o.folderId, o.account);
          // Copies made, or moved, since the backup.
          if (whole && have.length && o.also) this.db.tx(() => {
            const want = [o, ...o.also!].filter(c => accounts.get(c.account)?.kind === 'local' && this.db.get('SELECT 1 FROM folders WHERE id=? AND account_id=?', c.folderId ?? 0, c.account)), at = (h: { f: number }, c: Origin) => h.f === c.folderId, stray = have.filter(h => accounts.get(h.a)?.kind === 'local' && !want.some(c => at(h, c)));
            for (const c of want.filter(c => !have.some(h => at(h, c)))) { const h = stray.findIndex(h => h.a === c.account); if (h < 0) this.copyRow(have[0]!.id, c.account, c.folderId!); else this.db.run('UPDATE messages SET folder_id=? WHERE id=?', c.folderId!, stray.splice(h, 1)[0]!.id); }
          });
          if (have.length || this.db.get('SELECT 1 FROM departed WHERE content_hash=?', b.hash)) continue;
          // Gone from the server where it was. If it only moved, the server will list it again and it finds its content here.
          if (o.gone) { if (o.remoteId && account) this.db.run('INSERT OR IGNORE INTO departed VALUES(?,?,?,?,?)', o.account, o.remoteId, b.hash, n!, b.stored); continue; }
          let raw: Buffer;
          try { raw = this.content.get(ref); } catch (e) { if (e instanceof ContentMissing) continue; throw e; }
          const meta = await parse(raw).catch(() => null);
          // Even something unreadable as mail is somebody's mail.
          ready.push({ ref, origin: o, meta: meta ?? { subject: UNREAD, from: { name: '', address: '' }, to: [], size: raw.length, hasAttachments: false } });
          if (++done % 25 === 0) await tick();
        }
        if (!this.content.has(n!)) throw new ContentAway(n!);
        this.db.tx(() => { for (const r of ready) if (still(r.origin.account) && !this.db.get('SELECT 1 FROM messages WHERE content_hash=?', r.ref.hash) && this.putBack(r.ref, r.origin, r.meta, accounts.get(r.origin.account)?.kind ?? null, local)) {
          found++;
          for (const c of r.origin.also ?? []) if (still(c.account) && this.putBack(r.ref, c, r.meta, accounts.get(c.account)?.kind ?? null, local)) found++;
        } });
        opts.progress?.(done);
      }
      walked.push(n!);
    }); } catch (e) { if (!isStorage(e)) throw e; waiting = e; }
    // What seems to be missing may be in the file that couldn't be opened.
    if (waiting) throw waiting;
    const files = new Set(this.content.list());
    for (const n of this.shards()) await readable(n, async () => {
      const have = new Set<string>();
      if (files.has(n)) for await (const page of this.content.walk(n)) for (const b of page) have.add(b.hash);
      if (opts.signal?.aborted) return;
      const missing = this.db.all<{ h: string }>('SELECT content_hash h FROM messages WHERE content_shard=? AND content_hash IS NOT NULL UNION SELECT content_hash FROM draft_files WHERE content_shard=?', n, n).map(r => r.h).filter(h => !have.has(h));
      if (!missing.length) return;
      const { lost } = await this.inTurn(() => this.locateContent(missing, n)) ?? { lost: [] };
      // The file is sound and it isn't in there: it was deleted, or sent, after this index was copied.
      if (whole && files.has(n)) this.db.tx(() => { for (const id of lost) this.db.run("DELETE FROM messages WHERE id=? AND remote_id IS NULL AND (account_id IN (SELECT id FROM accounts WHERE kind='local') OR id IN (SELECT message_id FROM outbox))", id); });
    });
    if (opts.signal?.aborted) return found;
    // Match IMAP folders with the server from the start: what it no longer has goes, and nothing appears twice.
    this.db.run("UPDATE folders SET uidvalidity='rebuilt', cursor=NULL, modseq=NULL, complete=0 WHERE account_id IN (SELECT id FROM accounts WHERE kind='imap') AND EXISTS(SELECT 1 FROM messages WHERE folder_id=folders.id AND remote_id IS NULL)");
    this.setKnown([...walked, ...[...this.known()].filter(n => !whole || !before.has(n))]);
    this.vault.reconciled(this.db);
    if (found) this.vault.note('repair', `Put back ${found.toLocaleString()} stored messages that were missing from the index.`);
    this.onChange({ folders: true, accounts: true, messages: this.folders().map(f => f.id) });
    return found;
  }
  /** One stored message back into the index. Returns whether it was missing. */
  private putBack(ref: Stored, o: Origin, meta: Omit<RemoteMessage, 'remoteId' | 'isRead' | 'flag' | 'received'>, kind: string | null, localId: string): boolean {
    // From an account nobody knows any more: better in a folder of its own than nowhere.
    const account = kind ? o.account : localId, local = !kind || kind === 'local';
    const have = !local && o.remoteId && this.db.get<{ id: number }>('SELECT id FROM messages WHERE account_id=? AND remote_id=?', account, o.remoteId);
    if (have) { this.db.run('UPDATE messages SET content_hash=?, content_shard=?, body_state=1 WHERE id=? AND content_hash IS NULL', ref.hash, ref.shard, have.id); return false; }
    // Not known to have gone out: back among the drafts, where the person can see to it.
    const role = (o.role === 'outbox' && !local ? 'drafts' : o.role) as T.FolderRole | null, unsent = !local && !o.remoteId && (role === 'drafts' || role === 'sent' || o.mine);
    // The backup may be from when this was still being written. That version has been replaced by this one.
    const draft = o.row && (o.role === 'sent' || o.role === 'outbox') ? this.db.get<{ id: number }>('SELECT id FROM messages WHERE id=? AND account_id=? AND is_draft=1 AND subject=? AND id NOT IN (SELECT message_id FROM outbox)', o.row, account, meta.subject) : undefined;
    if (draft) this.db.run('DELETE FROM messages WHERE id=?', draft.id);
    const same = kind && role === o.role && o.folderId ? this.db.get<{ id: number }>('SELECT id FROM folders WHERE id=? AND account_id=?', o.folderId, account)?.id : undefined;
    const folder = !kind ? this.folderAt(account, ['Recovered']) : same ?? (role ? this.role(account, role).id : o.path?.length ? this.folderAt(account, o.path)
      : this.db.get<{ id: number }>('SELECT id FROM folders WHERE account_id=? AND remote_id=?', account, o.folder)?.id
        ?? Number(this.db.run('INSERT INTO folders(account_id,name,remote_id,position,complete) VALUES(?,?,?,100,?)', account, o.folder.split(/[/.]/).at(-1) || 'Recovered', local ? null : o.folder, Number(local)).lastInsertRowid));
    // IMAP numbers include the folder's old local id, so only trust ones from providers with lasting ids.
    const id = this.insert(account, folder, { ...meta, isDraft: role === 'drafts', remoteId: local || /^\d+:\d+$/.test(o.remoteId ?? '') ? null : o.remoteId, received: o.received || Date.now(), isRead: o.isRead, flag: o.flag as T.FlagState, ...followUp({ flag_start: o.start, flag_due: o.due, remind_at: o.remind ?? null }), content: ref });
    // Written here, and the server may never have had it. Both of these look for it there before adding it. Anything else came from there.
    if (!local && !unsent) this.db.run('UPDATE messages SET was_there=1 WHERE id=? AND remote_id IS NULL', id);
    if (unsent) this.queue(account, role === 'drafts' ? 'draft' : 'append', id, null, role === 'drafts' ? { from: folder, fromRemote: null, uid: null, look: true } : { to: folder, look: true });
    return true;
  }

  /** Mail that was put back without anyone being able to read it, once it can be read. */
  async completeUnread(parse: (raw: Buffer) => Promise<Omit<RemoteMessage, 'remoteId' | 'isRead' | 'flag' | 'received'>>) {
    for (const { id } of this.db.all<{ id: number }>('SELECT id FROM messages WHERE subject=? AND from_addr=\'\'', UNREAD)) {
      const raw = this.raw(id), m = raw && await parse(raw).catch(() => null); if (!m) continue;
      const rec = people(m);
      this.db.tx(() => {
        this.db.run('UPDATE messages SET message_id=?, subject=?, from_name=?, from_addr=?, to_text=?, recipients=?, has_attachments=?, index_state=0 WHERE id=?', m.messageId ?? null, m.subject, unturned(m.from.name), m.from.address, names(m.to), JSON.stringify(rec), Number(m.hasAttachments), id);
        this.threads.place(id, m);
      });
      this.onChange({ messages: [this.message(id)!.folderId], body: id });
    }
  }

  // ---- things people do ---------------------------------------------------------------------------
  queue(accountId: string, kind: OpKind, messageId: number | null, remoteKey: string | null, payload: Row = {}) {
    this.db.run('INSERT INTO ops(account_id,kind,message_id,remote_key,payload,created) VALUES(?,?,?,?,?,?)', accountId, kind, messageId, remoteKey, JSON.stringify(payload), Date.now());
    queueMicrotask(() => this.onOp(accountId));
  }
  private queueRemote(accountId: string, kind: OpKind, messageId: number | null, remoteKey: string | null, payload: Row = {}) {
    if (this.db.get<{ kind: string }>('SELECT kind FROM accounts WHERE id=?', accountId)?.kind !== 'local') this.queue(accountId, kind, messageId, remoteKey, payload);
  }
  /** label says what was done, as in "Delete 2 messages". Returns the number that undoes exactly this. */
  private pushUndo(label: string, what: Undo['what'], ids: number[], run: Undo['run'], folder?: number): number { const id = this.undoId++; this.undoStack = [...this.undoStack.slice(-19), { id, label, what, ids: new Set(ids), run, folder }]; return id; }
  /** Undo is for what people did themselves. What a rule does meanwhile must not get in between. */
  aside<X>(fn: () => X): X { const keep = this.undoStack; try { return fn(); } finally { this.undoStack = keep; } }
  /** What Undo would take back now. Messages and folders may have been deleted for good since, here or elsewhere. */
  undoable(): string | null {
    const there = (u: Undo) => u.folder !== undefined ? this.scattered.has(u.folder) || !!this.db.get('SELECT 1 FROM folders WHERE id=?', u.folder) : chunk([...u.ids]).some(c => this.db.get(`SELECT 1 FROM messages WHERE id IN (${marks(c.length)})`, ...c));
    for (let u = this.undoStack.at(-1); u; u = this.undoStack.at(-1)) { if (there(u)) return u.label; this.undoStack.pop(); }
    return null;
  }
  /** Takes back the last thing, or the one with this number. Null if there is nothing (left) to take back. */
  undo(id?: number): { id: number; label: string } | null {
    if (id === undefined) this.undoable();
    const u = id === undefined ? this.undoStack.at(-1) : this.undoStack.find(x => x.id === id);
    if (!u) return null;
    // Whatever was done to the same messages, or the same folder, after it no longer has anything to go back to.
    for (const x of this.undoStack.slice(this.undoStack.indexOf(u) + 1)) if (x.what === u.what) for (const i of u.ids) x.ids.delete(i);
    const at = this.undoStack.indexOf(u);
    this.undoStack = this.undoStack.filter((x, i) => x !== u && (x.folder !== undefined ? i < at || x.folder !== u.folder : x.ids.size));
    this.aside(() => u.run(u.ids));
    return { id: u.id, label: u.label };
  }
  private changed(ms: { folderId: number }[], extra: number[] = []) { this.onChange({ messages: [...new Set([...ms.map(m => m.folderId), ...extra])], folders: true }); }

  setRead(ids: number[], read: boolean, undoable = true) {
    const ms = this.messages(ids).filter(m => m.isRead !== read);
    if (!ms.length) return;
    this.db.tx(() => { for (const m of ms) { this.db.run('UPDATE messages SET is_read=? WHERE id=?', Number(read), m.id); this.queueRemote(m.accountId, 'read', m.id, null, { value: read }); } });
    if (undoable) this.pushUndo(`Mark ${messages(ms.length)} as ${read ? 'read' : 'unread'}`, 'read', ms.map(m => m.id), ids => this.setRead([...ids], !read));
    this.changed(ms);
  }
  /** What nobody mentions in when stays as it is. */
  setFlag(ids: number[], flag: T.FlagState, when: Partial<T.FollowUp> = {}): number | null {
    return this.putFlags(new Map(ids.map(id => [id, { ...when, flag }])), n => flag === 1 ? `Flag ${n}` : flag === 2 ? `Mark ${n} complete` : `Clear the flag on ${n}`);
  }
  private putFlags(to: Map<number, { flag: T.FlagState } & Partial<T.FollowUp>>, label: (n: string) => string): number | null {
    const ms = this.messages([...to.keys()]).map(m => { const t = to.get(m.id)!; return { m, was: [m.flag, ...dates(m.flag, null, m)] as const, now: [t.flag, ...dates(t.flag, m, t)] as const }; }).filter(x => x.now.some((v, i) => v !== x.was[i]));
    if (!ms.length) return null;
    this.db.tx(() => { for (const { m, was, now: [flag, start, due, remind] } of ms) {
      this.db.run('UPDATE messages SET flag=?, flag_start=?, flag_due=?, remind_at=? WHERE id=?', flag, start, due, remind, m.id);
      // Of the servers only Microsoft 365 has room for the days. The reminder is this computer's own.
      const days = flag === 1 && [start, due, was[1], was[2]].some(Boolean) && this.account(m.accountId).kind === 'graph';
      if (flag !== was[0] || (days && (start !== was[1] || due !== was[2]))) this.queueRemote(m.accountId, 'flag', m.id, null, { value: flag, ...(days ? { start, due } : {}) });
    } });
    this.relabel(ms.map(x => x.m.id));
    const undo = this.pushUndo(label(messages(ms.length)), 'flag', ms.map(x => x.m.id), ids => this.putFlags(new Map(ms.filter(x => ids.has(x.m.id)).map(({ m }) => [m.id, { flag: m.flag, flagStart: m.flagStart, flagDue: m.flagDue, remindAt: m.remindAt }])), label));
    this.changed(ms.map(x => x.m)); this.onChange({ tasks: true });
    return undo;
  }
  /** Flagged mail with a reminder. What was thrown away is left in peace. */
  readonly reminders: ReminderSource = {
    kind: 'message',
    due: now => this.db.all<Row>(`SELECT m.id, m.subject, m.from_name, m.from_addr, m.flag_due, m.remind_at FROM messages m WHERE m.remind_at<=? AND m.flag=1 AND m.folder_id NOT IN (${this.binned().join()}) ORDER BY m.remind_at`, now).map(r => {
      const start = r.flag_due ? dayStart(r.flag_due) : r.remind_at;
      return { id: r.id, subject: r.subject, location: r.from_name || r.from_addr, start, end: start, allDay: Boolean(r.flag_due) };
    }),
    set: (id, until) => {
      const m = this.message(id); if (m?.flag !== 1) return;
      this.db.run('UPDATE messages SET remind_at=? WHERE id=?', until, id); this.relabel([id]); this.changed([m]); this.onChange({ tasks: true });
    },
  };
  setCategoriesOf(ids: number[], categories: string[]) { return this.putCategories(this.messages(ids), () => categories); }
  /** Gives every message this category, or takes it off if they all have it. null takes off all categories. */
  categorize(ids: number[], name: string | null) {
    const ms = this.messages(ids), on = ms.some(m => name !== null && !m.categories.includes(name));
    return this.putCategories(ms, m => name === null ? [] : on ? [...m.categories, name] : m.categories.filter(c => c !== name));
  }
  private putCategories(all: MessageRec[], next: (m: MessageRec) => string[]) {
    const to = new Map(all.map(m => [m.id, [...new Set(next(m))]])), ms = all.filter(m => JSON.stringify(to.get(m.id)) !== JSON.stringify(m.categories)), was = new Map(ms.map(m => [m.id, m.categories]));
    if (!ms.length) return;
    this.db.tx(() => { for (const m of ms) { const value = to.get(m.id)!; this.db.run('UPDATE messages SET categories=? WHERE id=?', JSON.stringify(value), m.id); this.queueRemote(m.accountId, 'categories', m.id, null, { value }); } });
    this.pushUndo(ms.every(m => !to.get(m.id)!.length) ? `Clear the categories on ${messages(ms.length)}` : `Categorize ${messages(ms.length)}`, 'categories', ms.map(m => m.id), ids => this.putCategories(this.messages([...ids]), m => was.get(m.id)!));
    this.changed(ms);
  }
  setAnswered(id: number, how: 'answered' | 'forwarded') {
    const m = this.message(id); if (!m) return;
    this.db.tx(() => { this.db.run(`UPDATE messages SET ${how === 'answered' ? 'is_answered' : 'is_forwarded'}=1 WHERE id=?`, id); this.queueRemote(m.accountId, 'answered', id, null, { how }); });
    this.changed([m]);
  }
  move(ids: number[], folderId: number): number | null { return this.moveAll(this.messages(ids), () => folderId, n => `Move ${messages(n)}`); }
  /** One thing someone did is one thing to undo, however many accounts it touched. Returns its number, or null if nothing had to move. */
  private moveAll(all: MessageRec[], where: (m: MessageRec) => number, label: (n: number) => string): number | null {
    const ms = all.filter(m => m.folderId !== where(m)), back = Map.groupBy(ms, m => m.folderId);
    if (!ms.length) return null;
    const groups = (of: MessageRec[], to: (m: MessageRec) => number) => [...Map.groupBy(of, to)].map(([f, g]) => [g.map(m => m.id), f] as const);
    let copies: number[];
    try { copies = this.db.tx(() => groups(ms, where).flatMap(([ids, to]) => this.moveNow(ids, to))); } catch (e) { this.relabel(ms.map(m => m.id)); throw e; }
    return this.pushUndo(label(ms.length), 'place', ms.map(m => m.id), ids => {
      const gone = [...back.keys()].filter(f => !this.db.get('SELECT 1 FROM folders WHERE id=?', f)), some = ms.filter(m => ids.has(m.id) && !gone.includes(m.folderId));
      this.db.tx(() => { for (const [i, f] of groups(some, m => m.folderId)) this.moveNow(i, f); });
      if (gone.length) throw new Error(`The folder ${some.length ? 'some of these messages' : ms.length === 1 ? 'this message' : 'these messages'} came from has been deleted since, so ${some.length || ms.length > 1 ? 'they' : 'it'} can't be put back.`);
      this.destroy(this.messages(copies));
    });
  }
  /** Returns the copies it had to make, when mail goes from one account to another. */
  private moveNow(ids: number[], folderId: number): number[] {
    const copies: number[] = [], to = this.folder(folderId), ms = this.messages(ids).filter(m => m.folderId !== folderId);
    const away = ms.filter(m => m.accountId !== to.accountId);
    if (away.some(m => !m.content)) throw new Error('Some of these messages are still downloading. Try again in a moment.');
    this.db.tx(() => {
      for (const m of ms) {
        if (this.db.get('SELECT 1 FROM outbox WHERE message_id=?', m.id)) throw new Error('This message is waiting to be sent. Choose Stop and edit first.');
        if (m.accountId === to.accountId) {
          // IMAP numbers belong to the folder, so a moved message has none until the server assigns one. Graph ids last.
          const imap = m.uid !== null;
          // The server never got this one, perhaps because the mailbox was full. Here is another chance.
          const fresh = !m.remoteId && !this.db.get("SELECT 1 FROM messages WHERE id=? AND was_there=1 UNION ALL SELECT 1 FROM ops WHERE message_id=? AND kind IN ('move','append','draft')", m.id, m.id);
          this.db.run(`UPDATE messages SET folder_id=?${imap ? ', remote_id=NULL, uid=NULL, was_there=1' : ''} WHERE id=?`, folderId, m.id);
          if (fresh) this.queueRemote(m.accountId, 'append', m.id, null, { to: folderId, look: true });
          else this.queueRemote(m.accountId, 'move', m.id, m.remoteId, { from: m.folderId, fromRemote: this.folder(m.folderId).remoteId, to: folderId, uid: m.uid });
        } else {
          // Between accounts: copy over, and leave the original in its own Deleted Items until the person empties it.
          const trash = this.role(m.accountId, 'trash'), id = this.copyRow(m.id, to.accountId, folderId);
          copies.push(id);
          this.queueRemote(to.accountId, 'append', id, null, { to: folderId });
          if (m.folderId !== trash.id) { this.db.run(`UPDATE messages SET folder_id=?${m.uid !== null ? ', remote_id=NULL, uid=NULL, was_there=1' : ''} WHERE id=?`, trash.id, m.id); this.queueRemote(m.accountId, 'move', m.id, m.remoteId, { from: m.folderId, fromRemote: this.folder(m.folderId).remoteId, to: trash.id, uid: m.uid }); }
        }
      }
    });
    this.relabel([...ms.map(m => m.id), ...copies]);
    this.changed(ms, [folderId, ...away.map(m => this.role(m.accountId, 'trash').id)]);
    return copies;
  }
  /** The same message once more, sharing its content. No server knows this one. */
  private copyRow(id: number, accountId: string, folderId: number): number {
    const src = this.db.get<Row>('SELECT * FROM messages WHERE id=?', id)!, same = src.account_id === accountId, cols = Object.keys(src).filter(k => !['id', 'account_id', 'folder_id', 'remote_id', 'uid', 'was_there', 'index_state', 'remind_at', ...(same ? [] : ['thread_key'])].includes(k));
    const copy = Number(this.db.run(`INSERT INTO messages(account_id,folder_id,${cols.join(',')}) VALUES(?,?,${marks(cols.length)})`, accountId, folderId, ...cols.map(c => src[c] as Param)).lastInsertRowid);
    // Conversations are within one account. In another one it belongs to whatever it answers there.
    if (this.grouping.on) this.threads.add(copy, accountId, src.subject, this.links({ ...src, kind: this.account(accountId).kind, ...(same ? {} : { thread_key: null }) }), same ? this.threads.of(id) : undefined);
    return copy;
  }
  /** Copies go into a folder and what was there stays. Undo takes them out again. */
  copy(ids: number[], folderId: number): number {
    const to = this.folder(folderId), ms = this.messages(ids).filter(m => m.folderId !== folderId), copies: number[] = [];
    if (!ms.length) throw new Error(`${ids.length === 1 ? 'That message is' : 'Those messages are'} in this folder already.`);
    // A server can copy what it has within the account. Anything else is added there from here, so it has to be here.
    const there = (m: MessageRec) => m.accountId === to.accountId && !!m.remoteId;
    if (ms.some(m => !m.content && !there(m))) throw new Error('Some of these messages are still downloading. Try again in a moment.');
    this.db.tx(() => { for (const m of ms) {
      if (this.db.get('SELECT 1 FROM outbox WHERE message_id=?', m.id)) throw new Error('A message that is waiting to be sent can\'t be copied.');
      const id = this.copyRow(m.id, to.accountId, folderId);
      copies.push(id);
      this.queueRemote(to.accountId, 'append', id, null, { to: folderId, copy: true, ...(there(m) && { copyOf: m.remoteId, from: m.folderId, fromRemote: this.folder(m.folderId).remoteId, uid: m.uid }) });
    } });
    this.relabel(copies);
    this.changed([], [folderId]);
    return this.pushUndo(`Copy ${messages(ms.length)}`, 'place', copies, ids => this.destroy(this.messages(copies.filter(i => ids.has(i)))));
  }
  /** Whether this is the server's number of a message that was here before another one. Copies look the same, so one that was there all along could be taken for the new one. */
  wasBefore(accountId: string, remoteId: string, id: number | null) { return !!this.db.get('SELECT 1 FROM messages WHERE account_id=? AND remote_id=? AND id<?', accountId, remoteId, id ?? Number.MAX_SAFE_INTEGER); }
  /** What was sent is on the server in another place, so it isn't kept here as well. */
  forget(id: number) { const m = this.message(id); if (!m) return; this.db.run('DELETE FROM messages WHERE id=?', id); if (m.content) this.dropContent([m.content]); this.changed([m]); }
  /** A copy that can't be made any more: the original went from the server before it was asked, and its content was never here. */
  dropCopy(id: number) { const m = this.message(id); if (m && !m.content && !m.remoteId) { this.db.run('DELETE FROM messages WHERE id=?', id); this.changed([m]); } }
  /** Keep the labels on stored content current, so a rebuild would put everything back where it is now. */
  relabel(ids: number[]) {
    const mine = this.localId(), all = chunk(ids).flatMap(c => this.db.all<Row>(`SELECT * FROM messages WHERE content_hash IN (SELECT content_hash FROM messages WHERE id IN (${marks(c.length)}))`, ...c)), shared = Map.groupBy(all, m => `${m.content_shard} ${m.content_hash}`);
    // Copies share one stored item. The newest gives it its label; those that no server could bring back are listed with it.
    this.label([...shared.values()].map(of => { const [m, ...others] = [...new Map(of.map(m => [m.id as number, m])).values()].sort((a, b) => b.id - a.id), also = others.filter(o => !o.remote_id).map(o => this.origin(o)).filter(o => o.mine || o.account === mine); return { ref: { hash: m!.content_hash, shard: m!.content_shard }, origin: { ...this.origin(m!), also: also.length ? also : undefined } }; }));
  }
  /** One of several copies has gone, and the label was perhaps about that one. */
  private relabelRest(gone: Stored[]) { this.relabel(chunk(gone.map(g => g.hash)).flatMap(c => this.db.all<{ id: number }>(`SELECT id FROM messages WHERE content_hash IN (${marks(c.length)})`, ...c)).map(m => m.id)); }
  /** Mail kept only here is labelled with the names of the folders it's in, and those have changed. */
  private relabelTree(id: number) { this.setKv('relabel', JSON.stringify([...JSON.parse(this.kv('relabel') ?? '[]'), id])); queueMicrotask(() => void this.finishLabels().catch(e => { if (isDamage(e)) throw e; console.error('labels not updated', e); })); }
  private labelling = false;
  /** In steps, as there can be any amount of it. Goes on after a restart. */
  async finishLabels() {
    if (this.labelling || this.shut) return;
    this.labelling = true;
    try {
      for (let ids: number[]; (ids = JSON.parse(this.kv('relabel') ?? '[]')).length;) {
        for (const fid of this.tree(ids[0]!)) if (this.db.get('SELECT 1 FROM folders WHERE id=? AND remote_id IS NULL', fid)) for (const some of chunk(this.inside(fid), 200)) { this.relabel(some); await tick(); if (this.shut) return; }
        ids = JSON.parse(this.kv('relabel') ?? '[]'); this.setKv('relabel', ids.length > 1 ? JSON.stringify(ids.slice(1)) : null);
      }
    } finally { this.labelling = false; }
  }
  /** Labels only matter in a rebuild, so not being able to write one must not undo what the person just did. */
  private label(items: { ref: Stored; origin: Partial<Origin> }[]) {
    if (items.length) try { this.content.label(items); } catch (e) { if (isDamage(e)) throw e; console.error('labels not updated', (e as Error).message); }
  }

  /**
   * To Deleted Items. What is there already, or still to be sent, can only go for good. That takes 'needed', which means someone was
   * asked about it. Otherwise it stays where it is. With true, all of them go for good.
   */
  remove(ids: number[], forGood: boolean | 'needed' = false): number | null {
    if (ids.some(i => this.leaving(i))) throw new Error(ids.length === 1 ? 'This message is being sent right now, so it\'s too late to delete it. It will be in Sent Items in a moment.' : 'One of these messages is being sent right now, so nothing was deleted. Try again in a moment.');
    const ms = this.messages(ids), binned = new Map([...new Set(ms.map(m => m.folderId))].map(f => [f, this.inTrash(f)]));
    const last = new Set(ms.filter(m => forGood === true || binned.get(m.folderId) || this.db.get('SELECT 1 FROM outbox WHERE message_id=?', m.id)));
    if (!forGood && ms.some(m => last.has(m) && !binned.get(m.folderId))) throw new Error(`${ids.length === 1 ? 'This message' : 'One of these messages'} is still waiting to be sent. To delete it, open it and choose Stop and edit first.`);
    const undo = this.moveAll(ms.filter(m => !last.has(m)), this.own('trash'), n => `Delete ${messages(n)}`);
    if (forGood) this.destroy([...last]);
    return undo;
  }
  /** With the server at this moment. It can't be called back, so it stays until it's known what became of it. */
  private leaving(id: number) { return !!this.db.get("SELECT 1 FROM outbox WHERE message_id=? AND state='sending'", id); }
  private destroy(ms: MessageRec[]) {
    if (!ms.length) return;
    this.db.tx(() => { for (const m of ms) {
      // A queued move still knows where the server's copy is, so its follow-up delete can find it.
      const moving = this.db.get<Row>("SELECT 1 FROM ops WHERE message_id=? AND kind IN ('move','append','draft')", m.id);
      if (m.remoteId || moving) this.queueRemote(m.accountId, 'delete', m.id, m.remoteId, { from: m.folderId, fromRemote: this.folder(m.folderId).remoteId, uid: m.uid, messageIdHeader: m.messageId, about: { size: m.size, received: m.received, subject: m.subject, from: m.fromAddr } });
      this.db.run('DELETE FROM messages WHERE id=?', m.id);
    } });
    this.dropContent(ms.filter(m => m.content).map(m => m.content!));
    this.relabelRest(ms.flatMap(m => m.content ?? []));
    this.changed(ms); this.onChange({ tasks: true });
  }
  /** In steps, so that nothing freezes however much is in there. The folders in Deleted Items go as well. */
  async emptyFolder(id: number) {
    const below = this.folder(id).role === 'trash' ? this.tree(id).slice(1).filter(x => this.folder(x).parentId === id) : [];
    for (const ids of chunk(this.inside(id), 200)) { this.destroy(this.messages(ids).filter(m => m.folderId === id && !this.leaving(m.id))); await tick(); }
    if (this.db.get("SELECT 1 FROM outbox o JOIN messages m ON m.id=o.message_id WHERE m.folder_id=? AND o.state='sending'", id)) throw new Error('One message is being sent right now, so it\'s still here. Everything else has been deleted.');
    for (const x of below) if (this.db.get('SELECT 1 FROM folders WHERE id=? AND parent_id=?', x, id)) await this.destroyFolder(x);
  }
  /** The folder with this job in a message's own account. */
  private own(role: T.FolderRole) { const of = new Map<string, number>(); return (m: MessageRec) => { if (!of.has(m.accountId)) of.set(m.accountId, this.role(m.accountId, role).id); return of.get(m.accountId)!; }; }
  archive(ids: number[]) { return this.moveAll(this.messages(ids), this.own('archive'), n => `Archive ${messages(n)}`); }
  junk(ids: number[], junk: boolean) { return this.moveAll(this.messages(ids), this.own(junk ? 'junk' : 'inbox'), n => `Mark ${messages(n)} as ${junk ? '' : 'not '}junk`); }
  async markAllRead(folderId: number) { for (const ids of chunk(this.db.all<{ id: number }>('SELECT id FROM messages WHERE folder_id=? AND is_read=0', folderId).map(m => m.id), 200)) { this.setRead(ids, true, false); await tick(); } }

  // ---- mail on its way out -------------------------------------------------------------------------
  /**
   * What should be sent now, for one account or all. envelope.sendAt is a time someone chose, however far ahead. Any other time further
   * ahead than the gap between two tries was worked out while the clock was fast.
   */
  due(accountId?: string): Row[] {
    const now = Date.now();
    return this.db.all(`SELECT * FROM outbox WHERE state='queued' AND ${CHOSEN}<=? AND (send_after<=? OR send_after>?) AND account_id=COALESCE(?,account_id) ORDER BY send_after`, now, now, now + LONGEST, accountId ?? null);
  }
  /** Mail that would still go today: not what waits for a chosen time, and not what was refused, which people have been told. */
  unsent(): T.Unsent[] {
    return this.db.all<Row>(`SELECT o.message_id id, m.subject, m.to_text, o.state, o.error FROM outbox o JOIN messages m ON m.id=o.message_id WHERE o.state='sending' OR o.state='queued' AND ${CHOSEN}<=? ORDER BY o.send_after`, Date.now())
      .map(r => ({ id: r.id, subject: r.subject, to: r.to_text, sending: r.state === 'sending', error: r.error ?? undefined }));
  }
  /** Skips the wait before sending. */
  sendNow() { this.db.run(`UPDATE outbox SET send_after=?, error=NULL WHERE state='queued' AND ${CHOSEN}<=?`, Date.now(), Date.now()); }

  // ---- queue of changes for the server ------------------------------------------------------------
  nextOp(accountId: string): Op | null {
    // Strictly in order per account: a later change may depend on an earlier one.
    const o = this.db.get<Row>('SELECT * FROM ops WHERE account_id=? ORDER BY id LIMIT 1', accountId);
    return o && isDue(o.next_at) ? { id: o.id, accountId: o.account_id, kind: o.kind, messageId: o.message_id, remoteKey: o.remote_key, payload: JSON.parse(o.payload), attempts: o.attempts, created: o.created } : null;
  }
  pendingOps(accountId: string): number { return this.db.get<{ n: number }>('SELECT COUNT(*) n FROM ops WHERE account_id=?', accountId)!.n; }
  /**
   * What only this computer has of an account and the shared mailboxes it opens. mail: not sent yet. kept: drafts and other messages
   * that no server has, or not in their latest version. changes: anything else done here. writing: drafts being written, with something in them.
   */
  unsaved(accountId: string, writing: number[] = []) {
    const mine = "account_id IN (SELECT id FROM accounts WHERE id=? OR json_extract(config,'$.sharedFrom')=?)", ids = (sql: string) => this.db.all<{ id: number | null }>(sql, accountId, accountId).map(r => r.id);
    const mail = ids(`SELECT message_id id FROM outbox WHERE ${mine}`), open = new Set<number | null>(writing), working = new Set(ids(`SELECT id FROM messages WHERE ${mine} AND id IN (SELECT message_id FROM drafts)`));
    const kept = ids(`SELECT id FROM messages m WHERE ${mine} AND account_id IN (SELECT id FROM accounts WHERE kind<>'local') AND id NOT IN (SELECT message_id FROM outbox) AND (${NOWHERE} OR id IN (SELECT message_id FROM drafts))`).filter(id => open.has(id) || !working.has(id));
    const told = new Set([...mail, ...kept]), changes = ids(`SELECT message_id id FROM ops WHERE ${mine}`).filter(id => id === null || !told.has(id)).length;
    return { mail: mail.length, kept: kept.length, changes };
  }
  /**
   * The server won't have a message. What it has of a draft, if anything, is an earlier version. That is somebody's work too, and stays
   * there next to this one until this one is sent or saved after all.
   */
  refused(op: Op, why: string) {
    const m = op.messageId === null ? null : this.message(op.messageId); if (!m || m.accountId !== op.accountId || !['draft', 'append'].includes(op.kind)) return;
    if (this.db.get("SELECT 1 FROM ops WHERE message_id=? AND id>? AND kind IN ('draft','append')", m.id, op.id)) return; // the later one says how it ends
    const old = op.kind === 'draft' ? op.remoteKey ?? m.remoteId : null, { from, fromRemote, uid, base } = op.payload;
    this.db.tx(() => {
      if (old && m.isDraft) this.db.run('UPDATE messages SET remote_id=NULL, uid=NULL, was_there=0 WHERE id=?', m.id);
      this.setKv(`refused:${m.id}`, JSON.stringify({ why, ...(old && { older: { remoteId: old, from, fromRemote, uid, base } }) } satisfies Refused));
    });
    this.onChange({ messages: [m.folderId], body: m.id });
  }
  refusal(id: number): Refused | null { return JSON.parse(this.kv(`refused:${id}`) ?? 'null'); }
  /** Why a message is nowhere but here, if the server was asked to take it. */
  onlyHere(id: number): string | undefined { const r = this.refusal(id); return r && this.db.get(`SELECT 1 FROM messages m WHERE id=? AND ${NOWHERE} AND id NOT IN (SELECT message_id FROM outbox) AND id NOT IN (SELECT message_id FROM ops WHERE message_id IS NOT NULL AND kind IN ('move','append','draft'))`, id) ? r.why : undefined; }
  opDone(id: number) { this.db.run('DELETE FROM ops WHERE id=?', id); }
  /** counts: false when it only had to wait for its turn, which says nothing about whether it will work. */
  opRetry(id: number, error: string, inMs: number, counts = true) { this.db.run('UPDATE ops SET attempts=attempts+?, error=?, next_at=? WHERE id=?', Number(counts), error, Date.now() + Math.min(inMs, LONGEST), id); }

  /** The server refused a move, so the message goes back to where it still is, and whatever was done to it since carries on from there. */
  undoMove(op: Op): void {
    const { from, fromRemote, uid } = op.payload, m = op.messageId === null ? null : this.message(op.messageId);
    const next = this.db.get<Row>("SELECT id, kind, payload FROM ops WHERE account_id=? AND message_id=? AND id>? AND kind IN ('move','delete','draft') ORDER BY id LIMIT 1", op.accountId, op.messageId, op.id);
    if (next?.kind === 'move' && JSON.parse(next.payload).to === from) { this.opDone(next.id); return this.undoMove({ ...op, id: next.id }); } // it was on its way back already
    if (next) { this.db.run("UPDATE ops SET remote_key=?, payload=json_set(payload,'$.from',?,'$.fromRemote',?,'$.uid',?) WHERE id=?", op.remoteKey, from, fromRemote ?? null, uid ?? null, next.id); return; }
    if (!m || m.accountId !== op.accountId || this.db.get('SELECT 1 FROM outbox WHERE message_id=?', m.id)) return;
    // If that folder has been deleted here, the server puts what was still in it in Deleted Items, and there the two are matched up again.
    const there = !!this.db.get('SELECT 1 FROM folders WHERE id=?', from), home = there ? from : this.role(m.accountId, 'trash').id, key = there || typeof uid !== 'number' ? op.remoteKey : null;
    this.db.tx(() => {
      // A sync may have listed the original again meanwhile. This is the same message, and the one with the later changes.
      const twin = key && this.db.get<{ id: number; open: number }>('SELECT id, EXISTS(SELECT 1 FROM drafts WHERE message_id=messages.id) open FROM messages WHERE account_id=? AND remote_id=? AND id<>?', m.accountId, key, m.id), [keep, spare] = twin && twin.open ? [twin.id, m.id] : [m.id, twin ? twin.id : null];
      if (spare !== null) { this.db.run('UPDATE ops SET message_id=? WHERE message_id=?', keep, spare); this.db.run('DELETE FROM messages WHERE id=?', spare); }
      this.db.run('UPDATE messages SET folder_id=?, remote_id=?, uid=?, was_there=? WHERE id=?', home, key, key ? uid ?? null : null, Number(!key), keep);
    });
    this.relabel([m.id]);
    this.changed([m], [home]);
  }

  // ---- people recently written to ----------------------------------------------------------------
  remember(a: T.Address, at = Date.now()) {
    if (!a.address.includes('@')) return;
    this.db.run('INSERT INTO recents VALUES(?,?,1,?) ON CONFLICT(address) DO UPDATE SET uses=uses+1, last=MAX(last,excluded.last), name=CASE WHEN excluded.name<>\'\' THEN excluded.name ELSE name END', a.address.toLowerCase(), a.name === a.address ? '' : a.name, at);
  }

  // ---- upkeep --------------------------------------------------------------------------------------
  async backup(verify: Verify) { this.diary.save(); return this.vault.backup(this.db, verify); }
  stats() {
    const g = this.db.get<Row>('SELECT COUNT(*) n, SUM(body_state=1) b, SUM(index_state>0) i FROM messages')!, size = (f: string) => { try { return statSync(f).size; } catch { return 0; } };
    return { messages: g.n as number, bodies: (g.b ?? 0) as number, indexed: (g.i ?? 0) as number, indexBytes: this.db.bytes(), searchBytes: size(this.search.file) };
  }
  close() {
    this.shut = true; for (const t of this.repairAgain.values()) clearTimeout(t);
    this.diary.save();
    if (this.relabelling) this.relabelArrived();
    this.dropContent(this.undeleted.splice(0)); clearTimeout(this.deleting);
    this.alive();
    this.careful.close();
    this.content.close();
    this.db.exec('PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE)');
    this.db.close();
    this.vault.closed(); this.vault.release();
  }
}

/** The headings Outlook puts in a date-sorted list. */
export function dateGroups(now = new Date()): { key: string; label: string; from: number }[] {
  const day = (n: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - n).getTime();
  const out = [{ key: 'today', label: 'Today', from: day(0) }, { key: 'yesterday', label: 'Yesterday', from: day(1) }];
  const since = (now.getDay() + 6) % 7; // days since Monday
  for (let i = 2; i <= since; i++) out.push({ key: `day-${i}`, label: new Date(day(i)).toLocaleDateString(undefined, { weekday: 'long' }), from: day(i) });
  const mon = Math.max(since, 1);
  out.push({ key: 'last-week', label: 'Last Week', from: day(mon + 7) }, { key: 'two-weeks', label: 'Two Weeks Ago', from: day(mon + 14) }, { key: 'three-weeks', label: 'Three Weeks Ago', from: day(mon + 21) });
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
  if (lastMonth < out.at(-1)!.from) out.push({ key: 'last-month', label: 'Last Month', from: lastMonth });
  out.push({ key: 'older', label: 'Older', from: 0 });
  return out;
}
