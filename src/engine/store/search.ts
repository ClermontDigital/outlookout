import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { Db, Param } from './db.ts';
import { isDamage, trouble } from './db.ts';

const tick = () => new Promise<void>(r => setImmediate(r));
export interface SearchDoc { id: number; subject: string; sender: string; recipients: string; body: string; files: string }

/** Full-text search in its own file. It holds nothing that can't be regenerated, so any doubt means starting it again. */
export class SearchIndex {
  private db: Db;
  readonly file: string;
  /** Why search can't be used until the next start, if it can't. Everything else works without it. */
  off: string | null = null;
  constructor(db: Db, file: string) { this.db = db; this.file = file; this.attach(false); }

  private attach(fresh: boolean): void {
    try {
      if (fresh) for (const s of ['', '-wal', '-shm']) rmSync(this.file + s, { force: true });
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
    this.db.run('ATTACH DATABASE ? AS search', file ?? ':memory:');
    this.db.exec(`PRAGMA search.journal_mode=WAL; PRAGMA search.synchronous=NORMAL;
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

export interface ParsedSearch { fts: string; where: string[]; params: Param[] }
const DAY = 86_400_000;
const midnight = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;

function dateRange(v: string): [number, number] | null {
  const t = midnight(), now = new Date(), s = v.toLowerCase().replace(/["_]/g, ' ').trim();
  const back = (days: number) => midnight(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days));
  const week = back((now.getDay() + 6) % 7);
  const named: Record<string, [number, number]> = {
    today: [t, t + DAY * 2], yesterday: [back(1), t], 'this week': [week, Infinity], 'last week': [midnight(new Date(week - 6.5 * DAY)), week],
    'this month': [new Date(now.getFullYear(), now.getMonth()).getTime(), Infinity], 'last month': [new Date(now.getFullYear(), now.getMonth() - 1).getTime(), new Date(now.getFullYear(), now.getMonth()).getTime()],
    'this year': [new Date(now.getFullYear(), 0).getTime(), Infinity], 'last year': [new Date(now.getFullYear() - 1, 0).getTime(), new Date(now.getFullYear(), 0).getTime()],
  };
  if (named[s]) return named[s];
  const m = /^(>=|<=|>|<)?\s*(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?$/.exec(s) ?? (() => {
    const x = /^(>=|<=|>|<)?\s*(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s); // day/month/year or month/day/year, as this computer writes it
    if (!x) return null;
    const dayFirst = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'numeric' }).formatToParts(new Date(2020, 11, 25)).find(p => p.type === 'day' || p.type === 'month')!.type === 'day';
    return [x[0], x[1], x[4], dayFirst ? x[3] : x[2], dayFirst ? x[2] : x[3]] as unknown as RegExpExecArray;
  })();
  if (!m) return null;
  const [y, mo, d] = [Number(m[2]), m[3] ? Number(m[3]) - 1 : null, m[4] ? Number(m[4]) : null];
  const from = new Date(y, mo ?? 0, d ?? 1).getTime();
  const to = d !== null ? new Date(y, mo!, d + 1).getTime() : mo !== null ? new Date(y, mo + 1).getTime() : new Date(y + 1, 0).getTime();
  return m[1] === '>' ? [to, Infinity] : m[1] === '>=' ? [from, Infinity] : m[1] === '<' ? [-Infinity, from] : m[1] === '<=' ? [-Infinity, to] : [from, to];
}

/** Outlook's search language. Anything it doesn't recognise is treated as words to look for, never as an error. */
export function parseSearch(text: string): ParsedSearch {
  const fts: string[] = [], where: string[] = [], params: Param[] = [];
  const columns: Record<string, string> = { from: 'sender', to: 'recipients', cc: 'recipients', subject: 'subject', body: 'body', attachment: 'files', attachments: 'files' };
  const words = (v: string, column?: string, exact = false) => {
    const parts = (exact ? [v] : v.split(/\s+/)).map(w => w.trim()).filter(w => /[\p{L}\p{N}]/u.test(w));
    return parts.map(w => (column ? `{${column}} : ` : '') + quote(w) + (exact ? '' : '*'));
  };
  const re = /(-|not\s+)?(?:([a-z]+):\s*)?(?:"([^"]*)"|\(([^)]*)\)|([^\s"()]+))/gi;
  let or = false;
  for (const m of text.matchAll(re)) {
    const negative = Boolean(m[1]), key = m[2]?.toLowerCase(), exact = m[3] !== undefined, value = (m[3] ?? m[4] ?? m[5] ?? '').trim();
    if (!key && /^(and|or)$/i.test(value) && !exact) { or = /^or$/i.test(value); continue; }
    if (!value) continue;
    const cond = (sql: string, ...p: Param[]) => { where.push(negative ? `NOT (${sql})` : sql); params.push(...p); };
    const yes = !/^(no|false|0)$/i.test(value);
    if (key === 'hasattachment' || key === 'hasattachments') { cond(`m.has_attachments=${yes ? 1 : 0}`); continue; }
    if (key === 'is' || key === 'read' || key === 'isread') {
      const v = key === 'is' ? value.toLowerCase() : yes ? 'read' : 'unread';
      if (v === 'read' || v === 'unread') { cond(`m.is_read=${v === 'read' ? 1 : 0}`); continue; }
      if (v === 'flagged') { cond('m.flag=1'); continue; }
      if (v === 'important') { cond('m.importance=2'); continue; }
    }
    if (key === 'isflagged' || key === 'flagged') { cond(yes ? 'm.flag=1' : 'm.flag<>1'); continue; }
    if (key === 'importance') { cond('m.importance=?', /high/i.test(value) ? 2 : /low/i.test(value) ? 0 : 1); continue; }
    if (key === 'category') { cond('EXISTS(SELECT 1 FROM json_each(m.categories) WHERE value LIKE ?)', `%${value}%`); continue; }
    if (key === 'received' || key === 'sent' || key === 'date') {
      const r = dateRange(value);
      if (r) { cond('m.received>=? AND m.received<?', Number.isFinite(r[0]) ? r[0] : 0, Number.isFinite(r[1]) ? r[1] : Number.MAX_SAFE_INTEGER); continue; }
    }
    if (key === 'size' || key === 'messagesize') {
      const s = /^(>=?|<=?)?(\d+)\s*(kb|mb|gb)?$/i.exec(value);
      if (s) { cond(`m.size${s[1] ?? '>='}?`, Number(s[2]) * ({ kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[s[3]?.toLowerCase() ?? ''] ?? 1)); continue; }
    }
    const terms = words(key && !columns[key] ? `${key}:${value}` : value, key ? columns[key] : undefined, exact);
    if (!terms.length) continue;
    const group = terms.length > 1 ? `(${terms.join(' AND ')})` : terms[0]!;
    if (negative) { where.push('m.id NOT IN (SELECT rowid FROM search.fts WHERE fts MATCH ?)'); params.push(group); }
    else { fts.push(fts.length ? (or ? 'OR' : 'AND') + ' ' + group : group); }
    or = false;
  }
  return { fts: fts.join(' '), where, params };
}
