import type * as T from '../../shared/types.ts';
import type { Db, Param, Row } from './db.ts';

/** As the triggers in grouping.ts number them. */
const FILTERS: Record<T.MessageFilter, number> = { all: 0, unread: 1, flagged: 2, attachments: 3, important: 4 };
const FITS = ['1', 'm.is_read=0', 'm.flag=1', 'm.has_attachments=1', 'm.importance=2'];
/** How many of the newest messages say who is in a conversation. */
const SPEAKERS = 12;
/** More than anyone has open at once. The first ones opened close again. */
const OPEN = 100;

interface Head { f: number; t: number; id: number; received: number }
interface Member { t: number; id: number; f: number; received: number; is_read: number; flag: number; importance: number; has_attachments: number; categories: string }
interface Members { here: Member[]; other: Member[] }
/** An opened conversation: its place among all of them, and its messages, newest first. */
interface Opened { at: number; f: number; t: number; received: number; all: { id: number; f: number }[] }

const newest = (a: { received: number; id: number }, b: { received: number; id: number }) => b.received - a.received || b.id - a.id;
const count = <X>(of: X[], is: (x: X) => unknown) => of.reduce((n, x) => is(x) ? n + 1 : n, 0);

export const grouped = (q: T.MessageQuery) => !!q.conversations && q.sort === 'date' && !q.search?.trim();

/**
 * A list with one row for each conversation. Counted in lines: a conversation is one, and one that is open is followed by a line for
 * each of its messages. All of it comes from what the database keeps up to date itself, so nothing here depends on how big the folder is,
 * except walking to a place in the middle, which goes along a narrow index from the nearer end.
 */
export class Conversations {
  private db: Db;
  private binned: () => number[];
  private inboxes: () => number[];
  constructor(db: Db, inboxes: () => number[], binned: () => number[]) { this.db = db; this.inboxes = inboxes; this.binned = binned; }

