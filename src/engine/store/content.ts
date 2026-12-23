import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Db, isDamage } from './db.ts';
import { renamePatiently } from './files.ts';

/** Where a message came from. Stored beside its content, so the index can be rebuilt from these files alone. */
export interface Origin {
  account: string; folder: string; /** The folder's number here. It survives a rebuild, and the folder being renamed. */ folderId?: number; /** Folder names from the top down, for folders that exist only on this computer. */ path?: string[]; role: string | null;
  remoteId: string | null; uid?: number | null; received: number; isRead: boolean; flag: number; kind?: 'message' | 'file';
  /** The server no longer has it here. Kept for a week in case it only moved, but not to be brought back by a rebuild. */ gone?: boolean;
}
export interface Stored { hash: string; shard: number }
/** The file is damaged, or this item in it is. */
export class ContentDamaged extends Error { shard: number; constructor(shard: number, what: string) { super(`Mail file ${shard} is damaged (${what})`); this.shard = shard; } }
/** The file is fine, but this item isn't in it. No reason to touch the file. */
export class ContentMissing extends Error { ref: Stored; constructor(ref: Stored) { super(`Stored content ${ref.hash.slice(0, 12)} is not in mail file ${ref.shard}`); this.ref = ref; } }
export interface Repair { saved: Map<string, number>; /** Set the damaged file aside. Call this last, once the index points at the copies. */ finish: () => void }

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const tick = () => new Promise<void>(r => setImmediate(r));
const chunk = <X>(a: X[], n = 500) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const NOWHERE: Origin = { account: '', folder: '', role: null, remoteId: null, received: 0, isRead: true, flag: 0 };
const OPEN_FILES = 6;

/** The item's bytes if they are exactly what was stored, otherwise null. */
function whole(hash: string, data: Uint8Array): Buffer | null {
  let raw: Buffer;
  try { raw = gunzipSync(data); } catch (e) { if (/^Z_/.test((e as { code?: string }).code ?? '')) return null; throw e; }
  return sha256(raw) === hash ? raw : null;
}

/**
 * Message content, kept out of the index in files of about 1 GB. Damage to one can't spread to the others,
 * there is no overall size limit, and every item carries a checksum that is verified on every read.
 *
 * Two rules keep a small fault small. Only proven damage counts as damage: a file that can't be opened just now is left
 * alone and tried again later. And a damaged file stays where it is until everything readable in it has been copied and
 * the index points at the copies.
 */
export class ContentStore {
  private open = new Map<number, Db>();
  private dir: string;
  private quarantine: string;
  private limit: number;
  private current = 0;
  private bad = new Set<number>();
  /** Told about a damaged file as soon as it is noticed. */
  onDamage: (shard: number) => void = () => {};

  constructor(dir: string, quarantine: string, limit = 2 ** 30) {
    this.dir = dir; this.quarantine = quarantine; this.limit = limit;
    mkdirSync(dir, { recursive: true });
  }

  private file(n: number) { return path.join(this.dir, `${String(n).padStart(4, '0')}.db`); }
  list(): number[] { return readdirSync(this.dir).filter(f => /^\d+\.db$/.test(f)).map(f => parseInt(f)).sort((a, b) => a - b); }
  sizes() { return this.list().map(n => ({ n, bytes: statSync(this.file(n)).size, ok: !this.bad.has(n) })); }

  /** Never keep what this returns across an await: only a few files stay open, and the one used longest ago is closed. */
  private shard(n: number, create = false): Db | null {
    let db = this.open.get(n);
    if (db) { this.open.delete(n); this.open.set(n, db); return db; }
    if (!create && !existsSync(this.file(n))) return null;
    db = new Db(this.file(n), { incremental: true, cache: 4000 });
    try { db.exec('CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY, size INTEGER NOT NULL, data BLOB NOT NULL, origin TEXT NOT NULL, stored INTEGER NOT NULL)'); }
    catch (e) { db.close(); throw e; }
    this.open.set(n, db);
    for (const [k, old] of this.open) { if (this.open.size <= OPEN_FILES) break; this.open.delete(k); old.close(); }
    return db;
  }
  /** Work on one file. Damage comes out as ContentDamaged, so it is never mistaken for damage to the index. */
  private use<T>(n: number, fn: (db: Db) => T): T | null {
    try { const db = this.shard(n); return db && fn(db); }
    catch (e) { if (!isDamage(e)) throw e; this.damaged(n); throw new ContentDamaged(n, (e as Error).message); }
  }
  private damaged(n: number) { if (this.bad.has(n)) return; this.bad.add(n); queueMicrotask(() => this.onDamage(n)); }

