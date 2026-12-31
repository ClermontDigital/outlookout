import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, statfsSync, writeSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import path from 'node:path';
import { constants, gunzipSync, gzipSync } from 'node:zlib';
import { codeOf, Db, isDamage, kindOf, type Lock } from './db.ts';
import { flush, renamePatiently } from './files.ts';
import { genuine, judge, openFirst, PAGE, resize, sealFirst } from './firstpage.ts';
import type { Key } from './keys.ts';
import { salvage } from './salvage.ts';

/** Where a message came from. Stored beside its content, so the index can be rebuilt from these files alone. */
export interface Origin {
  account: string; folder: string; /** The folder's number here. It survives a rebuild, and the folder being renamed. */ folderId?: number; /** Folder names from the top down, for folders that exist only on this computer. */ path?: string[]; role: string | null;
  remoteId: string | null; uid?: number | null; received: number; isRead: boolean; flag: number; kind?: 'message' | 'file';
  /** The dates of a follow-up. */ start?: string; due?: string; remind?: number;
  /** The message's number in the index when this was written. */ row?: number; /** Put here by this computer, and the server doesn't have it yet. */ mine?: boolean;
  /** Copies of the same message that are only on this computer, in other folders. */ also?: Origin[];
  /** The server no longer has it here. Kept for a week in case it only moved, but not to be brought back by a rebuild. */ gone?: boolean;
}
export interface Stored { hash: string; shard: number }
/** The file is damaged, or this item in it is. */
export class ContentDamaged extends Error { shard: number; constructor(shard: number, what: string) { super(`Mail file ${shard} is damaged (${what})`); this.shard = shard; } }
/** The whole file isn't where it should be. Outlookout never does that itself: an antivirus program may have taken it, and it may well come back. */
export class ContentAway extends Error { shard: number; readonly code = 'EAWAY'; constructor(shard: number) { super(`A file with some of your mail in it is missing: content/${String(shard).padStart(4, '0')}.db. An antivirus program may have taken it. If you put it back, that mail can be read again; nothing has been given up.`); this.shard = shard; } }
/** The file is fine, but this item isn't in it. No reason to touch the file. */
export class ContentMissing extends Error { ref: Stored; constructor(ref: Stored) { super(`Stored content ${ref.hash.slice(0, 12)} is not in mail file ${ref.shard}`); this.ref = ref; } }
export interface Repair {
  saved: Map<string, number>;
  /** What was deleted from the file since its damage was noticed. Its copies have to go as well. */ dropped: Set<string>;
  /** Set the damaged file aside. Call this last, once the index points at the copies. */ finish: () => void;
}

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const tick = () => new Promise<void>(r => setImmediate(r));
const chunk = <X>(a: X[], n = 500) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const NOWHERE: Origin = { account: '', folder: '', role: null, remoteId: null, received: 0, isRead: true, flag: 0 };
const OPEN_FILES = 6, PARTS = ['', '-wal', '-shm'];
const TABLE = 'CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY, size INTEGER NOT NULL, data BLOB NOT NULL, origin TEXT NOT NULL, stored INTEGER NOT NULL)';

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
 * alone and tried again later, and so is one that is missing. And a damaged file stays where it is until everything readable
 * in it has been copied and the index points at the copies.
 *
 * With a key every new file is encrypted. The files from before stay as they are, and in use, until seal() has replaced them one by one.
 */
export class ContentStore {
  private open = new Map<number, { db: Db; lenient: boolean }>();
  private dir: string;
  private quarantine: string;
  private limit: number;
  private current = 0;
  private bad = new Set<number>();
  private key: Key | null;
  /** Whether anyone can read a file, as far as that is known. Nothing new is put in those that anyone can. */
  private plain = new Map<number, boolean>();
  /** Of a file that is being replaced by an encrypted one, what has been changed or deleted in it since that began. */
  private touched = new Map<number, Set<string>>();
  private dropped = new Map<number, Set<string>>();
  /** The highest number ever used, as far as anyone knows. A number is never used twice: its file may only be away. */
  highest = 0;
  /** Told the number of a new file before it is made. */
  onNew: (shard: number) => void = () => {};
  /** Told about a damaged file as soon as it is noticed. */
  onDamage: (shard: number) => void = () => {};

