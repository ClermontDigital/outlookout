import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type * as T from '../../shared/types.ts';
import { ContentDamaged, ContentStore, type Origin, type Stored } from './content.ts';
import { Db, type Param, type Row } from './db.ts';
import { parseSearch, SearchIndex } from './search.ts';
import { Vault, writeAtomic, type Verify } from './vault.ts';

export interface FolderRec extends T.Folder { remoteId: string | null; uidvalidity: string | null; modseq: string | null; cursor: string | null; complete: boolean; syncedAt: number | null }
export interface MessageRec extends T.MessageRow { remoteId: string | null; uid: number | null; messageId: string | null; bodyState: 0 | 1 | 2; content: Stored | null }
export interface RemoteFolder { remoteId: string; parentRemoteId: string | null; name: string; role: T.FolderRole | null; position?: number }
export interface Recipients { to: T.Address[]; cc: T.Address[]; bcc: T.Address[]; replyTo: T.Address[] }
/** A message as a server describes it. */
export interface RemoteMessage extends Partial<Recipients> {
  /** Unique within the account. IMAP uses imapKey(folderId, uid). */
  remoteId: string; uid?: number;
  messageId?: string | null; inReplyTo?: string | null; references?: string[];
  subject: string; from: T.Address; to: T.Address[];
  received: number; size: number; preview?: string;
  isRead: boolean; flag: T.FlagState; isAnswered?: boolean; isForwarded?: boolean; isDraft?: boolean;
  importance?: T.Importance; hasAttachments: boolean; categories?: string[];
}
export interface RemoteState { remoteId: string; isRead?: boolean; flag?: T.FlagState; isAnswered?: boolean; isForwarded?: boolean; importance?: T.Importance; categories?: string[] }
export type OpKind = 'read' | 'flag' | 'categories' | 'answered' | 'move' | 'delete' | 'append' | 'draft' | 'draft-delete'
  | 'folder-create' | 'folder-rename' | 'folder-delete' | 'folder-empty' | 'event-save' | 'event-delete' | 'event-respond' | 'contact-save' | 'contact-delete' | 'task-save' | 'task-delete';
export interface Op { id: number; accountId: string; kind: OpKind; messageId: number | null; remoteKey: string | null; payload: Row; attempts: number; created: number }
export interface Secret { password?: string; refreshToken?: string; accessToken?: string; expires?: number }

export const imapKey = (folderId: number, uid: number) => `${folderId}:${uid}`;
const ROW = `m.id, m.account_id, m.folder_id, m.subject, m.from_name, m.from_addr, m.to_text, m.received, m.size, m.preview, m.is_read, m.flag, m.is_answered, m.is_forwarded, m.is_draft, m.importance, m.has_attachments, m.categories`;
const REC = `${ROW}, m.remote_id, m.uid, m.message_id, m.body_state, m.content_hash, m.content_shard`;
const toRow = (r: Row): T.MessageRow => ({
  id: r.id, accountId: r.account_id, folderId: r.folder_id, subject: r.subject, fromName: r.from_name, fromAddr: r.from_addr, to: r.to_text,
  received: r.received, size: r.size, preview: r.preview, isRead: !!r.is_read, flag: r.flag, isAnswered: !!r.is_answered, isForwarded: !!r.is_forwarded,
  isDraft: !!r.is_draft, importance: r.importance, hasAttachments: !!r.has_attachments, categories: r.categories === '[]' ? [] : JSON.parse(r.categories),
});
const toRec = (r: Row): MessageRec => ({ ...toRow(r), remoteId: r.remote_id, uid: r.uid, messageId: r.message_id, bodyState: r.body_state, content: r.content_hash ? { hash: r.content_hash, shard: r.content_shard } : null });
const toFolder = (r: Row): FolderRec => ({ id: r.id, accountId: r.account_id, parentId: r.parent_id, name: r.name, role: r.role, total: r.total, unread: r.unread, favorite: !!r.favorite, position: r.position,
  remoteId: r.remote_id, uidvalidity: r.uidvalidity, modseq: r.modseq, cursor: r.cursor, complete: !!r.complete, syncedAt: r.synced_at });
const names = (a: T.Address[]) => a.map(x => x.name || x.address).join('; ');
const marks = (n: number) => Array(n).fill('?').join(',');
const chunk = <X>(a: X[], n = 500) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const tick = () => new Promise<void>(r => setImmediate(r));
const ROLE_NAMES: [T.FolderRole, string][] = [['inbox', 'Inbox'], ['drafts', 'Drafts'], ['sent', 'Sent Items'], ['trash', 'Deleted Items'], ['junk', 'Junk Email'], ['outbox', 'Outbox'], ['archive', 'Archive']];
const ORDER: Record<string, number> = { inbox: 0, drafts: 1, sent: 2, trash: 3, archive: 4, junk: 20000, outbox: 20001 };

export const DEFAULT_SETTINGS: T.Settings = {
  theme: 'colorful', customThemes: [], skin: 'modern', density: 'normal', animations: true, ribbon: 'classic', readingPane: 'right',
  folderPaneWidth: 230, listWidth: 380, listHeight: 320, zoom: 100, folderPaneOpen: true, remoteImages: 'ask', markReadSeconds: 0, undoSendSeconds: 10,
  notifications: true, signatures: [], signatureNew: null, signatureReply: null, replyFont: 'Aptos, Calibri, "Segoe UI", sans-serif', replySize: 11,
  weekStart: 1, workStart: 8, workEnd: 17, microsoftClientId: '', googleClientId: '', googleClientSecret: '',
};
export const DEFAULT_CATEGORIES: T.Category[] = [['Blue', '#3A96DD'], ['Green', '#5FBE7D'], ['Orange', '#FF8C00'], ['Purple', '#8764B8'], ['Red', '#E74856'], ['Yellow', '#E8C500']].map(([n, color]) => ({ name: `${n} category`, color: color! }));

export type Change = { folders?: boolean; accounts?: boolean; messages?: number[]; body?: number; calendar?: boolean; contacts?: boolean; tasks?: boolean };

export class MailStore {
  readonly dir: string;
  readonly vault: Vault;
  readonly db: Db;
  readonly content: ContentStore;
  readonly search: SearchIndex;
  /** Set by the owner to hear about changes and about new queued work. */
  onChange: (c: Change) => void = () => {};
  onOp: (accountId: string) => void = () => {};
  private undoStack: { label: string; run: () => void }[] = [];
  private profileFile: string;
  private settingsCache: T.Settings | null = null;