  private writable(): number {
    if (!this.current) this.current = this.list().at(-1) ?? 1;
    for (;;) {
      if (!this.bad.has(this.current)) try { if (this.shard(this.current, true)!.bytes() < this.limit) return this.current; } catch (e) { if (!isDamage(e)) throw e; this.damaged(this.current); }
      this.current = Math.max(this.current, this.list().at(-1) ?? 0) + 1;
    }
  }

  /** On disk when this returns. Callers record the reference afterwards, so an index entry never points at nothing. */
  put(items: { raw: Uint8Array; origin: Origin; /** raw, already gzipped elsewhere */ gz?: Uint8Array }[]): Stored[] {
    const now = Date.now(), ready = items.map(({ raw, origin, gz }) => ({ hash: sha256(raw), size: raw.length, data: gz ?? gzipSync(raw, { level: 5 }), origin: JSON.stringify(origin) }));
    for (let tries = 0; ; tries++) {
      const n = this.writable(), db = this.shard(n)!;
      try {
        return db.tx(() => ready.map(i => {
          db.run('INSERT INTO blobs(hash, size, data, origin, stored) VALUES(?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET data=excluded.data, origin=excluded.origin, stored=excluded.stored', i.hash, i.size, i.data, i.origin, now);
          return { hash: i.hash, shard: n };
        }));
      } catch (e) {
        if (!isDamage(e)) throw e;
        this.damaged(n); // leave that one for repair and use a fresh one
        if (tries > 2) throw new ContentDamaged(n, (e as Error).message);
      }
    }
  }

