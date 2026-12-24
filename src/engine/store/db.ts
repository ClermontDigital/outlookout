import { closeSync, fstatSync, openSync, readSync, statfsSync } from 'node:fs';
import path from 'node:path';
import Sqlite from 'better-sqlite3-multiple-ciphers';

export type Param = null | number | bigint | string | Uint8Array;
/** For questions about accounts a: only somebody's own, not the shared mailboxes. See isShared in shared/accounts.ts. */
export const OWN = "json_extract(a.config,'$.sharedFrom') IS NULL";
export type Row = Record<string, any>;

/** What a file is encrypted with. See keys.ts. */
export interface Lock { /** 64 hexadecimal digits. */ key: string; /** What every file that is encrypted with it begins with, 32 of them. It says which key it is, and nothing about the key. */ mark: string }

const CODES: Record<string, number> = { ERROR: 1, PERM: 3, BUSY: 5, LOCKED: 6, NOMEM: 7, READONLY: 8, IOERR: 10, CORRUPT: 11, FULL: 13, CANTOPEN: 14, NOTADB: 26 };
/** SQLite's number for what went wrong. Undefined if it wasn't SQLite. */
export function codeOf(e: unknown): number | undefined {
  const x = e as { errcode?: number; code?: string } | null | undefined; if (x?.errcode !== undefined) return x.errcode & 0xff;
  const name = /^SQLITE_([A-Z]+)/.exec(x?.code ?? '')?.[1]; return name === undefined ? undefined : CODES[name] ?? 1;
}
/**
 * SQLITE_CORRUPT and SQLITE_NOTADB: the file itself is damaged. Everything else (no access, disk full, locked by a virus
 * scanner, out of memory) passes, and must never be a reason to repair, replace or give up on anything.
 */
export function isDamage(e: unknown): boolean { const code = codeOf(e); return code === 11 || code === 26; }

/** The disk or a file on it got in the way: full, locked, not allowed. The work itself is fine and can be done later. */
export function isStorage(e: unknown): boolean {
  const x = e as { code?: string; syscall?: string } | null | undefined;
  return codeOf(e) !== undefined || (/^E(NOSPC|DQUOT|ROFS|IO|MFILE|ACCES|PERM|BUSY|AWAY)$/.test(x?.code ?? '') && x?.syscall !== 'connect');
}

/** Where the mail is, to tell a full disk from other reasons a file can't be opened. */
let place = '';
export const keptIn = (dir: string) => { place = dir; };
const crammed = () => { try { const d = statfsSync(place); return d.bavail * d.bsize < 2 ** 20; } catch { return false; } };

/** What went wrong with a file, in words for the person using the app. */
export function trouble(e: unknown, next = ' and Outlookout will carry on by itself'): string {
  const code = codeOf(e) ?? 0, sys = (e as { code?: string })?.code;
  if (sys === 'EAWAY') return (e as Error).message;
  if (code === 13 || sys === 'ENOSPC' || (code === 14 || code === 10) && crammed()) return `This computer's disk is full. Free up some space${next}.`;
  if (code === 14 || code === 8 || code === 3 || /^E(ACCES|PERM|ROFS)$/.test(sys ?? '')) return 'Outlookout isn\'t being allowed to use its mail files. A backup or antivirus program may have them open.';
  if (code === 5 || code === 6 || sys === 'EBUSY') return 'Another program has Outlookout\'s mail files open.';
  if (code === 11 || code === 26) return 'Something in Outlookout\'s mail files is damaged. It is being repaired now, and no mail is thrown away.';
  return `Outlookout can't use its mail files right now (${(e as Error)?.message ?? e}).`;
}

const PLAIN = Buffer.from('SQLite format 3\0', 'latin1');
/**
 * What is in a database file: nothing yet, a database that anyone can read, one that is encrypted with this key, or something else.
 * That last one is damaged at its very beginning, or encrypted with another key.
 */
export function kindOf(file: string, lock: Lock | null): 'none' | 'plain' | 'sealed' | 'other' {
  /** Of a file that was only just made everything can still be in its log. There the first page comes after the headers of the log and of the page. */
  for (const [name, at] of [[file, 0], [`${file}-wal`, 56]] as const) {
    let fd; try { fd = openSync(name, 'r'); } catch (e) { if ((e as { code?: string }).code === 'ENOENT') continue; throw e; }
    try {
      if (fstatSync(fd).size < at + 16) { if (at || !fstatSync(fd).size) continue; return 'other'; }
      const start = Buffer.alloc(16); readSync(fd, start, 0, 16, at);
      return start.equals(PLAIN) ? 'plain' : lock && start.toString('hex') === lock.mark ? 'sealed' : 'other';
    } finally { closeSync(fd); }
  }
  return 'none';
}

/** The version that mail.db claims to have once the mail is in index.db, higher than any index will ever have. */
export const STUB = 1_000_000;
export function isStub(file: string): boolean { const b = Buffer.alloc(4), fd = openSync(file, 'r'); try { return readSync(fd, b, 0, 4, 60) === 4 && b.readUInt32BE() === STUB; } finally { closeSync(fd); } }