  constructor(dir: string, quarantine: string, limit = 2 ** 30, key: Key | null = null) {
    this.dir = dir; this.quarantine = quarantine; this.limit = limit; this.key = key;
    mkdirSync(dir, { recursive: true });
    // What a crash left half written while a file was being replaced.
    for (const f of readdirSync(dir)) if (/^\d+\.db\.(new|sample)(-wal|-shm|-journal)?$/.test(f)) try { rmSync(path.join(dir, f), { force: true }); } catch { /* next time */ }
  }
  private lock(n: number): Lock | null { return this.key?.lock(`content/${n}`) ?? null; }
  /** The files that still have to be encrypted, the newest first: that is where the latest mail is. */
  exposed() { return this.list().filter(n => { try { return !this.bad.has(n) && this.readable(n); } catch { return false; } }).reverse(); }
  /** Whether anyone can read this file, though there is a key. Throws if that can't be told just now. */
  private readable(n: number): boolean {
    if (!this.key) return false; const known = this.plain.get(n); if (known !== undefined) return known;
    const kind = kindOf(this.file(n), this.lock(n)); if (kind !== 'none') this.plain.set(n, kind === 'plain'); return kind === 'plain';
  }

  private file(n: number) { return path.join(this.dir, `${String(n).padStart(4, '0')}.db`); }
  list(): number[] { return readdirSync(this.dir).filter(f => /^\d+\.db$/.test(f)).map(f => parseInt(f)).sort((a, b) => a - b); }
  has(n: number) { return existsSync(this.file(n)); }
  /** Set aside here after a repair, so what isn't elsewhere by now really could not be saved. */
  /** Every number that a file here has or had, those set aside included. */
  used(): number[] { return [...this.list(), ...(existsSync(this.quarantine) ? readdirSync(this.quarantine).map(f => Number(/^content-(\d+)-/.exec(f)?.[1] ?? 0)) : [])]; }
  retired(n: number) { return existsSync(this.quarantine) && readdirSync(this.quarantine).some(f => f.startsWith(`content-${n}-`)); }
  sizes() { return this.list().map(n => ({ n, bytes: statSync(this.file(n)).size, ok: !this.bad.has(n) })); }

  /** Never keep what this returns across an await: only a few files stay open, and the one used longest ago is closed. */
  private shard(n: number, create = false): Db | null {
    const was = this.open.get(n), there = this.has(n);
    // Once a file is known to be damaged, nothing is written to it any more, and its damaged pages are read as well: every item is checked by
    // itself, and one wrong byte must not take all the others on its page with it.
    const lenient = this.bad.has(n);
    // Taken away while it was open. Anything written to it now would go nowhere.
    if (was && !there) { this.shut(n); return null; }
    if (was && was.lenient === lenient) { this.open.delete(n); this.open.set(n, was); return was.db; }
    if (was) this.shut(n);
    if (!create && !there) return null;
    let db: Db | null = null;
    // Read all the same, a damaged first page can say anything, even that the file is from a later SQLite.
    try { db = new Db(this.file(n), { incremental: true, cache: 4000, lock: this.lock(n), lenient, plain: true }); db.exec(TABLE); }
    catch (e) { db?.close(); throw lenient && codeOf(e) === 1 ? Object.assign(new Error((e as Error).message), { errcode: 11 }) : e; }
    this.open.set(n, { db, lenient });
    for (const k of this.open.keys()) { if (this.open.size <= OPEN_FILES) break; this.shut(k); }
    return db;
  }
  private shut(n: number) { const was = this.open.get(n); this.open.delete(n); was?.db.close(); }
  /** Work on one file. Damage comes out as ContentDamaged, so it is never mistaken for damage to the index. */
  private use<T>(n: number, fn: (db: Db) => T): T {
    try { const db = this.shard(n); if (!db) throw new ContentAway(n); return fn(db); }
    catch (e) { if (!isDamage(e)) throw e; this.damaged(n); throw new ContentDamaged(n, (e as Error).message); }
  }
  damaged(n: number) { if (this.bad.has(n)) return; this.bad.add(n); queueMicrotask(() => this.onDamage(n)); }

