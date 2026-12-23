import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Db, isDamage } from './db.ts';

/** Where a message came from. Stored beside its content, so the index can be rebuilt from these files alone. */
export interface Origin { account: string; folder: string; /** Folder names from the top down, for folders that exist only on this computer. */ path?: string[]; role: string | null; remoteId: string | null; uid?: number | null; received: number; isRead: boolean; flag: number; kind?: 'message' | 'file' }
export interface Stored { hash: string; shard: number }
export class ContentDamaged extends Error { shard: number; hash: string; constructor(shard: number, hash: string) { super(`Stored content ${hash.slice(0, 12)} in file ${shard} is damaged`); this.shard = shard; this.hash = hash; } }

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const tick = () => new Promise<void>(r => setImmediate(r));

/**
 * Message content, kept out of the index in files of about 1 GB. Damage to one can't spread to the others,
 * there is no overall size limit, and every item carries a checksum that is verified on every read.
 */
export class ContentStore {
  private open = new Map<number, Db>();
  private dir: string;
  private quarantine: string;
  private limit: number;
  private current = 0;

  constructor(dir: string, quarantine: string, limit = 2 ** 30) {
    this.dir = dir; this.quarantine = quarantine; this.limit = limit;
    mkdirSync(dir, { recursive: true });
  }

  private file(n: number) { return path.join(this.dir, `${String(n).padStart(4, '0')}.db`); }
  list(): number[] { return readdirSync(this.dir).filter(f => /^\d+\.db$/.test(f)).map(f => parseInt(f)).sort((a, b) => a - b); }
  sizes() { return this.list().map(n => ({ n, bytes: statSync(this.file(n)).size })); }

  private shard(n: number, create = false): Db {
    let db = this.open.get(n);
    if (db) return db;
    if (!create && !existsSync(this.file(n))) throw new ContentDamaged(n, '');
    db = new Db(this.file(n), { incremental: true });
    try { db.exec('CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY, size INTEGER NOT NULL, data BLOB NOT NULL, origin TEXT NOT NULL, stored INTEGER NOT NULL)'); }
    catch (e) { db.close(); throw e; }
    this.open.set(n, db);
    return db;
  }

  private writable(): number {
    if (!this.current) this.current = this.list().at(-1) ?? 1;
    for (;;) {
      try { if (this.shard(this.current, true).bytes() < this.limit) return this.current; }
      catch (e) { if (!isDamage(e)) throw e; } // leave a damaged file for repair and write to a fresh one
      this.current++;
    }
  }

  /** On disk when this returns. Callers record the reference afterwards, so an index entry never points at nothing. */
  put(items: { raw: Uint8Array; origin: Origin; /** raw, already gzipped elsewhere */ gz?: Uint8Array }[]): Stored[] {
    const n = this.writable(), db = this.shard(n), now = Date.now();
    return db.tx(() => items.map(({ raw, origin, gz }) => {
      const hash = sha256(raw);
      db.run('INSERT INTO blobs(hash, size, data, origin, stored) VALUES(?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET origin=excluded.origin, stored=excluded.stored', hash, raw.length, gz ?? gzipSync(raw, { level: 5 }), JSON.stringify(origin), now);
      return { hash, shard: n };
    }));
  }

  get(ref: Stored): Buffer {
    let data: Uint8Array | undefined;
    try { data = this.shard(ref.shard).get<{ data: Uint8Array }>('SELECT data FROM blobs WHERE hash=?', ref.hash)?.data; }
    catch (e) { if (isDamage(e) || e instanceof ContentDamaged) throw new ContentDamaged(ref.shard, ref.hash); throw e; }
    if (!data) throw new ContentDamaged(ref.shard, ref.hash);
    let raw: Buffer;
    try { raw = gunzipSync(data); } catch { throw new ContentDamaged(ref.shard, ref.hash); }
    if (sha256(raw) !== ref.hash) throw new ContentDamaged(ref.shard, ref.hash);
    return raw;
  }