  private folders(q: T.MessageQuery) { return q.folder === 'inboxes' ? this.inboxes() : [q.folder]; }
  private fits(q: T.MessageQuery) { return q.keep === undefined ? FITS[FILTERS[q.filter]]! : `(${FITS[FILTERS[q.filter]]} OR m.id=${Number(q.keep)})`; }
  /** The conversation of a message that only stays because it is being read: as it is with that one in it, and what the table has of it. */
  private kept(q: T.MessageQuery): Head & { was?: Head } | null {
    if (q.keep === undefined) return null;
    const m = this.db.get<Head>(`SELECT m.folder_id f, m.thread t, m.id, m.received FROM grouped m WHERE m.id=? AND NOT (${FITS[FILTERS[q.filter]]})`, q.keep); if (!m || !this.folders(q).includes(m.f)) return null;
    const was = this.db.get<Head>('SELECT folder_id f, thread t, id, received FROM conversations WHERE folder_id=? AND filter=? AND thread=?', m.f, FILTERS[q.filter], m.t);
    return { ...(was && newest(was, m) < 0 ? was : m), was };
  }
  private total(q: T.MessageQuery) { const k = this.kept(q); return Number(k && !k.was) + this.db.get<{ n: number }>('SELECT COALESCE(SUM(n),0) n FROM conversation_counts WHERE filter=? AND folder_id IN (SELECT value FROM json_each(?))', FILTERS[q.filter], JSON.stringify(this.folders(q)))!.n; }
  /** How many are newer than this: from that moment on, or before a message in the order of the list. */
  private newer(q: T.MessageQuery, folders: number[], received: number, id = -1) { return this.before(q, folders, [{ received, id }])[0]!; }
  /** The same for several, newest first. Each goes on from the one before, so all of them take one walk. */
  private before(q: T.MessageQuery, folders: number[], of: { received: number; id: number }[]): number[] {
    const k = this.kept(q); let n = 0, last = { received: Number.MAX_SAFE_INTEGER, id: 0 };
    return of.map(m => {
      const after = (h?: Head | null) => Number(!!h && newest(h, m) < 0);
      for (const f of folders) n += this.db.get<{ n: number }>('SELECT COUNT(*) n FROM conversations WHERE folder_id=? AND filter=? AND (received,id)>(?,?) AND (received,id)<=(?,?)', f, FILTERS[q.filter], m.received, m.id, last.received, last.id)!.n;
      last = m; return n + after(k) - after(k?.was);
    });
  }
  private heads(q: T.MessageQuery, offset: number, limit: number): Head[] {
    const folders = this.folders(q), total = this.total(q), n = Math.min(limit, total - offset), k = this.kept(q);
    if (n <= 0 || !folders.length) return [];
    if (!k) return this.walk(q, folders, total, offset, n);
    const before = this.newer(q, folders, k.received, k.id), at = (q.desc ? before : total - 1 - before) - offset, here = at >= 0 && at < n;
    return this.walk(q, folders, total - 1, at < 0 ? offset - 1 : offset, here ? n - 1 : n, k.t).toSpliced(here ? at : 0, 0, ...(here ? [k] : []));
  }
  private walk(q: T.MessageQuery, folders: number[], total: number, offset: number, n: number, except?: number): Head[] {
    const back = offset > total / 2, d = q.desc !== back ? 'DESC' : 'ASC';
    const rows = this.db.all<Head>(`${folders.map(() => `SELECT folder_id f, thread t, id, received FROM conversations WHERE folder_id=? AND filter=?${except === undefined ? '' : ` AND thread<>${except}`}`).join(' UNION ALL ')} ORDER BY received ${d}, id ${d} LIMIT ? OFFSET ?`,
      ...folders.flatMap((f): Param[] => [f, FILTERS[q.filter]]), n, back ? total - offset - n : offset);
    return back ? rows.reverse() : rows;
  }
  /** The messages of these conversations, newest first: those in the folder and, if wanted, those elsewhere that aren't copies of them or thrown away. */
  private members(q: T.MessageQuery, heads: Head[]): Map<number, Members> {
    const home = new Map(heads.map(h => [h.t, h.f])), out = new Map<number, Members>(heads.map(h => [h.t, { here: [], other: [] }])), bin = new Set(q.others ? this.binned() : []);
    const rows = this.db.all<Member>(`SELECT m.thread t, m.id, m.folder_id f, m.received, m.is_read, m.flag, m.importance, m.has_attachments, m.categories FROM json_each(?) h CROSS JOIN grouped m ON m.thread=h.value
      WHERE ${this.fits(q)}${q.others ? '' : ' AND m.folder_id IN (SELECT value FROM json_each(?))'}`, JSON.stringify(heads.map(h => h.t)), ...(q.others ? [] : [JSON.stringify([...new Set(home.values())])]));
    for (const r of rows) { const g = out.get(r.t)!; if (r.f === home.get(r.t)) g.here.push(r); else if (!bin.has(r.f)) g.other.push(r); }
    for (const g of out.values()) g.here.sort(newest);
    const mixed = [...out.values()].filter(g => g.other.length);
    if (mixed.length) {
      const names = this.pick<{ id: number; k: string }>('id, message_id k', mixed.flatMap(g => [...g.here, ...g.other]).map(m => m.id), ' AND message_id IS NOT NULL');
      for (const g of mixed) { const seen = new Set(g.here.map(m => names.get(m.id)?.k)); seen.delete(undefined); g.other = g.other.sort((a, b) => a.f - b.f || newest(a, b)).filter(m => { const k = names.get(m.id)?.k; return k === undefined || !seen.has(k) && !!seen.add(k); }).sort(newest); }
    }
    return out;
  }
  private pick<R extends { id: number }>(what: string, ids: number[], and = ''): Map<number, R> { return new Map(this.db.all<R>(`SELECT ${what} FROM messages m WHERE m.id IN (SELECT value FROM json_each(?))${and}`, JSON.stringify(ids)).map(r => [r.id, r])); }