  private writable(): number {
    this.current ||= this.list().at(-1) ?? 0;
    if (this.current && !this.bad.has(this.current)) try { const db = this.readable(this.current) ? null : this.shard(this.current); if (db && db.bytes() < this.limit) return this.current; } catch (e) { if (!isDamage(e)) throw e; this.damaged(this.current); }
    const next = Math.max(this.current, this.highest, this.list().at(-1) ?? 0) + 1;
    this.onNew(next); this.shard(next, true);
    return this.current = this.highest = next;
  }

  /** On disk when this returns. Callers record the reference afterwards, so an index entry never points at nothing. */
  put(items: { raw: Uint8Array; origin: Origin; /** raw, already gzipped elsewhere */ gz?: Uint8Array }[]): Stored[] {
    const now = Date.now(), ready = items.map(({ raw, origin, gz }) => ({ hash: sha256(raw), size: raw.length, data: gz ?? gzipSync(raw, { level: 5 }), origin: JSON.stringify(origin) }));
    for (let tries = 0; ; tries++) {
      const n = this.writable(), db = this.shard(n)!;
      try {
        return db.tx(() => ready.map(i => {
          // A message attached to another one is the same bytes. It has to keep its label as a message, or a rebuild would leave it out.
          db.run(`INSERT INTO blobs(hash, size, data, origin, stored) VALUES(?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET data=excluded.data, stored=excluded.stored, origin=CASE WHEN instr(excluded.origin, '"kind":"file"') AND NOT instr(origin, '"kind":"file"') THEN origin ELSE excluded.origin END`, i.hash, i.size, i.data, i.origin, now);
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
    const read = (how = '') => this.use(ref.shard, db => db.get<{ data: Uint8Array }>(`SELECT data FROM blobs ${how} WHERE hash=?`, ref.hash)?.data); let data: Uint8Array | undefined;
    try { data = read(); } catch (e) { if (!(e instanceof ContentDamaged)) throw e; }
    // One wrong byte in the file's lookup table makes it say "not here" about something that is, or nothing at all. Look without it before believing that.
    if (!data) { data = read('NOT INDEXED'); if (data) this.damaged(ref.shard); }
    if (!data) throw new ContentMissing(ref);
    const raw = whole(ref.hash, data);
    if (!raw) { this.damaged(ref.shard); throw new ContentDamaged(ref.shard, `item ${ref.hash.slice(0, 12)}`); }
    return raw;
  }
  /** The beginning of an item, with its headers. Not checked, so only for what does no harm if it is wrong. Null if it can't be read. */
  top(ref: Stored): Buffer | null {
    try { const r = this.use(ref.shard, db => db.get<{ d: Uint8Array }>('SELECT substr(data,1,16384) d FROM blobs WHERE hash=?', ref.hash)); return r ? gunzipSync(r.d, { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: 2 ** 22 }) : null; } catch { return null; }
  }
  /** Which of these are in this file, by going through all of it rather than trusting its lookup table. */
  async holds(n: number, hashes: Iterable<string>): Promise<Map<string, number>> {
    const want = new Set(hashes), found = new Map<string, number>();
    for (let last = 0; want.size;) {
      const rows = this.use(n, db => db.all<{ rowid: number; hash: string }>('SELECT rowid, hash FROM blobs NOT INDEXED WHERE rowid>? ORDER BY rowid LIMIT 500', last));
      if (!rows.length) break;
      last = rows.at(-1)!.rowid;
      for (const r of rows) if (want.delete(r.hash)) found.set(r.hash, r.rowid);
      await tick();
    }
    return found;
  }
  /** Which other file holds a sound copy of each of these, if any does. Throws if one of them can't be looked into. */
  async find(hashes: string[], not: number): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    for (const n of this.list()) {
      if (n === not) continue;
      const left = hashes.filter(h => !found.has(h));
      if (!left.length) break;
      for (const some of chunk(left, 100)) {
        try { this.use(n, db => { for (const h of some) { const r = db.get<{ data: Uint8Array }>('SELECT data FROM blobs WHERE hash=?', h); if (r && whole(h, r.data)) found.set(h, n); } }); }
        catch (e) { if (e instanceof ContentAway) break; if (!(e instanceof ContentDamaged)) throw e; break; }
        await tick();
      }
    }
    // Before anyone is told that something is gone, every file is gone through in full.
    for (const n of this.list()) {
      const left = hashes.filter(h => !found.has(h));
      if (n === not) continue;
      if (!left.length) break;
      try {
        for (const [h, rowid] of await this.holds(n, left)) this.use(n, db => { const r = db.get<{ data: Uint8Array }>('SELECT data FROM blobs WHERE rowid=?', rowid); if (r && whole(h, r.data)) { found.set(h, n); this.damaged(n); } });
      } catch (e) { if (!(e instanceof ContentDamaged || e instanceof ContentAway)) throw e; }
    }
    return found;
  }

  labelOf(ref: Stored): Origin | null { try { const r = this.use(ref.shard, db => db.get<{ origin: string }>('SELECT origin FROM blobs WHERE hash=?', ref.hash)); return r ? readOrigin(r.origin) : null; } catch (e) { if (e instanceof ContentDamaged || e instanceof ContentAway) return null; throw e; } }
  /** Change the labels of some items, in one step per file. Damaged files are left to their repair. */
  label(items: { ref: Stored; origin: Partial<Origin> }[]) {
    for (const [n, group] of Map.groupBy(items, i => i.ref.shard)) {
      if (this.bad.has(n)) continue;
      try {
        this.use(n, db => db.tx(() => {
          for (const { ref, origin } of group) {
            const old = db.get<{ origin: string }>('SELECT origin FROM blobs WHERE hash=?', ref.hash);
            const next = old && JSON.stringify({ ...readOrigin(old.origin), gone: undefined, ...origin });
            if (next && next !== old.origin) { db.run('UPDATE blobs SET origin=? WHERE hash=?', next, ref.hash); this.touched.get(n)?.add(ref.hash); }
          }
        }));
      } catch (e) { if (!(e instanceof ContentDamaged || e instanceof ContentAway)) throw e; }
    }
  }
  remove(refs: Stored[]) {
    for (const [n, group] of Map.groupBy(refs, r => r.shard)) {
      // Nothing is taken out of a damaged file. Its repair leaves these behind.
      const drop = () => { const all = this.dropped.get(n) ?? new Set(); for (const r of group) all.add(r.hash); this.dropped.set(n, all); };
      if (this.bad.has(n)) { drop(); continue; }
      try { this.use(n, db => { db.tx(() => { for (const r of group) { db.run('DELETE FROM blobs WHERE hash=?', r.hash); this.touched.get(n)?.add(r.hash); } }); db.exec('PRAGMA incremental_vacuum(2000)'); }); }
      catch (e) { if (e instanceof ContentDamaged) drop(); else if (!(e instanceof ContentAway)) throw e; }
    }
  }

  /** Every item's label, a page at a time, without loading content. */
  async *walk(n: number): AsyncGenerator<{ hash: string; origin: Origin; stored: number }[]> {
    for (let last = 0; ;) {
      const rows = this.use(n, db => db.all<{ rowid: number; hash: string; origin: string; stored: number }>('SELECT rowid, hash, origin, stored FROM blobs WHERE rowid>? ORDER BY rowid LIMIT 500', last));
      if (!rows.length) return;
      last = rows.at(-1)!.rowid;
      yield rows.map(r => ({ hash: r.hash, stored: r.stored, origin: readOrigin(r.origin) }));
      await tick();
    }
  }

  /** Re-read and re-checksum everything in one file. Yields often, so the app stays responsive. Throws if it can't look. */
  async verify(n: number, onProgress?: (items: number) => void): Promise<boolean> {
    try {
      for (let last = 0; ;) {
        // Each is also looked up the way it is when someone opens it: the lookup table can be wrong while every item is fine.
        const { rows, ok } = this.use(n, db => { const rows = db.all<{ rowid: number; hash: string; data: Uint8Array }>('SELECT rowid, hash, data FROM blobs WHERE rowid>? ORDER BY rowid LIMIT 16', last); return { rows, ok: rows.every(r => db.get<{ n: number }>('SELECT rowid n FROM blobs WHERE hash=?', r.hash)?.n === r.rowid) }; });
        if (!rows.length) break;
        if (!ok || rows.some(r => !whole(r.hash, r.data))) { this.damaged(n); return false; }
        last = rows.at(-1)!.rowid;
        onProgress?.(rows.length);
        await tick();
      }
      // And the other way round: everything in the lookup table has to lead to its item.
      for (let last = '';;) {
        const { rows, ok } = this.use(n, db => { const rows = db.all<{ hash: string; n: number }>('SELECT hash, rowid n FROM blobs INDEXED BY sqlite_autoindex_blobs_1 WHERE hash>? ORDER BY hash LIMIT 200', last); return { rows, ok: rows.every(r => db.get<{ hash: string }>('SELECT hash FROM blobs WHERE rowid=?', r.n)?.hash === r.hash) }; });
        if (!rows.length) return !this.bad.has(n);
        if (!ok) { this.damaged(n); return false; }
        last = rows.at(-1)!.hash;
        await tick();
      }
    } catch (e) { if (e instanceof ContentDamaged) return false; throw e; }
  }

  /**
   * Replace a file that anyone can read by an encrypted one with the same in it. The old one stays in use until the very end, and every item is
   * checked on the way, so this also finds damage; that is left to repair(), and what it saves goes into encrypted files anyway.
   * rest: called after every small step, to let everything else go on. Returns false if it was stopped or the file turned out to be damaged.
   */
  async seal(n: number, rest: () => Promise<boolean>): Promise<boolean> {
    if (this.bad.has(n) || !this.has(n) || !this.readable(n)) return false;
    const file = this.file(n), next = `${file}.new`, clear = () => { for (const s of PARTS) rmSync(next + s, { force: true }); }, touched = new Set<string>();
    const disk = statfsSync(this.dir); if (disk.bavail * disk.bsize < statSync(file).size * 1.1 + 100 * 2 ** 20) throw Object.assign(new Error('There is not enough free disk space to encrypt your mail.'), { code: 'ENOSPC' });
    type Item = { rowid: number; hash: string; size: number; data: Uint8Array; origin: string; stored: number };
    // Everything keeps its number: somebody may be going through the file by them just now, and must not miss anything when it is replaced.
    const put = (r: Item) => out!.run('INSERT OR REPLACE INTO blobs(rowid, hash, size, data, origin, stored) VALUES(?,?,?,?,?,?)', r.rowid, r.hash, r.size, r.data, r.origin, r.stored);
    clear(); let out: Db | null = new Db(next, { incremental: true, cache: 4000, lock: this.lock(n) }); this.touched.set(n, touched);
    try {
      // It is thrown away if anything gets in between, so only at the end does it have to be on the disk.
      out.exec(`${TABLE}; PRAGMA synchronous=OFF`);
      for (let last = 0; ;) {
        const rows = this.use(n, db => { const some: Item[] = []; for (let size = 0, at = last; some.length < 50 && size < 4e6;) { const r = db.get<Item>('SELECT rowid, hash, size, data, origin, stored FROM blobs WHERE rowid>? ORDER BY rowid LIMIT 1', at); if (!r) break; some.push(r); at = r.rowid; size += r.data.length; } return some; }); if (!rows.length) break;
        if (rows.some(r => !whole(r.hash, r.data))) { this.damaged(n); return false; }
        out.tx(() => { for (const r of rows) put(r); }); last = rows.at(-1)!.rowid;
        if (!await rest() || this.bad.has(n)) return false;
      }
      // Getting all of that onto a slow disk can take long, so it is done while everything else goes on.
      out.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const f = await openFile(next, 'r+'); try { await f.sync(); } finally { await f.close(); } if (!await rest() || this.bad.has(n)) return false;
      // From here on nothing else happens until the new file is in place.
      out.tx(() => { for (const h of touched) { const r = this.use(n, db => db.get<Item>('SELECT rowid, hash, size, data, origin, stored FROM blobs WHERE hash=?', h)); if (r) put(r); else out!.run('DELETE FROM blobs WHERE hash=?', h); } });
      const count = (db: Db) => db.get<{ n: number }>('SELECT COUNT(*) n FROM blobs INDEXED BY sqlite_autoindex_blobs_1')!.n; // much quicker than going through the items, and those have just been gone through
      if (this.use(n, count) !== count(out)) { this.damaged(n); return false; }
      out.exec('PRAGMA wal_checkpoint(TRUNCATE)'); out.close(); out = null; flush(next);
      this.shut(n);
      // What is left of the old file's log must never be applied to the new one.
      if (existsSync(`${file}-wal`) || existsSync(`${next}-wal`)) throw Object.assign(new Error('The mail file is in use.'), { code: 'EBUSY' });
      renamePatiently(next, file); this.plain.delete(n); return true;
    } catch (e) { if (e instanceof ContentDamaged) return false; throw e; }
    finally { this.touched.delete(n); out?.close(); clear(); }
  }

  /** False if the first page of an encrypted file isn't what was written. Of another nobody can tell. */
  private firstIsWhole(n: number): boolean {
    const lock = this.lock(n), file = this.file(n); if (!lock || kindOf(file, lock) !== 'sealed') return true;
    const one = Buffer.alloc(PAGE), fd = openSync(file, 'r'); try { return readSync(fd, one, 0, PAGE, 0) < PAGE || genuine(one, 1, lock); } finally { closeSync(fd); }
  }
  /** SQLite refuses a file whose first page is damaged, though everything else in it is fine. That page is the same in all of them but for the size, so it is made again. What was there is kept beside the file. */
  private mendFirst(n: number): boolean {
    const file = this.file(n), sample = `${file}.sample`, clear = () => { for (const s of PARTS) rmSync(sample + s, { force: true }); }, pages = Math.floor(statSync(file).size / PAGE); if (pages < 4) return false;
    clear(); let fd: number | null = null, lock = this.lock(n);
    try {
      // Its beginning can't say any more whether it is encrypted. The pages after it can.
      if (lock && judge(file, lock) !== 'sealed') lock = null;
      const db = new Db(sample, { incremental: true, cache: 1000, lock }); try { db.exec(TABLE); } finally { db.close(); }
      const one = Buffer.alloc(PAGE); fd = openSync(sample, 'r'); readSync(fd, one, 0, PAGE, 0); closeSync(fd); fd = null;
      const plain = lock ? openFirst(one, lock) : one; if (!plain) return false; const made = resize(plain, pages), page = lock ? sealFirst(made, lock) : made;
      fd = openSync(file, 'r+'); const was = Buffer.alloc(PAGE); readSync(fd, was, 0, PAGE, 0); const keep = openSync(`${file}.first`, 'w'); try { writeSync(keep, was); fsyncSync(keep); } finally { closeSync(keep); }
      writeSync(fd, page, 0, PAGE, 0); fsyncSync(fd); return true;
    } finally { if (fd !== null) closeSync(fd); clear(); }
  }

  /**
   * Copy every item that still checks out into a healthy file. `expected` are the items the index knows to be in here; they
   * are looked up one by one if walking through the file doesn't reach them. Reading from the file keeps working meanwhile.
   * If anything but damage gets in the way this throws, and the file stays exactly where it is, to be tried again.
   */
  async repair(n: number, expected: string[] = []): Promise<Repair> {
    if (!this.has(n)) throw new ContentAway(n);
    this.bad.add(n); // so nothing new is written to it
    const saved = new Map<string, number>(), file = this.file(n), dropped = this.dropped.get(n) ?? new Set<string>(); this.dropped.set(n, dropped);
    type Item = { rowid: number; hash: string; data: Uint8Array; origin: string };
    const read = (sql: string, p: string | number): Item | null | 'broken' => {
      try { const db = this.shard(n); if (!db) throw new ContentAway(n); return db.get<Item>(sql, p) ?? null; } catch (e) { if (isDamage(e)) return 'broken'; throw e; }
    };
    const got = new Set<string>(), batch: { raw: Buffer; origin: Origin; gz: Uint8Array }[] = []; let bytes = 0, broken = false;
    const flush = () => { for (const s of this.put(batch.splice(0))) saved.set(s.hash, s.shard); bytes = 0; };
    const keep = (r: Pick<Item, 'hash' | 'data' | 'origin'>) => {
      if (dropped.has(r.hash)) return; const raw = whole(r.hash, r.data); if (!raw) return;
      got.add(r.hash); batch.push({ raw, origin: readOrigin(r.origin), gz: r.data }); if (batch.length >= 100 || (bytes += r.data.length) > 4e6) flush();
    };
    const reach = () => { try { this.shard(n); return true; } catch (e) { if (!isDamage(e)) throw e; return false; } };
    this.shut(n); const opens = this.firstIsWhole(n) && reach() || this.mendFirst(n) && reach();
    // Walk in from both ends: a broken page stops one direction, not the other.
    for (const dir of opens ? ['>', '<'] as const : []) {
      for (let last = dir === '>' ? 0 : Number.MAX_SAFE_INTEGER, skips = 0, steps = 0; ;) {
        if (++steps % 50 === 0) await tick();
        const r = read(`SELECT rowid, hash, data, origin FROM blobs WHERE rowid${dir}? ORDER BY rowid ${dir === '>' ? '' : 'DESC'} LIMIT 1`, last);
        if (r === 'broken') { broken = true; if (++skips > 5000 || dir === '<') break; last++; continue; }
        if (!r) break;
        last = r.rowid;
        if (got.has(r.hash)) { if (dir === '<') break; continue; }
        keep(r);
      }
    }
    let steps = 0;
    for (const hash of opens ? expected : []) {
      if (got.has(hash)) continue;
      const r = read('SELECT rowid, hash, data, origin FROM blobs WHERE hash=?', hash);
      if (r && r !== 'broken') keep(r);
      if (++steps % 50 === 0) await tick();
    }
    // What could not be reached that way may still be there: then every page is looked at by itself.
    const wanted = (hash: string) => !got.has(hash) && !dropped.has(hash);
    if (!opens || broken || expected.some(wanted)) for await (const r of salvage(file, kindOf(file, this.lock(n)) !== 'plain' && judge(file, this.lock(n)) === 'sealed' ? this.lock(n) : null, wanted)) keep(r);
    if (batch.length) flush();
    return { saved, dropped, finish: () => {
      this.shut(n); this.dropped.delete(n); this.highest = Math.max(this.highest, n);
      mkdirSync(this.quarantine, { recursive: true });
      const at = Date.now();
      for (const s of [...PARTS, '.first']) if (existsSync(file + s)) renamePatiently(file + s, path.join(this.quarantine, `content-${n}-${at}.db${s}`));
      this.plain.delete(n);
    } };
  }

  close() { for (const n of [...this.open.keys()]) this.shut(n); }
}
function readOrigin(text: string): Origin { try { return { ...NOWHERE, ...JSON.parse(text) }; } catch { return NOWHERE; } }
