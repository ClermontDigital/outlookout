import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

export type Param = SQLInputValue;
export type Row = Record<string, any>;

/** SQLITE_CORRUPT and SQLITE_NOTADB: the file itself is damaged, as opposed to a mistake in a query. */
export function isDamage(e: unknown): boolean {
  const code = (e as { errcode?: number })?.errcode;
  return code !== undefined && ((code & 0xff) === 11 || (code & 0xff) === 26);
}

export class Db {
  readonly raw: DatabaseSync;
  readonly file: string;
  private statements = new Map<string, StatementSync>();
  private depth = 0;

  constructor(file: string, opts: { shared?: boolean; incremental?: boolean } = {}) {
    this.file = file;
    this.raw = new DatabaseSync(file, { timeout: 4000 });
    try {
      // One owner at a time. A second copy of the app, or a backup tool, can't write behind our back.
      if (!opts.shared) this.raw.exec('PRAGMA locking_mode=EXCLUSIVE');
      if (opts.incremental) this.raw.exec('PRAGMA auto_vacuum=INCREMENTAL');
      // Every commit is on disk before it is acknowledged. On macOS an ordinary fsync leaves data in the
      // drive's own cache, so ask for the real thing.
      this.raw.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA checkpoint_fullfsync=ON;
        PRAGMA foreign_keys=ON; PRAGMA cell_size_check=ON; PRAGMA trusted_schema=OFF; PRAGMA mmap_size=0;
        PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32000; PRAGMA journal_size_limit=67108864;`);
    } catch (e) { this.raw.close(); throw e; }
  }

  private prepare(sql: string): StatementSync {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      if (this.statements.size > 300) this.statements.clear();
      this.statements.set(sql, s);
    }
    return s;
  }
  exec(sql: string) { this.raw.exec(sql); }
  run(sql: string, ...p: Param[]) { return this.prepare(sql).run(...p); }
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

  quickCheck(): string[] {
    try { return this.all<{ quick_check: string }>('PRAGMA quick_check(5)').map(r => r.quick_check).filter(r => r !== 'ok'); }
    catch (e) { return [(e as Error).message]; }
  }
  bytes(): number { return Number(this.get('PRAGMA page_count')!.page_count) * Number(this.get('PRAGMA page_size')!.page_size); }
  close() { this.statements.clear(); if (this.raw.isOpen) this.raw.close(); }
}