  get(ref: Stored): Buffer {
    const data = this.use(ref.shard, db => db.get<{ data: Uint8Array }>('SELECT data FROM blobs WHERE hash=?', ref.hash)?.data);
    if (!data) throw new ContentMissing(ref);
    const raw = whole(ref.hash, data);
    if (!raw) { this.damaged(ref.shard); throw new ContentDamaged(ref.shard, `item ${ref.hash.slice(0, 12)}`); }
    return raw;
  }
  /** Which other file holds a sound copy of each of these, if any does. */
  async find(hashes: string[], not: number): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    for (const n of this.list()) {
      if (n === not) continue;
      const left = hashes.filter(h => !found.has(h));
      if (!left.length) break;
      for (const some of chunk(left, 100)) {
        try { this.use(n, db => { for (const h of some) { const r = db.get<{ data: Uint8Array }>('SELECT data FROM blobs WHERE hash=?', h); if (r && whole(h, r.data)) found.set(h, n); } }); }
        catch (e) { if (!(e instanceof ContentDamaged)) throw e; break; }
        await tick();
      }
    }
    return found;
  }

  /** Change the labels of some items, in one step per file. Damaged files are left to their repair. */
  label(items: { ref: Stored; origin: Partial<Origin> }[]) {
    for (const [n, group] of Map.groupBy(items, i => i.ref.shard)) {
      if (this.bad.has(n)) continue;
      try {
        this.use(n, db => db.tx(() => {
          for (const { ref, origin } of group) {
            const old = db.get<{ origin: string }>('SELECT origin FROM blobs WHERE hash=?', ref.hash);
            if (old) db.run('UPDATE blobs SET origin=? WHERE hash=?', JSON.stringify({ ...readOrigin(old.origin), gone: undefined, ...origin }), ref.hash);
          }
        }));
      } catch (e) { if (!(e instanceof ContentDamaged)) throw e; }
    }
  }
  remove(refs: Stored[]) {
    for (const [n, group] of Map.groupBy(refs, r => r.shard)) {
      // Nothing is taken out of a damaged file: its repair decides what is kept.
      if (this.bad.has(n)) continue;
      try { this.use(n, db => { db.tx(() => { for (const r of group) db.run('DELETE FROM blobs WHERE hash=?', r.hash); }); db.exec('PRAGMA incremental_vacuum(2000)'); }); }
      catch (e) { if (!(e instanceof ContentDamaged)) throw e; }
    }
  }

  /** Every item's label, a page at a time, without loading content. */
  async *walk(n: number): AsyncGenerator<{ hash: string; origin: Origin; stored: number }[]> {
    for (let last = 0; ;) {
      const rows = this.use(n, db => db.all<{ rowid: number; hash: string; origin: string; stored: number }>('SELECT rowid, hash, origin, stored FROM blobs WHERE rowid>? ORDER BY rowid LIMIT 500', last));
      if (!rows?.length) return;
      last = rows.at(-1)!.rowid;
      yield rows.map(r => ({ hash: r.hash, stored: r.stored, origin: readOrigin(r.origin) }));
      await tick();
    }
  }

  /** Re-read and re-checksum everything in one file. Yields often, so the app stays responsive. Throws if it can't look. */
  async verify(n: number, onProgress?: (items: number) => void): Promise<boolean> {
    try {
      for (let last = 0; ;) {
        const rows = this.use(n, db => db.all<{ rowid: number; hash: string; data: Uint8Array }>('SELECT rowid, hash, data FROM blobs WHERE rowid>? ORDER BY rowid LIMIT 16', last));
        if (!rows?.length) return !this.bad.has(n);
        if (rows.some(r => !whole(r.hash, r.data))) { this.damaged(n); return false; }
        last = rows.at(-1)!.rowid;
        onProgress?.(rows.length);
        await tick();
      }
    } catch (e) { if (e instanceof ContentDamaged) return false; throw e; }
  }

  /**
   * Copy every item that still checks out into a healthy file. `expected` are the items the index knows to be in here; they
   * are looked up one by one if walking through the file doesn't reach them. Reading from the file keeps working meanwhile.
   * If anything but damage gets in the way this throws, and the file stays exactly where it is, to be tried again.
   */
  async repair(n: number, expected: string[] = []): Promise<Repair> {
    this.bad.add(n); // so nothing new is written to it
    const saved = new Map<string, number>(), file = this.file(n);
    type Item = { rowid: number; hash: string; data: Uint8Array; origin: string };
    const read = (sql: string, p: string | number): Item | null | 'broken' => {
      try { return this.shard(n)?.get<Item>(sql, p) ?? null; } catch (e) { if (isDamage(e)) return 'broken'; throw e; }
    };
    const keep = (r: Item) => { const raw = whole(r.hash, r.data); if (raw) saved.set(r.hash, this.put([{ raw, origin: readOrigin(r.origin), gz: r.data }])[0]!.shard); };
    let opens = true; try { this.shard(n); } catch (e) { if (!isDamage(e)) throw e; opens = false; }
    // Walk in from both ends: a broken page stops one direction, not the other.
    for (const dir of opens ? ['>', '<'] as const : []) {
      for (let last = dir === '>' ? 0 : Number.MAX_SAFE_INTEGER, skips = 0, steps = 0; ;) {
        if (++steps % 50 === 0) await tick();
        const r = read(`SELECT rowid, hash, data, origin FROM blobs WHERE rowid${dir}? ORDER BY rowid ${dir === '>' ? '' : 'DESC'} LIMIT 1`, last);
        if (r === 'broken') { if (++skips > 5000 || dir === '<') break; last++; continue; }
        if (!r) break;
        last = r.rowid;
        if (saved.has(r.hash)) { if (dir === '<') break; continue; }
        keep(r);
      }
    }
    let steps = 0;
    for (const hash of opens ? expected : []) {
      if (saved.has(hash)) continue;
      const r = read('SELECT rowid, hash, data, origin FROM blobs WHERE hash=?', hash);
      if (r && r !== 'broken') keep(r);
      if (++steps % 50 === 0) await tick();
    }
    return { saved, finish: () => {
      this.open.get(n)?.close(); this.open.delete(n);
      mkdirSync(this.quarantine, { recursive: true });
      const at = Date.now();
      for (const s of ['', '-wal', '-shm']) if (existsSync(file + s)) renamePatiently(file + s, path.join(this.quarantine, `content-${n}-${at}.db${s}`));
    } };
  }

  close() { for (const db of this.open.values()) db.close(); this.open.clear(); }
}
function readOrigin(text: string): Origin { try { return { ...NOWHERE, ...JSON.parse(text) }; } catch { return NOWHERE; } }