/** In the packaged app the library is a file beside this one, and outside the archive with everything else: the system can't load it from in there. */
const native = process.env.OUTLOOKOUT_BUNDLED ? { nativeBinding: path.join(__dirname.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked'), `sqlite-${process.platform}-${process.arch}.node`) } : {};
const quoted = (lock: Lock | null) => lock ? `'raw:${lock.key}${lock.mark}'` : "''";
/**
 * Open a file, and make it encrypted if it is new and there is a key. With a key, a file that anyone can read counts as damaged: it isn't what
 * was written here, and somebody may have put it there so that the mail that goes into it can be read.
 */
export function openRaw(file: string, lock: Lock | null, { lenient, plain, ...opts }: { readonly?: boolean; timeout?: number; /** It may be from before there was a key, and is then used as it is. */ plain?: boolean; /** Read encrypted pages that are damaged as well. Only for saving what is still right in them, where that can be checked by other means. */ lenient?: boolean } = {}): Sqlite.Database {
  const raw = new Sqlite(file, { timeout: 4000, ...opts, ...native });
  // The key comes before anything else, and the first thing that is read shows whether it is the right one.
  try {
    if (!lock || file === ':memory:') return raw;
    if (kindOf(file, lock) !== 'plain') raw.exec(`PRAGMA cipher='chacha20'; ${lenient ? 'PRAGMA hmac_check=0; ' : ''}PRAGMA key=${quoted(lock)}`);
    else if (!plain) throw Object.assign(new Error('It is not encrypted, though everything here should be'), { errcode: 26 });
    return raw;
  } catch (e) { raw.close(); throw e; }
}

export class Db {
  readonly raw: Sqlite.Database;
  readonly file: string;
  private statements = new Map<string, Sqlite.Statement<unknown[]>>();
  private depth = 0;

  /** The system keeps what it has read from a file as well, but of an encrypted one that saves only half of the work. So more of it is kept here. */
  constructor(file: string, opts: { shared?: boolean; incremental?: boolean; /** in KB */ cache?: number; lock?: Lock | null; lenient?: boolean; plain?: boolean } = {}) {
    this.file = file;
    this.raw = openRaw(file, opts.lock ?? null, { lenient: opts.lenient, plain: opts.plain });
    try {
      // One owner at a time. A second copy of the app, or a backup tool, can't write behind our back.
      if (!opts.shared) this.raw.exec('PRAGMA locking_mode=EXCLUSIVE');
      if (opts.incremental) this.raw.exec('PRAGMA auto_vacuum=INCREMENTAL');
      // Every commit is on disk before it is acknowledged. On macOS an ordinary fsync leaves data in the
      // drive's own cache, so ask for the real thing.
      this.raw.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA checkpoint_fullfsync=ON;
        PRAGMA foreign_keys=ON; PRAGMA cell_size_check=ON; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF; PRAGMA mmap_size=0;
        PRAGMA temp_store=MEMORY; PRAGMA cache_size=-${opts.cache ?? (opts.lock ? 128000 : 32000)}; PRAGMA journal_size_limit=67108864;`);
    } catch (e) { this.raw.close(); throw e; }
  }

  private prepare(sql: string, p: Param[]): Sqlite.Statement<unknown[]> {
    if (p.includes(undefined as never)) throw new TypeError(`Nothing was given for value ${p.indexOf(undefined as never) + 1} of ${sql.slice(0, 80)}`);
    let s = this.statements.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      if (this.statements.size > 300) this.statements.clear();
      this.statements.set(sql, s);
    }
    return s;
  }
  /** Have another file open beside this one, under a name. Null: only in memory. */
  attach(file: string | null, name: string, lock: Lock | null) { this.raw.prepare(`ATTACH DATABASE ? AS ${name} KEY ${quoted(file === null ? null : lock)}`).run(file ?? ':memory:'); }
  exec(sql: string) { this.raw.exec(sql); }
  run(sql: string, ...p: Param[]) { const r = this.prepare(sql, p).run(...p); return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) }; }
  get<T = Row>(sql: string, ...p: Param[]): T | undefined { return this.prepare(sql, p).get(...p) as T | undefined; }
  all<T = Row>(sql: string, ...p: Param[]): T[] { return this.prepare(sql, p).all(...p) as T[]; }

  /** All of it or none of it. Nested calls join the outer transaction. */
  tx<T>(fn: () => T extends Promise<unknown> ? never : T): T {
    if (this.depth) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const r = fn();
      this.raw.exec('COMMIT');
      return r;
    } catch (e) {
      if (this.raw.inTransaction) this.raw.exec('ROLLBACK');
      throw e;
    } finally { this.depth--; }
  }

  /** Real damage only. Not being able to look is an error, not a finding. */
  check(how: 'quick' | 'full'): string[] {
    try { return this.raw.prepare(how === 'quick' ? 'PRAGMA quick_check(5)' : 'PRAGMA integrity_check(10)').all().map(r => String(Object.values(r as Row)[0])).filter(r => r !== 'ok'); }
    catch (e) { if (isDamage(e)) return [(e as Error).message]; throw e; }
  }
  bytes(): number { return Number(this.get('PRAGMA page_count')!.page_count) * Number(this.get('PRAGMA page_size')!.page_size); }
  close() { this.statements.clear(); if (this.raw.open) this.raw.close(); }
}