  constructor(dir: string, opts: { shardLimit?: number } = {}) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.profileFile = path.join(dir, 'profile.json');
    this.vault = new Vault(dir);
    this.db = this.vault.open();
    this.content = new ContentStore(path.join(dir, 'content'), this.vault.quarantineDir, opts.shardLimit);
    this.search = new SearchIndex(this.db, path.join(dir, 'search.db'));
    if (this.vault.restored) this.restoreProfile();
    this.ensureLocal();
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
  categories(): T.Category[] { return JSON.parse(this.kv('categories') ?? 'null') ?? DEFAULT_CATEGORIES; }
  setCategories(c: T.Category[]) { this.setKv('categories', JSON.stringify(c)); this.saveProfile(); }

  /** Accounts, folders and settings in a small readable file, so even total loss of the index doesn't mean setting up again. */
  saveProfile() {
    const all = (t: string) => this.db.all(`SELECT * FROM ${t}`);
    writeAtomic(this.profileFile, JSON.stringify({ version: 1, accounts: all('accounts'), rules: all('rules'), kv: this.db.all("SELECT * FROM kv WHERE key IN ('settings','categories')") }, null, 1));
  }
  private restoreProfile() {
    if (!existsSync(this.profileFile)) return;
    try {
      const p = JSON.parse(readFileSync(this.profileFile, 'utf8')) as { accounts: Row[]; rules: Row[]; kv: Row[] };
      this.db.tx(() => {
        for (const a of p.accounts) this.db.run('INSERT INTO accounts(id,kind,email,name,config,secret,position,removed) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET secret=excluded.secret, name=excluded.name, config=excluded.config', a.id, a.kind, a.email, a.name, a.config, a.secret, a.position, a.removed);
        for (const k of p.kv) this.setKv(k.key, k.value);
        // Folder ids don't survive a rebuild from nothing, so rules that move mail come back switched off.
        if (!this.db.get('SELECT 1 FROM rules')) for (const r of p.rules) this.db.run('INSERT INTO rules(id,name,enabled,position,stop,conditions,actions) VALUES(?,?,?,?,?,?,?)', r.id, r.name, /moveTo/.test(r.actions) ? 0 : r.enabled, r.position, r.stop, r.conditions, r.actions);
      });
    } catch (e) { this.vault.note('problem', `Account settings could not be read back (${(e as Error).message}).`); }
  }

