import { statfsSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

export type Param = SQLInputValue;
/** For questions about accounts a: only somebody's own, not the shared mailboxes. See isShared in shared/accounts.ts. */
export const OWN = "json_extract(a.config,'$.sharedFrom') IS NULL";
export type Row = Record<string, any>;

/**
 * SQLITE_CORRUPT and SQLITE_NOTADB: the file itself is damaged. Everything else (no access, disk full, locked by a virus
 * scanner, out of memory) passes, and must never be a reason to repair, replace or give up on anything.
 */
export function isDamage(e: unknown): boolean {
  const code = (e as { errcode?: number })?.errcode;
  return code !== undefined && ((code & 0xff) === 11 || (code & 0xff) === 26);
}

/** The disk or a file on it got in the way: full, locked, not allowed. The work itself is fine and can be done later. */
export function isStorage(e: unknown): boolean {
  const x = e as { errcode?: number; code?: string; syscall?: string } | null | undefined;
  return x?.errcode !== undefined || (/^E(NOSPC|DQUOT|ROFS|IO|MFILE|ACCES|PERM|BUSY|AWAY)$/.test(x?.code ?? '') && x?.syscall !== 'connect');
}

/** Where the mail is, to tell a full disk from other reasons a file can't be opened. */
let place = '';
export const keptIn = (dir: string) => { place = dir; };
const crammed = () => { try { const d = statfsSync(place); return d.bavail * d.bsize < 2 ** 20; } catch { return false; } };

/** What went wrong with a file, in words for the person using the app. */
export function trouble(e: unknown, next = ' and Outlookout will carry on by itself'): string {
  const code = ((e as { errcode?: number })?.errcode ?? 0) & 0xff, sys = (e as { code?: string })?.code;
  if (sys === 'EAWAY') return (e as Error).message;
  if (code === 13 || sys === 'ENOSPC' || (code === 14 || code === 10) && crammed()) return `This computer's disk is full. Free up some space${next}.`;
  if (code === 14 || code === 8 || code === 3 || /^E(ACCES|PERM|ROFS)$/.test(sys ?? '')) return 'Outlookout isn\'t being allowed to use its mail files. A backup or antivirus program may have them open.';
  if (code === 5 || code === 6 || sys === 'EBUSY') return 'Another program has Outlookout\'s mail files open.';
  if (code === 11 || code === 26) return 'Something in Outlookout\'s mail files is damaged. It is being repaired now, and no mail is thrown away.';
  return `Outlookout can't use its mail files right now (${(e as Error)?.message ?? e}).`;
}

export class Db {
  readonly raw: DatabaseSync;
  readonly file: string;
  private statements = new Map<string, StatementSync>();
  private depth = 0;

  constructor(file: string, opts: { shared?: boolean; incremental?: boolean; /** in KB */ cache?: number } = {}) {
    this.file = file;
    this.raw = new DatabaseSync(file, { timeout: 4000 });
    try {
      // One owner at a time. A second copy of the app, or a backup tool, can't write behind our back.
      if (!opts.shared) this.raw.exec('PRAGMA locking_mode=EXCLUSIVE');
      if (opts.incremental) this.raw.exec('PRAGMA auto_vacuum=INCREMENTAL');
      // Every commit is on disk before it is acknowledged. On macOS an ordinary fsync leaves data in the
      // drive's own cache, so ask for the real thing.
      this.raw.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA checkpoint_fullfsync=ON;
        PRAGMA foreign_keys=ON; PRAGMA cell_size_check=ON; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF; PRAGMA mmap_size=0;
        PRAGMA temp_store=MEMORY; PRAGMA cache_size=-${opts.cache ?? 32000}; PRAGMA journal_size_limit=67108864;`);
    } catch (e) { this.raw.close(); throw e; }
  }

  private prepare(sql: string, write = false): StatementSync {
    const key = write ? `${sql};` : sql;
    let s = this.statements.get(key);
    if (!s) {
      s = this.raw.prepare(sql);
      // The search tables use row numbers beyond what a JavaScript number holds, and Node refuses to report those as one.
      if (write) s.setReadBigInts(true);
      if (this.statements.size > 300) this.statements.clear();
      this.statements.set(key, s);
    }
    return s;
  }
  exec(sql: string) { this.raw.exec(sql); }
  run(sql: string, ...p: Param[]) { const r = this.prepare(sql, true).run(...p); return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }; }
  get<T = Row>(sql: string, ...p: Param[]): T | undefined { return this.prepare(sql).get(...p) as T | undefined; }
  all<T = Row>(sql: string, ...p: Param[]): T[] { return this.prepare(sql).all(...p) as T[]; }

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
      if (this.raw.isTransaction) this.raw.exec('ROLLBACK');
      throw e;
    } finally { this.depth--; }
  }

  /** Real damage only. Not being able to look is an error, not a finding. */
  check(how: 'quick' | 'full'): string[] {
    try { return this.raw.prepare(how === 'quick' ? 'PRAGMA quick_check(5)' : 'PRAGMA integrity_check(10)').all().map(r => String(Object.values(r)[0])).filter(r => r !== 'ok'); }
    catch (e) { if (isDamage(e)) return [(e as Error).message]; throw e; }
  }
  bytes(): number { return Number(this.get('PRAGMA page_count')!.page_count) * Number(this.get('PRAGMA page_size')!.page_size); }
  close() { this.statements.clear(); if (this.raw.isOpen) this.raw.close(); }
}