  setOrigin(ref: Stored, origin: Origin) { this.shard(ref.shard).run('UPDATE blobs SET origin=? WHERE hash=?', JSON.stringify(origin), ref.hash); }
  remove(refs: Stored[]) {
    for (const [n, group] of Map.groupBy(refs, r => r.shard)) {
      if (!existsSync(this.file(n))) continue;
      const db = this.shard(n);
      db.tx(() => { for (const r of group) db.run('DELETE FROM blobs WHERE hash=?', r.hash); });
      db.exec('PRAGMA incremental_vacuum(2000)');
    }
  }

  /** Every item's label, a page at a time, without loading content. */
  async *walk(n: number): AsyncGenerator<{ hash: string; origin: Origin; stored: number }[]> {
    const db = this.shard(n);
    for (let last = 0; ;) {
      const rows = db.all<{ rowid: number; hash: string; origin: string; stored: number }>('SELECT rowid, hash, origin, stored FROM blobs WHERE rowid>? ORDER BY rowid LIMIT 500', last);
      if (!rows.length) return;
      last = rows.at(-1)!.rowid;
      yield rows.map(r => ({ hash: r.hash, stored: r.stored, origin: JSON.parse(r.origin) as Origin }));
      await tick();
    }
  }

  /** Re-read and re-checksum everything in one file. Yields often, so the app stays responsive. */
  async verify(n: number, onProgress?: (items: number) => void): Promise<boolean> {
    try {
      const db = this.shard(n);
      for (let last = 0; ;) {
        const rows = db.all<{ rowid: number; hash: string; data: Uint8Array }>('SELECT rowid, hash, data FROM blobs WHERE rowid>? ORDER BY rowid LIMIT 16', last);
        if (!rows.length) return true;
        for (const r of rows) if (sha256(gunzipSync(r.data)) !== r.hash) return false;
        last = rows.at(-1)!.rowid;
        onProgress?.(rows.length);
        await tick();
      }
    } catch { return false; }
  }

  /** Copy every item that still checks out into a healthy file, then set the damaged one aside (never delete it). */
  async repair(n: number): Promise<Map<string, number>> {
    const saved = new Map<string, number>();
    const db = this.open.get(n);
    this.open.delete(n); db?.close();
    if (this.current === n) this.current = (this.list().at(-1) ?? n) + 1;
    const file = this.file(n);
    if (!existsSync(file)) return saved;
    let bad: Db | null = null;
    try {
      bad = new Db(file);
      // Walk in from both ends: a broken page stops one direction, not the other.
      for (const dir of ['>', '<'] as const) {
        let last = dir === '>' ? 0 : Number.MAX_SAFE_INTEGER, skips = 0;
        for (;;) {
          let row: { rowid: number; hash: string; data: Uint8Array; origin: string } | undefined;
          try { row = bad.get(`SELECT rowid, hash, data, origin FROM blobs WHERE rowid${dir}? ORDER BY rowid ${dir === '>' ? '' : 'DESC'} LIMIT 1`, last); }
          catch { if (++skips > 5000 || dir === '<') break; last++; continue; }
          if (!row) break;
          last = row.rowid;
          if (saved.has(row.hash)) { if (dir === '<') break; continue; }
          try {
            const raw = gunzipSync(row.data);
            if (sha256(raw) === row.hash) saved.set(row.hash, this.put([{ raw, origin: JSON.parse(row.origin) }])[0]!.shard);
          } catch { /* this one is lost; it will be downloaded again */ }
          if (saved.size % 50 === 0) await tick();
        }
      }
    } catch { /* not readable as a database at all */ } finally { try { bad?.close(); } catch { /* already unusable */ } }
    mkdirSync(this.quarantine, { recursive: true });
    for (const s of ['', '-wal', '-shm']) if (existsSync(file + s)) renameSync(file + s, path.join(this.quarantine, `content-${n}-${Date.now()}.db${s}`));
    return saved;
  }

  close() { for (const db of this.open.values()) db.close(); this.open.clear(); }
}