  // ---- accounts ----------------------------------------------------------------------------------
  accounts(): Omit<T.Account, 'status'>[] {
    return this.db.all('SELECT id, kind, email, name, config, position FROM accounts WHERE removed=0 ORDER BY position, rowid').map(a => ({ id: a.id, kind: a.kind, email: a.email, name: a.name, config: JSON.parse(a.config), position: a.position }));
  }
  account(id: string) { const a = this.accounts().find(x => x.id === id); if (!a) throw new Error('That account no longer exists.'); return a; }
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
  /** Hidden at once, then cleared out in small steps so nothing freezes on a big mailbox. */
  async removeAccount(id: string) {
    this.db.run('UPDATE accounts SET removed=1, secret=NULL WHERE id=?', id);
    this.saveProfile();
    this.onChange({ accounts: true, folders: true });
    for (;;) {
      const rows = this.db.all<Row>('SELECT id, content_hash h, content_shard s FROM messages WHERE account_id=? LIMIT 1000', id);
      if (!rows.length) break;
      this.db.tx(() => { for (const r of rows) this.db.run('DELETE FROM messages WHERE id=?', r.id); });
      this.dropContent(rows.filter(r => r.h).map(r => ({ hash: r.h, shard: r.s })));
      await tick();
    }
    this.db.tx(() => { this.db.run('DELETE FROM accounts WHERE id=?', id); this.db.run('DELETE FROM departed WHERE account_id=?', id); });
    this.saveProfile();
    this.onChange({ calendar: true, contacts: true, tasks: true });
  }
  finishRemovals() { for (const a of this.db.all<{ id: string }>('SELECT id FROM accounts WHERE removed=1')) void this.removeAccount(a.id); }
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
    for (const [k, col] of [['remoteId', 'remote_id'], ['uidvalidity', 'uidvalidity'], ['modseq', 'modseq'], ['cursor', 'cursor'], ['complete', 'complete'], ['syncedAt', 'synced_at']] as const)
      if (s[k] !== undefined) this.db.run(`UPDATE folders SET ${col}=? WHERE id=?`, typeof s[k] === 'boolean' ? Number(s[k]) : s[k] as Param, id);
  }
  /** Make local folders match the server's list. Built-in folders created offline are matched up by role. */
  syncFolders(accountId: string, remote: RemoteFolder[]) {
    let changed = false;
    this.db.tx(() => {
      const mine = this.folders(accountId), byRemote = new Map(mine.filter(f => f.remoteId).map(f => [f.remoteId!, f])), ids = new Map<string, number>();
      const creating = this.db.all<Row>("SELECT payload FROM ops WHERE account_id=? AND kind IN ('folder-create','folder-rename')", accountId).map(o => JSON.parse(o.payload).folderId as number);
      for (const r of remote) {
        const position = r.role ? ORDER[r.role]! : 100 + (r.position ?? 0);
        const f = byRemote.get(r.remoteId) ?? (r.role ? mine.find(x => x.role === r.role && !x.remoteId) : undefined);
        if (f) {
          ids.set(r.remoteId, f.id);
          if (f.remoteId !== r.remoteId || (f.name !== r.name && !creating.includes(f.id)) || f.role !== r.role || f.position !== position) { this.db.run('UPDATE folders SET remote_id=?, name=?, role=?, position=? WHERE id=?', r.remoteId, creating.includes(f.id) ? f.name : r.name, r.role, position, f.id); changed = true; }
        } else { ids.set(r.remoteId, Number(this.db.run('INSERT INTO folders(account_id,name,role,remote_id,position) VALUES(?,?,?,?,?)', accountId, r.name, r.role, r.remoteId, position).lastInsertRowid)); changed = true; }
      }
      for (const r of remote) {
        const parent = r.parentRemoteId ? ids.get(r.parentRemoteId) ?? null : null, id = ids.get(r.remoteId)!;
        if (parent !== id && this.db.run('UPDATE folders SET parent_id=? WHERE id=? AND parent_id IS NOT ?', parent, id, parent).changes) changed = true;
      }
      const keep = new Set(remote.map(r => r.remoteId));
      for (const f of mine) if (f.remoteId && !keep.has(f.remoteId) && !creating.includes(f.id)) {
        // Anything the server never received stays: it moves to the Inbox rather than vanishing with the folder.
        this.db.run('UPDATE messages SET folder_id=? WHERE folder_id=? AND remote_id IS NULL', this.role(accountId, 'inbox').id, f.id);
        this.db.run('DELETE FROM folders WHERE id=?', f.id); changed = true;
      }
    });
    if (changed) this.onChange({ folders: true });
  }
  createFolder(accountId: string, parentId: number | null, name: string): FolderRec {
    name = name.trim();
    if (!name) throw new Error('Give the folder a name.');
    if (name.length > 200 || /[\u0000-\u001f]/.test(name)) throw new Error('That name can\'t be used for a folder.');
    if (this.db.get('SELECT 1 FROM folders WHERE account_id=? AND parent_id IS ? AND name=? COLLATE NOCASE', accountId, parentId, name)) throw new Error(`There is already a folder called ${name} here.`);
    const local = this.account(accountId).kind === 'local';
    const id = this.db.tx(() => {
      const id = Number(this.db.run('INSERT INTO folders(account_id,parent_id,name,position,complete) VALUES(?,?,?,100,1)', accountId, parentId, name).lastInsertRowid);
      if (!local) this.queue(accountId, 'folder-create', null, null, { folderId: id });
      return id;
    });
    this.onChange({ folders: true });
    return this.folder(id);
  }
  renameFolder(id: number, name: string) {
    const f = this.folder(id); name = name.trim();
    if (f.role) throw new Error('This folder is built in and can\'t be renamed.');
    if (!name) throw new Error('Give the folder a name.');
    this.db.tx(() => { this.db.run('UPDATE folders SET name=? WHERE id=?', name, id); this.queueRemote(f.accountId, 'folder-rename', null, f.remoteId, { folderId: id, name }); });
    this.onChange({ folders: true });
  }
  /** The folder's mail goes to Deleted Items, so this can be recovered from. */
  deleteFolder(id: number) {
    const f = this.folder(id);
    if (f.role) throw new Error('This folder is built in and can\'t be deleted.');
    const trash = this.role(f.accountId, 'trash');
    const tree = [id]; for (let i = 0; i < tree.length; i++) tree.push(...this.db.all<{ id: number }>('SELECT id FROM folders WHERE parent_id=?', tree[i]!).map(x => x.id));
    for (const fid of tree) for (const ids of chunk(this.db.all<{ id: number }>('SELECT id FROM messages WHERE folder_id=?', fid).map(m => m.id))) this.moveNow(ids, trash.id);
    this.db.tx(() => {
      for (const fid of tree.reverse()) { const x = this.folder(fid); this.db.run('DELETE FROM folders WHERE id=?', fid); this.queueRemote(x.accountId, 'folder-delete', null, x.remoteId, { remoteId: x.remoteId, name: x.name }); }
    });
    this.onChange({ folders: true });
  }
  setFavorite(id: number, on: boolean) { this.db.run('UPDATE folders SET favorite=? WHERE id=?', Number(on), id); this.onChange({ folders: true }); }

  // ---- reading lists -----------------------------------------------------------------------------
  private where(q: T.MessageQuery): { sql: string; params: Param[] } {
    const parts: string[] = [], params: Param[] = [];
    const inboxes = () => this.db.all<{ id: number }>("SELECT f.id FROM folders f JOIN accounts a ON a.id=f.account_id WHERE f.role='inbox' AND a.removed=0").map(f => f.id);
    if (q.search?.trim() && q.scope && q.scope !== 'folder') {
      if (q.scope === 'account' && q.folder !== 'inboxes') { parts.push('m.account_id=?'); params.push(this.folder(q.folder).accountId); }
      else parts.push('m.account_id IN (SELECT id FROM accounts WHERE removed=0)');
    } else if (q.folder === 'inboxes') { const ids = inboxes(); parts.push(`m.folder_id IN (${marks(ids.length)})`); params.push(...ids); }
    else { parts.push('m.folder_id=?'); params.push(q.folder); }
    if (q.filter === 'unread') parts.push('m.is_read=0');
    if (q.filter === 'flagged') parts.push('m.flag=1');
    if (q.filter === 'attachments') parts.push('m.has_attachments=1');
    if (q.filter === 'important') parts.push('m.importance=2');
    if (q.search?.trim()) {
      const s = parseSearch(q.search);
      if (s.fts) { parts.push('m.id IN (SELECT rowid FROM search.fts WHERE fts MATCH ?)'); params.push(s.fts); }
      parts.push(...s.where); params.push(...s.params);
    }
    return { sql: parts.join(' AND '), params };
  }
  private order(q: T.MessageQuery) {
    const d = q.desc ? 'DESC' : 'ASC';
    const by = { from: 'COALESCE(NULLIF(m.from_name,\'\'),m.from_addr) COLLATE NOCASE', subject: "ltrim(replace(replace(replace(lower(m.subject),'re:',''),'fw:',''),'fwd:',''))", size: 'm.size' };
    return q.sort === 'date' ? `m.received ${d}, m.id ${d}` : `${by[q.sort]} ${d}, m.received DESC, m.id DESC`;
  }
  layout(q: T.MessageQuery): T.ListLayout {
    const w = this.where(q);
    if (q.sort !== 'date') { const total = this.db.get<{ n: number }>(`SELECT COUNT(*) n FROM messages m WHERE ${w.sql}`, ...w.params)!.n; return { total, groups: total ? [{ key: 'all', label: '', count: total }] : [] }; }
    const b = dateGroups();
    if (q.filter === 'all' && !q.search?.trim() && q.folder !== 'inboxes') {
      // The whole folder's total is already kept, so only the recent groups need counting, however big the folder is.
      const { total } = this.folder(q.folder), n = (from: number, to: number) => this.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE folder_id=? AND received>=? AND received<?', q.folder as number, from, to)!.n;
      const recent = b.slice(0, -1).map((x, i) => ({ key: x.key, label: x.label, count: n(x.from, i ? b[i - 1]!.from : Number.MAX_SAFE_INTEGER) }));
      const groups = [...recent, { key: 'older', label: 'Older', count: total - recent.reduce((k, g) => k + g.count, 0) }].filter(g => g.count > 0);
      return { total, groups: q.desc ? groups : groups.reverse() };
    }
    const counts = new Map(this.db.all<{ g: number; n: number }>(`SELECT CASE ${b.slice(0, -1).map((x, i) => `WHEN m.received>=${x.from} THEN ${i}`).join(' ')} ELSE ${b.length - 1} END g, COUNT(*) n FROM messages m WHERE ${w.sql} GROUP BY g`, ...w.params).map(r => [r.g, r.n]));
    const groups = b.map((x, i) => ({ key: x.key, label: x.label, count: counts.get(i) ?? 0 })).filter(g => g.count);
    return { total: groups.reduce((n, g) => n + g.count, 0), groups: q.desc ? groups : groups.reverse() };
  }
  page(q: T.MessageQuery, offset: number, limit: number): T.MessageRow[] {
    const w = this.where(q);
    // Walk the narrow index to find the page, then fetch only those rows.
    return this.db.all(`SELECT ${ROW} FROM messages m WHERE m.id IN (SELECT m.id FROM messages m WHERE ${w.sql} ORDER BY ${this.order(q)} LIMIT ? OFFSET ?) ORDER BY ${this.order(q)}`, ...w.params, Math.min(limit, 1000), offset).map(toRow);
  }
  ids(q: T.MessageQuery, offset: number, limit: number): number[] {
    const w = this.where(q);
    return this.db.all<{ id: number }>(`SELECT m.id FROM messages m WHERE ${w.sql} ORDER BY ${this.order(q)} LIMIT ? OFFSET ?`, ...w.params, limit, offset).map(r => r.id);
  }
  locate(q: T.MessageQuery, id: number): number {
    const w = this.where(q), m = this.db.get<{ received: number }>(`SELECT m.received FROM messages m WHERE m.id=? AND ${w.sql}`, id, ...w.params);
    if (!m) return -1;
    if (q.sort !== 'date') return this.db.get<{ n: number }>(`SELECT n FROM (SELECT m.id, ROW_NUMBER() OVER (ORDER BY ${this.order(q)})-1 n FROM messages m WHERE ${w.sql}) WHERE id=?`, ...w.params, id)?.n ?? -1;
    const c = q.desc ? '>' : '<';
    return this.db.get<{ n: number }>(`SELECT COUNT(*) n FROM messages m WHERE ${w.sql} AND (m.received${c}? OR (m.received=? AND m.id${c}?))`, ...w.params, m.received, m.received, id)!.n;
  }
  message(id: number): MessageRec | null { const r = this.db.get(`SELECT ${REC} FROM messages m WHERE m.id=?`, id); return r ? toRec(r) : null; }
  messages(ids: number[]): MessageRec[] { return chunk(ids).flatMap(c => this.db.all(`SELECT ${REC} FROM messages m WHERE m.id IN (${marks(c.length)})`, ...c).map(toRec)); }
  recipients(id: number): Recipients { return { to: [], cc: [], bcc: [], replyTo: [], ...JSON.parse(this.db.get<{ recipients: string }>('SELECT recipients FROM messages WHERE id=?', id)?.recipients ?? '{}') }; }
  related(id: number): T.MessageRow[] {
    const m = this.db.get<Row>('SELECT account_id, thread_key FROM messages WHERE id=?', id);
    return m?.thread_key ? this.db.all(`SELECT ${ROW} FROM messages m WHERE m.account_id=? AND m.thread_key=? ORDER BY m.received DESC LIMIT 200`, m.account_id, m.thread_key).map(toRow) : [];
  }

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
    const f = this.folder(folderId), added: number[] = [];
    this.db.tx(() => {
      for (const m of items) {
        // Moved or deleted here moments ago and the server hasn't caught up: don't bring it back.
        if (this.db.get("SELECT 1 FROM ops WHERE account_id=? AND remote_key=? AND kind IN ('move','delete','draft-delete')", f.accountId, m.remoteId)) continue;
        let id = this.db.get<{ id: number }>('SELECT id FROM messages WHERE account_id=? AND remote_id=?', f.accountId, m.remoteId)?.id;
        // Something this computer filed here before the server gave it an id.
        id ??= m.messageId ? this.db.get<{ id: number }>('SELECT id FROM messages WHERE folder_id=? AND remote_id IS NULL AND message_id=? AND id NOT IN (SELECT message_id FROM outbox)', folderId, m.messageId)?.id : undefined;
        const rec: Recipients = { to: m.to, cc: m.cc ?? [], bcc: m.bcc ?? [], replyTo: m.replyTo ?? [] };
        if (id !== undefined) {
          if (this.db.get('SELECT 1 FROM ops WHERE message_id=?', id)) { this.db.run('UPDATE messages SET remote_id=COALESCE(remote_id,?), uid=COALESCE(uid,?) WHERE id=?', m.remoteId, m.uid ?? null, id); continue; }
          this.db.run(`UPDATE messages SET folder_id=?, remote_id=?, uid=?, message_id=COALESCE(?,message_id), subject=?, from_name=?, from_addr=?, to_text=?, recipients=?, received=?, size=?,
            preview=CASE WHEN ?='' THEN preview ELSE ? END, is_read=?, flag=?, is_answered=MAX(is_answered,?), is_forwarded=MAX(is_forwarded,?), is_draft=?, importance=?, has_attachments=?, categories=COALESCE(?,categories) WHERE id=?`,
            folderId, m.remoteId, m.uid ?? null, m.messageId ?? null, m.subject, m.from.name, m.from.address, names(m.to), JSON.stringify(rec), m.received, m.size, m.preview ?? '', m.preview ?? '',
            Number(m.isRead), m.flag, Number(m.isAnswered ?? 0), Number(m.isForwarded ?? 0), Number(m.isDraft ?? 0), m.importance ?? 1, Number(m.hasAttachments), m.categories ? JSON.stringify(m.categories) : null, id);
          // A draft edited elsewhere has new content behind the same id.
          if (m.isDraft) this.db.run('UPDATE messages SET body_state=0, index_state=0 WHERE id=? AND NOT EXISTS(SELECT 1 FROM drafts WHERE message_id=?)', id, id);
          continue;
        }
        const gone = this.db.get<Row>('SELECT content_hash h, content_shard s FROM departed WHERE account_id=? AND remote_id=?', f.accountId, m.remoteId);
        added.push(this.insert(f.accountId, folderId, { ...m, content: gone?.h ? { hash: gone.h, shard: gone.s } : null }));
        if (gone) this.db.run('DELETE FROM departed WHERE account_id=? AND remote_id=?', f.accountId, m.remoteId);
        if (f.role === 'sent') for (const a of [...rec.to, ...rec.cc]) this.remember(a, m.received);
      }
    });
    if (items.length) this.onChange({ messages: [folderId], folders: true });
    return added;
  }
  /** Insert a message row. For local mail (imports, drafts, sent copies) as well as synced mail. */
  insert(accountId: string, folderId: number, m: Omit<RemoteMessage, 'remoteId'> & { remoteId?: string | null; content?: Stored | null }): number {
    const thread = m.references?.[0] ?? m.inReplyTo ?? m.messageId ?? null;
    const rec: Recipients = { to: m.to, cc: m.cc ?? [], bcc: m.bcc ?? [], replyTo: m.replyTo ?? [] };
    return Number(this.db.run(`INSERT INTO messages(account_id,folder_id,remote_id,uid,message_id,thread_key,subject,from_name,from_addr,to_text,recipients,received,size,preview,is_read,flag,is_answered,is_forwarded,is_draft,importance,has_attachments,categories,content_hash,content_shard,body_state)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, accountId, folderId, m.remoteId ?? null, m.uid ?? null, m.messageId ?? null, thread, m.subject, m.from.name, m.from.address, names(m.to), JSON.stringify(rec),
      m.received, m.size, (m.preview ?? '').slice(0, 300), Number(m.isRead), m.flag, Number(m.isAnswered ?? 0), Number(m.isForwarded ?? 0), Number(m.isDraft ?? 0), m.importance ?? 1, Number(m.hasAttachments),
      JSON.stringify(m.categories ?? []), m.content?.hash ?? null, m.content?.shard ?? null, m.content ? 1 : 0).lastInsertRowid);
  }
  /** Read/flag changes made on another device. */
  updateStates(accountId: string, items: RemoteState[]) {
    const touched = new Set<number>();
    this.db.tx(() => {
      for (const s of items) {
        const m = this.db.get<Row>('SELECT id, folder_id, is_read, flag, is_answered, is_forwarded, importance, categories FROM messages WHERE account_id=? AND remote_id=?', accountId, s.remoteId);
        if (!m || this.db.get('SELECT 1 FROM ops WHERE message_id=?', m.id)) continue;
        const next = [Number(s.isRead ?? m.is_read), s.flag ?? m.flag, Number(s.isAnswered ?? m.is_answered), Number(s.isForwarded ?? m.is_forwarded), s.importance ?? m.importance, s.categories ? JSON.stringify(s.categories) : m.categories];
        if ([m.is_read, m.flag, m.is_answered, m.is_forwarded, m.importance, m.categories].every((v, i) => v === next[i])) continue;
        this.db.run('UPDATE messages SET is_read=?, flag=?, is_answered=?, is_forwarded=?, importance=?, categories=? WHERE id=?', ...next as Param[], m.id);
        touched.add(m.folder_id);
      }
    });
    if (touched.size) this.onChange({ messages: [...touched], folders: true });
  }
  /** Gone from this folder on the server. If it moved, its content is kept for when it turns up again. */
  removeRemote(folderId: number, remoteIds: string[]) {
    const f = this.folder(folderId); let n = 0;
    this.db.tx(() => {
      for (const rid of remoteIds) {
        const m = this.db.get<Row>('SELECT id, folder_id, content_hash, content_shard FROM messages WHERE account_id=? AND remote_id=?', f.accountId, rid);
        if (!m || m.folder_id !== folderId || this.db.get('SELECT 1 FROM ops WHERE message_id=?', m.id)) continue;
        this.db.run('INSERT OR REPLACE INTO departed VALUES(?,?,?,?,?)', f.accountId, rid, m.content_hash, m.content_shard, Date.now());
        this.db.run('DELETE FROM messages WHERE id=?', m.id); n++;
      }
    });
    if (n) this.onChange({ messages: [folderId], folders: true });
  }
  /** All server ids known in a folder. IMAP callers use the uid. */
  remoteIds(folderId: number): { remoteId: string; uid: number | null; isRead: boolean; flag: number }[] {
    return this.db.all<Row>('SELECT remote_id, uid, is_read, flag FROM messages WHERE folder_id=? AND remote_id IS NOT NULL', folderId).map(r => ({ remoteId: r.remote_id, uid: r.uid, isRead: !!r.is_read, flag: r.flag }));
  }
  maxUid(folderId: number): number { return this.db.get<{ n: number | null }>('SELECT MAX(uid) n FROM messages WHERE folder_id=? AND uid IS NOT NULL', folderId)!.n ?? 0; }
  /** The server renumbered this folder. Forget the numbers but keep the mail; it is matched up again by Message-ID. */
  forgetRemoteIds(folderId: number) { this.db.run('UPDATE messages SET remote_id=NULL, uid=NULL WHERE folder_id=?', folderId); }
  /** After re-matching, drop leftovers the server no longer has. Never touches drafts, unsent mail or queued changes. */
  dropUnmatched(folderId: number) {
    this.db.run('DELETE FROM messages WHERE folder_id=? AND remote_id IS NULL AND id NOT IN (SELECT message_id FROM ops WHERE message_id IS NOT NULL) AND id NOT IN (SELECT message_id FROM outbox) AND id NOT IN (SELECT message_id FROM drafts)', folderId);
    this.onChange({ messages: [folderId], folders: true });
  }
  setRemoteId(messageId: number, remoteId: string | null, uid: number | null = null) { this.db.run('UPDATE messages SET remote_id=?, uid=? WHERE id=?', remoteId, uid, messageId); }

  // ---- content ----------------------------------------------------------------------------------
  /** Next messages to download, newest first. */
  wanted(accountId: string, limit = 25): MessageRec[] {
    return this.db.all(`SELECT ${REC} FROM messages m WHERE m.account_id=? AND m.body_state=0 AND m.remote_id IS NOT NULL AND m.body_retry<? ORDER BY m.received DESC LIMIT ?`, accountId, Date.now(), limit).map(toRec);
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
  private origin(m: Row): Origin { const f = this.db.get<Row>('SELECT name, role, remote_id FROM folders WHERE id=?', m.folder_id)!; return { account: m.account_id, folder: f.remote_id ?? f.name, path: f.remote_id ? undefined : this.folderPath(m.folder_id), role: f.role, remoteId: m.remote_id, uid: m.uid, received: m.received, isRead: !!m.is_read, flag: m.flag }; }
  /** Content first, then the reference to it. A crash between the two leaves an unused copy, never a broken message. */
  saveBodies(items: { id: number; raw: Uint8Array }[]) {
    const rows = items.map(i => ({ ...i, m: this.db.get<Row>('SELECT * FROM messages WHERE id=?', i.id) })).filter(i => i.m) as { id: number; raw: Uint8Array; m: Row }[];
    if (!rows.length) return;
    const refs = this.content.put(rows.map(r => ({ raw: r.raw, origin: this.origin(r.m) })));
    this.db.tx(() => rows.forEach((r, i) => this.db.run('UPDATE messages SET content_hash=?, content_shard=?, body_state=1, body_error=NULL, index_state=0, size=MAX(size,?) WHERE id=?', refs[i]!.hash, refs[i]!.shard, r.raw.length, r.id)));
    for (const r of rows) this.onChange({ body: r.id });
  }
  /** retryIn: try again after that many ms. Leave out when trying again can't help. */
  bodyFailed(id: number, error: string, retryIn?: number) {
    this.db.run('UPDATE messages SET body_state=?, body_error=?, body_retry=? WHERE id=?', retryIn === undefined ? 2 : 0, error, Date.now() + (retryIn ?? 0), id);
    this.onChange({ body: id });
  }
  setDerived(id: number, d: { preview?: string; hasAttachments?: boolean }) {
    this.db.run('UPDATE messages SET preview=CASE WHEN preview=\'\' THEN ? ELSE preview END, has_attachments=? WHERE id=?', d.preview ?? '', Number(d.hasAttachments ?? 0), id);
  }
  /** Raw message source, or null if it isn't on this computer yet. Damaged content is set aside and downloaded again. */
  raw(id: number): Buffer | null {
    const m = this.message(id);
    if (!m?.content || m.bodyState !== 1) return null;
    try { return this.content.get(m.content); }
    catch (e) { if (!(e instanceof ContentDamaged)) throw e; void this.repairContent(e.shard); return null; }
  }
  private repairing = new Map<number, Promise<void>>();
  repairContent(shard: number): Promise<void> {
    let p = this.repairing.get(shard);
    if (!p) {
      p = (async () => {
        const saved = await this.content.repair(shard);
        const lost: Row[] = [];
        this.db.tx(() => {
          for (const m of this.db.all<Row>('SELECT m.id, m.content_hash h, a.kind, m.remote_id FROM messages m JOIN accounts a ON a.id=m.account_id WHERE m.content_shard=?', shard)) {
            const to = saved.get(m.h);
            if (to !== undefined) this.db.run('UPDATE messages SET content_shard=? WHERE id=?', to, m.id);
            else { lost.push(m); this.db.run('UPDATE messages SET content_hash=NULL, content_shard=NULL, body_state=?, body_error=?, body_retry=0 WHERE id=?', m.remote_id ? 0 : 2, m.remote_id ? null : 'This message was stored only on this computer and its file was damaged.', m.id); }
          }
          for (const d of this.db.all<Row>('SELECT id, content_hash h FROM draft_files WHERE content_shard=?', shard)) if (saved.has(d.h)) this.db.run('UPDATE draft_files SET content_shard=? WHERE id=?', saved.get(d.h)!, d.id);
        });
        const again = lost.filter(l => l.remote_id).length, gone = lost.length - again;
        this.vault.note('repair', `Mail file ${shard} was damaged. ${saved.size.toLocaleString()} items were recovered from it${again ? `, ${again.toLocaleString()} will be downloaded again` : ''}${gone ? `, and ${gone.toLocaleString()} that existed only on this computer could not be read` : ''}.`);
        for (const l of lost) this.onChange({ body: l.id });
        for (const a of this.accounts()) this.onOp(a.id);
      })().finally(() => this.repairing.delete(shard));
      this.repairing.set(shard, p);
    }
    return p;
  }
  /** Remove content nothing refers to any more. */
  dropContent(refs: Stored[]) {
    const free = refs.filter(r => !this.db.get('SELECT 1 FROM messages WHERE content_hash=? UNION ALL SELECT 1 FROM draft_files WHERE content_hash=? UNION ALL SELECT 1 FROM departed WHERE content_hash=?', r.hash, r.hash, r.hash));
    if (free.length) this.content.remove(free);
  }
  /** Clear out content left behind by deletions more than a week ago. */
  async tidy() {
    const old = Date.now() - 7 * 86_400_000;
    this.db.run('DELETE FROM departed WHERE at<?', old);
    for (const n of this.content.list()) for await (const page of this.content.walk(n)) this.dropContent(page.filter(b => b.stored < old).map(b => ({ hash: b.hash, shard: n })));
  }
  /** After restoring an older index or starting a new one: put back every stored message the index doesn't know. */
  async reconcile(parse: (raw: Buffer) => Promise<Omit<RemoteMessage, 'remoteId' | 'isRead' | 'flag' | 'received'>>): Promise<number> {
    let found = 0;
    for (const n of this.content.list()) {
      try {
        for await (const page of this.content.walk(n)) for (const b of page) {
          if (b.origin.kind === 'file' || this.db.get('SELECT 1 FROM messages WHERE content_hash=?', b.hash)) continue;
          if (!this.db.get('SELECT 1 FROM accounts WHERE id=? AND removed=0', b.origin.account)) continue;
          const ref = { hash: b.hash, shard: n };
          let raw: Buffer; try { raw = this.content.get(ref); } catch { continue; }
          const p = await parse(raw).catch(() => null);
          if (!p) continue;
          const o = b.origin, have = o.remoteId && this.db.get<{ id: number }>('SELECT id FROM messages WHERE account_id=? AND remote_id=?', o.account, o.remoteId);
          if (have) { this.db.run('UPDATE messages SET content_hash=?, content_shard=?, body_state=1 WHERE id=? AND content_hash IS NULL', b.hash, n, have.id); continue; }
          const local = this.db.get<{ kind: string }>('SELECT kind FROM accounts WHERE id=?', o.account)!.kind === 'local';
          let folder = local && o.path?.length ? this.folderAt(o.account, o.path) : this.db.get<{ id: number }>('SELECT id FROM folders WHERE account_id=? AND (remote_id=? OR (role IS NOT NULL AND role=?) OR (remote_id IS NULL AND name=?)) LIMIT 1', o.account, o.folder, o.role, o.folder)?.id;
          folder ??= Number(this.db.run('INSERT INTO folders(account_id,name,remote_id,position,complete) VALUES(?,?,?,100,?)', o.account, o.folder.split(/[/.]/).at(-1)!, local ? null : o.folder, Number(local)).lastInsertRowid);
          // IMAP numbers include the folder's old local id, so only trust ones from providers with lasting ids.
          this.insert(o.account, folder, { ...p, remoteId: local || /^\d+:\d+$/.test(o.remoteId ?? '') ? null : o.remoteId, received: o.received, isRead: o.isRead, flag: o.flag as T.FlagState, content: ref });
          found++;
        }
      } catch (e) { this.vault.note('problem', `Mail file ${n} could not be read during recovery (${(e as Error).message}).`); await this.repairContent(n); }
    }
    this.vault.restored = false;
    if (found) this.vault.note('repair', `Put back ${found.toLocaleString()} stored messages that were missing from the index.`);
    this.onChange({ folders: true, accounts: true, messages: this.folders().map(f => f.id) });
    return found;
  }

  // ---- things people do ---------------------------------------------------------------------------
  queue(accountId: string, kind: OpKind, messageId: number | null, remoteKey: string | null, payload: Row = {}) {
    this.db.run('INSERT INTO ops(account_id,kind,message_id,remote_key,payload,created) VALUES(?,?,?,?,?,?)', accountId, kind, messageId, remoteKey, JSON.stringify(payload), Date.now());
    queueMicrotask(() => this.onOp(accountId));
  }
  private queueRemote(accountId: string, kind: OpKind, messageId: number | null, remoteKey: string | null, payload: Row = {}) {
    if (this.db.get<{ kind: string }>('SELECT kind FROM accounts WHERE id=?', accountId)?.kind !== 'local') this.queue(accountId, kind, messageId, remoteKey, payload);
  }
  private pushUndo(label: string, run: () => void) { this.undoStack = [...this.undoStack.slice(-19), { label, run }]; }
  undo(): string | null { const u = this.undoStack.pop(); if (!u) return null; const keep = this.undoStack; u.run(); this.undoStack = keep; return u.label; }
  private changed(ms: { folderId: number }[], extra: number[] = []) { this.onChange({ messages: [...new Set([...ms.map(m => m.folderId), ...extra])], folders: true }); }

  setRead(ids: number[], read: boolean, undoable = true) {
    const ms = this.messages(ids).filter(m => m.isRead !== read);
    if (!ms.length) return;
    this.db.tx(() => { for (const m of ms) { this.db.run('UPDATE messages SET is_read=? WHERE id=?', Number(read), m.id); this.queueRemote(m.accountId, 'read', m.id, null, { value: read }); } });
    if (undoable) this.pushUndo(read ? 'Marked as read' : 'Marked as unread', () => this.setRead(ms.map(m => m.id), !read));
    this.changed(ms);
  }
  setFlag(ids: number[], flag: T.FlagState) {
    const ms = this.messages(ids).filter(m => m.flag !== flag);
    if (!ms.length) return;
    this.db.tx(() => { for (const m of ms) { this.db.run('UPDATE messages SET flag=? WHERE id=?', flag, m.id); this.queueRemote(m.accountId, 'flag', m.id, null, { value: flag }); } });
    this.pushUndo(flag === 1 ? 'Flagged' : flag === 2 ? 'Marked complete' : 'Flag cleared', () => { for (const f of [0, 1, 2] as const) this.setFlag(ms.filter(m => m.flag === f).map(m => m.id), f); });
    this.changed(ms); this.onChange({ tasks: true });
  }
  setCategoriesOf(ids: number[], categories: string[]) {
    const ms = this.messages(ids), value = [...new Set(categories)];
    this.db.tx(() => { for (const m of ms) { this.db.run('UPDATE messages SET categories=? WHERE id=?', JSON.stringify(value), m.id); this.queueRemote(m.accountId, 'categories', m.id, null, { value }); } });
    this.changed(ms);
  }
  setAnswered(id: number, how: 'answered' | 'forwarded') {
    const m = this.message(id); if (!m) return;
    this.db.tx(() => { this.db.run(`UPDATE messages SET ${how === 'answered' ? 'is_answered' : 'is_forwarded'}=1 WHERE id=?`, id); this.queueRemote(m.accountId, 'answered', id, null, { how }); });
    this.changed([m]);
  }
  move(ids: number[], folderId: number, label = 'Moved') {
    const ms = this.messages(ids).filter(m => m.folderId !== folderId);
    if (!ms.length) return;
    this.moveNow(ms.map(m => m.id), folderId);
    const back = Map.groupBy(ms, m => m.folderId);
    this.pushUndo(`${label} ${ms.length === 1 ? '1 message' : `${ms.length.toLocaleString()} messages`}`, () => { for (const [f, g] of back) this.moveNow(g.map(m => m.id), f); });
  }
  private moveNow(ids: number[], folderId: number) {
    const to = this.folder(folderId), ms = this.messages(ids).filter(m => m.folderId !== folderId);
    const away = ms.filter(m => m.accountId !== to.accountId);
    if (away.some(m => !m.content)) throw new Error('Some of these messages are still downloading. Try again in a moment.');
    this.db.tx(() => {
      for (const m of ms) {
        if (this.db.get('SELECT 1 FROM outbox WHERE message_id=?', m.id)) throw new Error('This message is waiting to be sent. Cancel sending first.');
        if (m.accountId === to.accountId) {
          // IMAP numbers belong to the folder, so a moved message has none until the server assigns one. Graph ids last.
          const imap = m.uid !== null;
          this.db.run(`UPDATE messages SET folder_id=?${imap ? ', remote_id=NULL, uid=NULL' : ''} WHERE id=?`, folderId, m.id);
          this.queueRemote(m.accountId, 'move', m.id, m.remoteId, { from: m.folderId, fromRemote: this.folder(m.folderId).remoteId, to: folderId, uid: m.uid });
        } else {
          // Between accounts: copy over, and leave the original in its own Deleted Items until the person empties it.
          const src = this.db.get<Row>('SELECT * FROM messages WHERE id=?', m.id)!, trash = this.role(m.accountId, 'trash');
          const cols = Object.keys(src).filter(k => !['id', 'account_id', 'folder_id', 'remote_id', 'uid', 'index_state'].includes(k));
          const id = Number(this.db.run(`INSERT INTO messages(account_id,folder_id,${cols.join(',')}) VALUES(?,?,${marks(cols.length)})`, to.accountId, folderId, ...cols.map(c => src[c] as Param)).lastInsertRowid);
          this.queueRemote(to.accountId, 'append', id, null, { to: folderId });
          if (m.folderId !== trash.id) { this.db.run(`UPDATE messages SET folder_id=?${m.uid !== null ? ', remote_id=NULL, uid=NULL' : ''} WHERE id=?`, trash.id, m.id); this.queueRemote(m.accountId, 'move', m.id, m.remoteId, { from: m.folderId, fromRemote: this.folder(m.folderId).remoteId, to: trash.id, uid: m.uid }); }
        }
      }
    });
    for (const m of ms) if (m.content && m.accountId === to.accountId && this.db.get<{ kind: string }>('SELECT kind FROM accounts WHERE id=?', m.accountId)!.kind === 'local') this.relabel(m.id);
    this.changed(ms, [folderId, ...away.map(m => this.role(m.accountId, 'trash').id)]);
  }
  /** Keep the label on local-only content current, so a rebuild would put it back in the right folder. */
  private relabel(id: number) { const m = this.db.get<Row>('SELECT * FROM messages WHERE id=?', id); if (m?.content_hash) try { this.content.setOrigin({ hash: m.content_hash, shard: m.content_shard }, this.origin(m)); } catch { /* repaired on next read */ } }

  /** To Deleted Items; for good if asked, or if already there. */
  remove(ids: number[], permanent = false) {
    const ms = this.messages(ids), role = new Map(ms.map(m => [m.folderId, this.folder(m.folderId).role]));
    const forever = ms.filter(m => permanent || role.get(m.folderId) === 'trash' || this.db.get('SELECT 1 FROM outbox WHERE message_id=?', m.id));
    for (const [acct, g] of Map.groupBy(ms.filter(m => !forever.includes(m)), m => m.accountId)) this.move(g.map(m => m.id), this.role(acct, 'trash').id, 'Deleted');
    this.destroy(forever);
  }
  private destroy(ms: MessageRec[]) {
    if (!ms.length) return;
    this.db.tx(() => { for (const m of ms) {
      // A queued move still knows where the server's copy is, so its follow-up delete can find it.
      const moving = this.db.get<Row>("SELECT 1 FROM ops WHERE message_id=? AND kind IN ('move','append','draft')", m.id);
      if (m.remoteId || moving) this.queueRemote(m.accountId, 'delete', m.id, m.remoteId, { from: m.folderId, fromRemote: this.folder(m.folderId).remoteId, uid: m.uid, messageIdHeader: m.messageId });
      this.db.run('DELETE FROM messages WHERE id=?', m.id);
    } });
    this.dropContent(ms.filter(m => m.content).map(m => m.content!));
    this.changed(ms); this.onChange({ tasks: true });
  }
  emptyFolder(id: number) {
    for (const ids of chunk(this.db.all<{ id: number }>('SELECT id FROM messages WHERE folder_id=?', id).map(m => m.id))) this.destroy(this.messages(ids));
  }
  archive(ids: number[]) { for (const [acct, g] of Map.groupBy(this.messages(ids), m => m.accountId)) this.move(g.map(m => m.id), this.role(acct, 'archive').id, 'Archived'); }
  junk(ids: number[], junk: boolean) { for (const [acct, g] of Map.groupBy(this.messages(ids), m => m.accountId)) this.move(g.map(m => m.id), this.role(acct, junk ? 'junk' : 'inbox').id, junk ? 'Moved to Junk' : 'Moved to Inbox'); }
  markAllRead(folderId: number) { for (const ids of chunk(this.db.all<{ id: number }>('SELECT id FROM messages WHERE folder_id=? AND is_read=0', folderId).map(m => m.id))) this.setRead(ids, true, false); }

  // ---- queue of changes for the server ------------------------------------------------------------
  nextOp(accountId: string): Op | null {
    // Strictly in order per account: a later change may depend on an earlier one.
    const o = this.db.get<Row>('SELECT * FROM ops WHERE account_id=? ORDER BY id LIMIT 1', accountId);
    return o && o.next_at <= Date.now() ? { id: o.id, accountId: o.account_id, kind: o.kind, messageId: o.message_id, remoteKey: o.remote_key, payload: JSON.parse(o.payload), attempts: o.attempts, created: o.created } : null;
  }
  pendingOps(accountId: string): number { return this.db.get<{ n: number }>('SELECT COUNT(*) n FROM ops WHERE account_id=?', accountId)!.n; }
  opDone(id: number) { this.db.run('DELETE FROM ops WHERE id=?', id); }
  opRetry(id: number, error: string, inMs: number) { this.db.run('UPDATE ops SET attempts=attempts+1, error=?, next_at=? WHERE id=?', error, Date.now() + inMs, id); }

  /** The server refused a move, so put the message back where it still is. Returns false if more changes depend on it. */
  undoMove(op: Op): boolean {
    const m = op.messageId === null ? null : this.message(op.messageId);
    if (!m || m.folderId !== op.payload.to || this.db.get('SELECT 1 FROM ops WHERE message_id=? AND id>?', m.id, op.id) || !this.db.get('SELECT 1 FROM folders WHERE id=?', op.payload.from)) return false;
    // If a sync already re-listed the original, this copy is the spare.
    if (op.remoteKey && this.db.get('SELECT 1 FROM messages WHERE account_id=? AND remote_id=? AND id<>?', m.accountId, op.remoteKey, m.id)) this.db.run('DELETE FROM messages WHERE id=?', m.id);
    else this.db.run('UPDATE messages SET folder_id=?, remote_id=?, uid=? WHERE id=?', op.payload.from, op.remoteKey, op.payload.uid ?? null, m.id);
    this.changed([m], [op.payload.from]);
    return true;
  }

  // ---- people recently written to ----------------------------------------------------------------
  remember(a: T.Address, at = Date.now()) {
    if (!a.address.includes('@')) return;
    this.db.run('INSERT INTO recents VALUES(?,?,1,?) ON CONFLICT(address) DO UPDATE SET uses=uses+1, last=MAX(last,excluded.last), name=CASE WHEN excluded.name<>\'\' THEN excluded.name ELSE name END', a.address.toLowerCase(), a.name === a.address ? '' : a.name, at);
  }

  // ---- upkeep --------------------------------------------------------------------------------------
  async backup(verify: Verify) { return this.vault.backup(this.db, verify); }
  stats() {
    const g = this.db.get<Row>('SELECT COUNT(*) n, SUM(body_state=1) b, SUM(index_state>0) i FROM messages')!, size = (f: string) => { try { return statSync(f).size; } catch { return 0; } };
    return { messages: g.n as number, bodies: (g.b ?? 0) as number, indexed: (g.i ?? 0) as number, indexBytes: this.db.bytes(), searchBytes: size(this.search.file) };
  }
  close() {
    this.content.close();
    this.db.exec('PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE)');
    this.db.close();
    this.vault.closed();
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
