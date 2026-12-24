import { Db } from '../../src/engine/store/db.ts';
import { migrate } from '../../src/engine/store/schema.ts';
import { lockOf } from './mailbox.ts';

/** Turns a mailbox index into what an earlier version of Outlookout left behind: everything added since goes, indexes dropped since come back, the rest stays as it is. */
export function older(file: string, version: number): Db {
  const db = new Db(file, { lock: lockOf(file) }), was = new Db(':memory:'); migrate(was, version);
  const names = (d: Db, type: string) => d.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type=? AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'", type).map(r => r.name);
  const columns = (d: Db, table: string) => d.all<{ name: string }>(`PRAGMA table_info(${table})`).map(r => r.name);
  for (const type of ['index', 'trigger', 'table']) { const keep = new Set(names(was, type)); for (const n of names(db, type)) if (!keep.has(n)) db.exec(`DROP ${type} ${n}`); }
  for (const t of names(was, 'table')) { const keep = new Set(columns(was, t)); for (const c of columns(db, t)) if (!keep.has(c)) db.exec(`ALTER TABLE ${t} DROP COLUMN ${c}`); }
  const have = new Set(names(db, 'index')); for (const i of was.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL")) if (!have.has(i.name)) db.exec(i.sql);
  db.exec(`DELETE FROM kv WHERE key='conversations'; PRAGMA user_version=${version}`); was.raw.close();
  return db;
}
