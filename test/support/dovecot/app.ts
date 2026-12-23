import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ImapFlow } from 'imapflow';
import { ImapProvider, type ImapOptions } from '../../../src/engine/sync/imap.ts';
import { MailError, type Context } from '../../../src/engine/provider.ts';
import { MailStore, type FolderRec } from '../../../src/engine/store/mailstore.ts';
import { password, type Dovecot } from './server.ts';

export const until = async (what: string, f: () => unknown, ms = 15_000) => { const end = Date.now() + ms; while (!await f()) { if (Date.now() > end) throw new Error(`Timed out waiting until ${what}`); await new Promise(r => setTimeout(r, 20)); } };
let users = 0;
export const newUser = () => `user${++users}`;
const FAST: ImapOptions = { retryMs: [20, 50, 100, 200], pollMs: 150, settleMs: 300 };

/** Outlookout's store and IMAP connection for one mailbox, with the part of the manager that replays changes. */
export class App {
  dir = mkdtempSync(path.join(tmpdir(), 'outlookout-imap-'));
  store!: MailStore; id!: string; provider!: ImapProvider; stop!: AbortController;
  arrived: { ids: number[]; folder: string; first: boolean }[] = []; progress: string[] = []; refused: string[] = [];
  onBreathe: () => unknown = () => {};
  secret = { password };
  readonly server: Dovecot; readonly user: string; options: ImapOptions;
  constructor(server: Dovecot, user: string, options: ImapOptions = {}) { this.server = server; this.user = user; this.options = { ...FAST, tlsOptions: server.tls, ...options }; this.open(); }
  open() {
    this.store = new MailStore(this.dir); this.stop = new AbortController();
    this.id = this.store.accounts().find(x => x.kind === 'imap')?.id ?? this.store.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config: { imap: this.server.config(this.user) }, secret: '{}' });
    const ctx: Context = {
      store: this.store, accountId: this.id, signal: this.stop.signal, secret: async () => this.secret, saveSecret: async () => {},
      status: s => { if (s.progress) this.progress.push(`${s.progress.done}/${s.progress.total}`); },
      arrived: (ids, folder, first) => { this.arrived.push({ ids, folder: folder.name, first }); },
      breathe: async () => { if (this.stop.signal.aborted) throw new MailError('offline', 'Stopping'); await this.onBreathe(); await this.flush(); },
    };
    this.provider = new ImapProvider(ctx, this.options);
  }
  async close() { this.stop.abort(); await this.provider.close(); this.store.close(); }
  /** As if the program was killed and started again. */
  async reopen() { await this.close(); await new Promise(r => setTimeout(r, 300)); this.open(); }
  async sync(quick = false) { await this.flush(); await this.provider.sync(quick); }
  /** Send queued changes the way the manager does. */
  async flush() {
    for (let op = this.store.nextOp(this.id); op; op = this.store.nextOp(this.id)) {
      try { await this.provider.execute(op); this.store.opDone(op.id); }
      catch (e) {
        if ((e as MailError).kind === 'gone') { this.store.opDone(op.id); continue; }
        if ((e as MailError).kind === 'rejected' && op.kind === 'move') { this.refused.push((e as Error).message); this.store.undoMove(op); this.store.opDone(op.id); continue; }
        if ((e as MailError).kind === 'retry') { this.store.opRetry(op.id, String(e), 0); return; }
        throw e;
      }
    }
  }
  role(r: Parameters<MailStore['role']>[1]) { return this.store.role(this.id, r); }
  folder(name: string): FolderRec { const f = this.store.folders(this.id).find(x => x.name === name || x.role === name.toLowerCase()); assert.ok(f, `no folder ${name}`); return f; }
  rows(folder: string) { return this.store.db.all<{ id: number; uid: number | null; subject: string; is_read: number; flag: number; is_answered: number; is_forwarded: number; categories: string; received: number; message_id: string | null; remote_id: string | null; importance: number; has_attachments: number; from_name: string; preview: string }>('SELECT * FROM messages WHERE folder_id=? ORDER BY uid, id', this.folder(folder).id); }
  find(folder: string, subject: string) { const r = this.rows(folder).filter(x => x.subject === subject); assert.equal(r.length, 1, `${r.length} messages called "${subject}" in ${folder}`); return r[0]!; }
  subjects(folder: string) { return this.rows(folder).map(r => r.subject); }
}
type Test = { after(fn: () => unknown): void };
export function app(t: Test, server: Dovecot, user: string, options?: ImapOptions): App {
  const a = new App(server, user, options);
  t.after(async () => { await a.close(); rmSync(a.dir, { recursive: true, force: true }); });
  return a;
}

/** What's really on the server: every message in every folder, leaving out those marked as deleted. */
export async function truth(c: ImapFlow): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const l of await c.list()) {
    if (l.flags.has('\\Noselect') || l.flags.has('\\NonExistent')) continue;
    const box = await c.mailboxOpen(l.path, { readOnly: true }), list: string[] = [];
    if (box.exists) for await (const m of c.fetch('1:*', { uid: true, flags: true, envelope: true })) if (!m.flags!.has('\\Deleted')) list.push(`${m.uid} ${m.envelope!.subject} ${m.flags!.has('\\Seen') ? 'read' : 'unread'}${m.flags!.has('\\Flagged') ? ' flagged' : ''}`);
    out[l.path] = list.sort();
  }
  await c.mailboxClose();
  return out;
}
/** Everything here matches everything there: nothing lost, doubled or out of date. */
export async function matches(a: App, c: ImapFlow) {
  const real = await truth(c), here: Record<string, string[]> = {};
  for (const f of a.store.folders(a.id)) {
    const list = a.store.db.all<{ uid: number; subject: string; is_read: number; flag: number }>('SELECT uid, subject, is_read, flag FROM messages WHERE folder_id=?', f.id).map(m => `${m.uid} ${m.subject} ${m.is_read ? 'read' : 'unread'}${m.flag === 1 ? ' flagged' : ''}`).sort();
    if (f.remoteId && real[f.remoteId]) here[f.remoteId] = list; else assert.deepEqual(list, [], `mail in ${f.name}, which isn't on the server`);
  }
  assert.deepEqual(here, real);
}