  private last: { key: string; opened: Opened[] } | null = null;
  /** Where the opened ones are. The same until anything at all changes. */
  private opened(q: T.MessageQuery): Opened[] {
    const open = q.open?.slice(-OPEN) ?? []; if (!open.length) return [];
    const folders = this.folders(q), key = JSON.stringify([folders, q.filter, q.desc, q.others, open, q.keep, this.db.get<{ n: number }>('SELECT total_changes() n')!.n]);
    if (this.last?.key === key) return this.last.opened;
    const k = this.kept(q), heads = this.db.all<Head>('SELECT c.folder_id f, c.thread t, c.id, c.received FROM json_each(?) o CROSS JOIN json_each(?) l CROSS JOIN conversations c ON c.folder_id=l.value AND c.filter=? AND c.thread=o.value', JSON.stringify([...new Set(open)]), JSON.stringify(folders), FILTERS[q.filter]).filter(h => h.t !== k?.t);
    if (k && open.includes(k.t)) heads.push(k);
    const members = this.members(q, heads.sort(newest)), total = this.total(q), above = this.before(q, folders, heads);
    const opened = heads.map((h, i) => { const m = members.get(h.t)!, before = above[i]!; return { at: q.desc ? before : total - 1 - before, f: h.f, t: h.t, received: h.received, all: [...m.here, ...m.other].sort(newest) }; }).filter(o => o.all.length > 1).sort((a, b) => a.at - b.at);
    this.last = { key, opened };
    return opened;
  }

