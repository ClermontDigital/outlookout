import path from 'node:path';
import { isStorage, trouble } from '../store/db.ts';
import type { MailStore } from '../store/mailstore.ts';
import { saveBatch, type Meta } from './save.ts';

export interface Run { signal: AbortSignal; /** label only when it changes */ progress(done: number, total: number | null, label?: string): void }
export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
export const list = (parts: string[]) => parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
export const breathe = () => new Promise<void>(done => setImmediate(done));
const safe = (name: string) => name.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 200).trim() || 'Unnamed';

/** Outlookout's own files got in the way, not the file being imported. The job has to stop: going on would lose mail and call it unreadable. */
export class StoreTrouble extends Error { constructor(e: unknown) { super(trouble(e, ', then start the import again'), { cause: e }); } }
export function guard<T>(work: () => T): T { try { return work(); } catch (e) { throw isStorage(e) ? new StoreTrouble(e) : e; } }

/** Where imported mail goes: "On this computer", in a folder named after the file, saved about a hundred at a time so a stop at any point keeps what is in. */
export class Intake {
  readonly store: MailStore;
  readonly accountId: string;
  added = 0; known = 0; damaged = 0; unreadable = 0;
  private run: Run;
  private root = 0;
  private folders = new Map<string, number>();
  private waiting: { folderId: number; raw: Uint8Array; gz?: Uint8Array; meta: Meta }[] = [];
  private bytes = 0; private told = 0; private touched = new Set<number>();

  /** source: where the mail comes from. The same one always goes to the same folder, another with the same name gets a folder of its own. */
  constructor(store: MailStore, run: Run, source: string, name = path.basename(source).replace(/\.(pst|ost|mbox|mbx)$/i, '')) {
    this.store = store; this.run = run; this.accountId = guard(() => store.localId()); guard(() => this.place(source, name));
  }
  private place(source: string, name: string) {
    const { store } = this;
    const key = `import:${source}`, was = Number(store.kv(key) ?? 0);
    if (was && store.db.get('SELECT 1 FROM folders WHERE id=? AND account_id=?', was, this.accountId)) { this.root = was; return; }
    const own = store.db.get('SELECT 1 FROM folders WHERE account_id=? AND parent_id IS NULL AND role IS NOT NULL AND name=? COLLATE NOCASE', this.accountId, safe(name)), base = safe(name).slice(0, 180) + (own ? ' (imported)' : '');
    let called = base; for (let n = 2; this.child(null, called); n++) called = `${base} (${n})`;
    this.root = store.createFolder(this.accountId, null, called).id;
    store.setKv(key, String(this.root));
  }
  private child(parent: number | null, name: string) { return this.store.db.get<{ id: number }>('SELECT id FROM folders WHERE account_id=? AND parent_id IS ? AND name=? COLLATE NOCASE', this.accountId, parent, name)?.id; }
  folder(names: string[]): number { return guard(() => this.find(names)); }
  private find(names: string[]): number {
    const key = names.join('\0'), have = this.folders.get(key); if (have) return have;
    let at: number = this.root; for (const n of names) { const name = safe(n); at = this.child(at, name) ?? this.store.createFolder(this.accountId, at, name).id; }
    this.folders.set(key, at); return at;
  }
  async add(folder: string[], raw: Uint8Array, meta: Meta, gz?: Uint8Array) {
    this.waiting.push({ folderId: this.folder(folder), raw, gz, meta }); this.bytes += raw.length;
    if (this.waiting.length >= 100 || this.bytes > 8e6) await this.flush();
  }
  async flush() {
    if (this.waiting.length) {
      const batch = this.waiting; this.waiting = []; this.bytes = 0;
      const r = guard(() => saveBatch(this.store, this.accountId, batch)); this.added += r.added.length; this.known += r.known;
      if (r.added.length) for (const b of batch) this.touched.add(b.folderId);
    }
    if (this.touched.size && Date.now() - this.told > 1000) this.tell();
    await breathe(); this.run.signal.throwIfAborted();
  }
  tell() { this.told = Date.now(); if (this.touched.size) this.store.onChange({ messages: [...this.touched], folders: true }); this.touched.clear(); }
}
