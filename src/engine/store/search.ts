import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { isDamage, kindOf, trouble, type Db, type Lock } from './db.ts';
import { encryptInPlace } from './sealing.ts';

const tick = () => new Promise<void>(r => setImmediate(r));
export interface SearchDoc { id: number; subject: string; sender: string; recipients: string; body: string; files: string }

/** Full-text search in its own file. It holds nothing that can't be regenerated, so any doubt means starting it again. */
export class SearchIndex {
  private db: Db;
  readonly file: string;
  /** Why search can't be used until the next start, if it can't. Everything else works without it. */
  off: string | null = null;
  private lock: Lock | null;
  constructor(db: Db, file: string, lock: Lock | null = null) { this.db = db; this.file = file; this.lock = lock; this.attach(false); }

  private attach(fresh: boolean): void {
    try {
      if (fresh) for (const s of ['', '-wal', '-shm']) rmSync(this.file + s, { force: true });
      // From before there was a key. If it can't be encrypted now, it is made again: anyone could read the words of every message in it.
      else if (this.lock && kindOf(this.file, this.lock) === 'plain') try { encryptInPlace(this.file, this.lock); } catch (e) { console.error('the search file is made again', (e as Error).message); return this.attach(true); }
      this.setup(this.file);
    } catch (e) {
      try { this.db.exec('DETACH DATABASE search'); } catch { /* it didn't get that far */ }
      // With a new search file, damage can only be in the index itself.
      if (isDamage(e)) { if (fresh) throw e; return this.attach(true); }
      // In use by another program, no space, no access: no reason to throw the file away. An empty stand-in keeps the rest going.
      this.off = trouble(e);
      this.setup(null);
    }
  }
  private setup(file: string | null) {
    this.db.attach(file, 'search', this.lock);
    this.db.exec(`PRAGMA search.journal_mode=WAL; PRAGMA search.synchronous=NORMAL; PRAGMA search.cache_size=-${this.lock ? 32000 : 2000};
      CREATE VIRTUAL TABLE IF NOT EXISTS search.fts USING fts5(subject, sender, recipients, body, files, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2 tokenchars '_'", prefix='2 3');
      CREATE TABLE IF NOT EXISTS search.info(key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;`);
    if (!file) return;
    let id = this.db.get<{ value: string }>("SELECT value FROM search.info WHERE key='id'")?.value;
    if (!id) { id = randomUUID(); this.db.run("INSERT INTO search.info VALUES('id', ?)", id); }
    // The index remembers which search file it filled. A different or new file means everything needs indexing again.
    if (this.db.get<{ value: string }>("SELECT value FROM kv WHERE key='search-file'")?.value !== id) {
      this.db.tx(() => { this.db.run('UPDATE messages SET index_state=0 WHERE index_state<>0'); this.db.run("INSERT INTO kv VALUES('search-file', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", id); });
    }
  }
  private reset() { try { this.db.exec('DETACH DATABASE search'); } catch { /* was never attached */ } this.attach(true); }

  add(docs: SearchDoc[]) {
    this.guard(() => this.db.tx(() => {
      for (const d of docs) {
        this.db.run('DELETE FROM search.fts WHERE rowid=?', d.id);
        this.db.run('INSERT INTO search.fts(rowid, subject, sender, recipients, body, files) VALUES(?,?,?,?,?,?)', d.id, d.subject, d.sender, d.recipients, d.body, d.files);
      }
    }));
  }
  /** Forget entries for deleted messages. */
  sweep(limit = 500) {
    if (this.off) return 0;
    const gone = this.db.all<{ id: number }>('SELECT id FROM search_gc LIMIT ?', limit);
    if (gone.length) this.guard(() => this.db.tx(() => { for (const g of gone) { this.db.run('DELETE FROM search.fts WHERE rowid=?', g.id); this.db.run('DELETE FROM search_gc WHERE id=?', g.id); } }));
    return gone.length;
  }
  /** Deleted messages leave their words behind until the index is tidied. In small steps, however big it is. */
  async compact(signal: AbortSignal) {
    if (this.off) return;
    while (!signal.aborted && this.sweep()) await tick();
    for (let n = -500; !signal.aborted; n = 500) {
      const before = Number(this.db.get('SELECT total_changes() n')!.n);
      this.guard(() => this.db.run("INSERT INTO search.fts(fts, rank) VALUES('merge', ?)", n));
      if (Number(this.db.get('SELECT total_changes() n')!.n) - before < 2) break;
      await tick();
    }
  }
  /** Do something with the search file. If that turns out to be damaged, start a new one and do it once more. */
  guard<T>(fn: () => T): T {
    try { return fn(); } catch (e) { if (!isDamage(e)) throw e; this.reset(); return fn(); }
  }
}