  layout(q: T.MessageQuery, dates: { key: string; label: string; from: number }[]): T.ListLayout {
    const folders = this.folders(q), total = this.total(q), opened = this.opened(q);
    let above = 0;
    const groups = dates.map(({ key, label, from }) => {
      const upTo = from ? this.newer(q, folders, from) : total, conversations = upTo - above; above = upTo;
      return { key, label, from, conversations, count: conversations };
    });
    let line = 0;
    const open = opened.map(o => { const row = o.at + line; line += o.all.length; groups.find(g => o.received >= g.from)!.count += o.all.length; return { row, lines: o.all.length }; });
    const shown = groups.filter(g => g.count).map(({ from: _, ...g }) => g);
    return { total: total + line, conversations: total, groups: q.desc ? shown : shown.reverse(), opened: open };
  }
  /** These lines, as runs of conversations and of messages in an open one. */
  private lines(q: T.MessageQuery, offset: number, limit: number): ({ from: number; n: number } | { of: Opened; all: Opened['all'] })[] {
    const out: ReturnType<Conversations['lines']> = [], end = offset + limit;
    let line = 0, at = 0; // the next line, and the next conversation
    const run = (n: number) => { const a = Math.max(offset, line), b = Math.min(end, line + n); if (b > a) out.push({ from: at + a - line, n: b - a }); line += n; at += n; };
    for (const o of this.opened(q)) {
      if (line >= end) return out;
      run(o.at + 1 - at);
      const all = o.all.slice(Math.max(0, offset - line), Math.max(0, end - line)); if (all.length) out.push({ of: o, all });
      line += o.all.length;
    }
    if (line < end) run(Math.max(0, this.total(q) - at));
    return out;
  }
  page(q: T.MessageQuery, offset: number, limit: number, read: (ids: number[]) => T.MessageRow[]): T.MessageRow[] {
    const lines = this.lines(q, offset, Math.min(limit, 1000)), heads = lines.map(l => 'of' in l ? [] : this.heads(q, l.from, l.n)), all = heads.flat(), members = this.members(q, all), open = new Set(this.opened(q).map(o => o.t));
    const rows = new Map(read([...all.map(h => h.id), ...lines.flatMap(l => 'of' in l ? l.all.map(m => m.id) : [])]).map(r => [r.id, r]));
    const many = all.filter(h => { const m = members.get(h.t)!; return m.here.length + m.other.length > 1; }), who = this.people(q, many.map(h => members.get(h.t)!));
    const about = new Map(many.map((h, i): [number, T.Conversation] => {
      const { here, other } = members.get(h.t)!, marks: Record<string, number> = {};
      for (const m of here) if (m.categories !== '[]') for (const c of new Set(JSON.parse(m.categories) as string[])) marks[c] = (marks[c] ?? 0) + 1;
      return [h.t, { id: h.t, ids: here.map(m => m.id), others: other.length, people: who[i]!, unread: count(here, m => !m.is_read), flagged: here.filter(m => m.flag === 1).map(m => m.id), done: here.filter(m => m.flag === 2).map(m => m.id), attachments: count(here, m => m.has_attachments), important: count(here, m => m.importance === 2), categories: marks, open: open.has(h.t) }];
    }));
    return lines.flatMap((l, i) => 'of' in l ? l.all.flatMap(m => { const r = rows.get(m.id); return r ? { ...r, within: { id: l.of.t, elsewhere: m.f !== l.of.f } } : []; })
      : heads[i]!.flatMap(h => { const r = rows.get(h.id), c = about.get(h.t); return r ? c ? { ...r, conversation: c } : r : []; }));
  }
  /** Everyone in these conversations, those who wrote last first. Where people look for whom they wrote to, it's those. */
  private people(q: T.MessageQuery, of: Members[]): string[][] {
    const sent = q.folder !== 'inboxes' && !!this.db.get("SELECT 1 FROM folders WHERE id=? AND role IN ('sent','drafts','outbox')", q.folder), some = of.map(m => [...m.here, ...m.other].sort(newest).slice(0, SPEAKERS));
    const names = this.pick<Row & { id: number }>('id, folder_id f, from_name, from_addr, to_text', some.flat().map(m => m.id));
    return some.map(ms => [...new Set(ms.flatMap(m => { const r = names.get(m.id)!; return sent ? (r.to_text as string).split('; ') : r.from_name || r.from_addr; }).filter(Boolean))]);
  }
  /** Every message in this list that these lines stand for. One from another folder is only shown, so it isn't among them. */
  ids(q: T.MessageQuery, offset: number, limit: number): number[] {
    return [...new Set(this.lines(q, offset, limit).flatMap(l => {
      if ('of' in l) return l.all.filter(m => m.f === l.of.f).map(m => m.id);
      const heads = this.heads(q, l.from, l.n), members = this.members({ ...q, others: false }, heads);
      return heads.flatMap(h => members.get(h.t)!.here.map(m => m.id));
    }))];
  }
  /** All that is shown below the open conversations. */
  below(q: T.MessageQuery): number[] { return this.opened(q).flatMap(o => o.all.map(m => m.id)); }
  /** The line a message is on. head: the one of its conversation, also when that is open. 'around': and also when the message is in another folder and only shown with it. */
  locate(q: T.MessageQuery, id: number, head: boolean | 'around' = false): number {
    const opened = this.opened(q); let line = 0;
    for (const o of opened) { const i = head ? -1 : o.all.findIndex(m => m.id === id); if (i >= 0) return o.at + line + 1 + i; line += o.all.length; }
    const folders = this.folders(q), k = this.kept(q), m = this.db.get<{ f: number; t: number }>(`SELECT m.folder_id f, m.thread t FROM grouped m WHERE m.id=? AND ${this.fits(q)}`, id); if (!m) return -1;
    const near = folders.includes(m.f) ? [m.f] : head === 'around' && q.others && !this.binned().includes(m.f) ? folders : [];
    const c = m.t === k?.t ? k : near.map(f => this.db.get<Head>('SELECT received, id FROM conversations WHERE folder_id=? AND filter=? AND thread=?', f, FILTERS[q.filter], m.t)).find(Boolean); if (!c || !near.length) return -1;
    const before = this.newer(q, folders, c.received, c.id), at = q.desc ? before : this.total(q) - 1 - before;
    return at + opened.reduce((n, o) => o.at < at ? n + o.all.length : n, 0);
  }
}
