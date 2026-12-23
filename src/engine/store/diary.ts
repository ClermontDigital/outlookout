import { existsSync, readFileSync, renameSync } from 'node:fs';
import type { Db, Row } from './db.ts';
import { writeAtomic } from './files.ts';

const TABLES = ['events', 'contacts', 'tasks', 'invites'];
/** What a server has too comes back from there. */
const HERE = "account_id IN (SELECT id FROM accounts WHERE kind<>'graph' AND removed=0)";

/**
 * A second copy of the calendar, contacts and tasks that are kept only on this computer. Mail can be read back from the
 * content files when the index and its backups are gone, and this is what does it for the rest. It's plain text on purpose.
 */
export class Diary {
  private db: Db;
  private file: string;
  private written = 0;
  constructor(db: Db, file: string) {
    this.db = db; this.file = file;
    db.exec(`CREATE TEMP TABLE diary_changes(n INTEGER NOT NULL); INSERT INTO diary_changes VALUES(${Number(!existsSync(file))});
      ${TABLES.flatMap(t => ['INSERT', 'UPDATE', 'DELETE'].map(what => `CREATE TEMP TRIGGER diary_${t}_${what} AFTER ${what} ON main.${t} BEGIN UPDATE diary_changes SET n=n+1; END;`)).join('\n')}`);
  }
  /** Write it again if anything has changed. Not being able to is no reason for anything else to fail: it's tried again next time. */
  save() {
    const n = this.db.get<{ n: number }>('SELECT n FROM diary_changes')!.n; if (n === this.written) return;
    try {
      const all = Object.fromEntries(TABLES.map(t => [t, this.db.all(`SELECT * FROM ${t} WHERE ${HERE}`)]));
      if (existsSync(this.file) || Object.values(all).some(x => x.length)) writeAtomic(this.file, JSON.stringify({ version: 1, zone: this.db.get<{ value: string }>("SELECT value FROM kv WHERE key='pim:zone'")?.value ?? null, ...all }));
      this.written = n;
    } catch (e) { console.error('could not save the copy of the calendar', (e as Error).message); }
  }
  /** It makes no sense, and may still be of use to somebody. */
  setAside() { try { renameSync(this.file, `${this.file}.damaged`); } catch { /* it stays where it is until it is written again */ } }
  /** After the index was replaced by an older one or a new one. This copy is newer, so it goes instead of what an older one has. */
  restore() {
    if (!existsSync(this.file)) return;
    const { db } = this, p = JSON.parse(readFileSync(this.file, 'utf8')) as { zone: string | null } & Record<string, Row[]>;
    db.tx(() => {
      const accounts = new Set(db.all<{ id: string }>("SELECT id FROM accounts WHERE kind<>'graph' AND removed=0").map(a => a.id)), at = new Map<number, number>();
      for (const t of TABLES) {
        if (!Array.isArray(p[t])) continue;
        db.run(`DELETE FROM ${t} WHERE ${HERE}`);
        const columns = new Set(db.all<{ name: string }>(`PRAGMA table_info(${t})`).map(c => c.name));
        // A series goes in before the dates of it that were changed.
        for (const r of p[t]!.filter(r => accounts.has(r.account_id)).sort((a, b) => Number(a.series != null) - Number(b.series != null))) {
          const was = r.id as number | undefined, taken = was !== undefined && db.get(`SELECT 1 FROM ${t} WHERE id=?`, was), set = Object.entries(r).filter(([k]) => columns.has(k) && !(k === 'id' && taken)).map(([k, v]) => [k, k === 'series' && v !== null ? at.get(v as number) ?? null : v] as const);
          const id = Number(db.run(`INSERT INTO ${t}(${set.map(([k]) => k).join(',')}) VALUES(${set.map(() => '?').join(',')})`, ...set.map(([, v]) => v)).lastInsertRowid);
          if (t === 'events' && was !== undefined) at.set(was, id);
        }
      }
      if (p.zone) db.run("INSERT INTO kv VALUES('pim:zone',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", p.zone);
    });
  }
}
