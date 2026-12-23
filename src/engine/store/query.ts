import type { SearchWord } from '../../shared/found.ts';
import type { Param } from './db.ts';

/** `notes` say what couldn't be made sense of and was left out. `place` is set when the search names a folder itself. */
export interface ParsedSearch { sql: string; params: Param[]; words: SearchWord[]; notes: string[]; place: boolean }
export interface SearchHelp { /** The folders someone means by a name. */ folders?: (name: string) => number[]; categories?: string[]; now?: Date; locale?: string }

// ---- dates -------------------------------------------------------------------------------------
type Range = [from: number, to: number];
const COUNT: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
const names = new Map<string, string[]>();
/** Which month or weekday a word is, in English or this computer's language, in full or shortened to three letters or more. */
function nameOf(word: string, what: 'month' | 'weekday', locale?: string): number {
  const w = word.replace(/\.$/, ''); if (!/^\p{L}{3,}$/u.test(w)) return -1;
  for (const l of ['en', locale]) {
    let list = names.get(what + l);
    if (!list) { const f = new Intl.DateTimeFormat(l, { [what]: 'long' }); names.set(what + l, list = Array.from({ length: what === 'month' ? 12 : 7 }, (_, i) => f.format(what === 'month' ? new Date(2024, i, 1) : new Date(2024, 0, 7 + i)).toLowerCase())); }
    const i = list.findIndex(n => n.startsWith(w)); if (i >= 0) return i;
  }
  return -1;
}
const dayFirst = (locale?: string) => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'numeric' }).formatToParts(new Date(2020, 11, 25)).find(p => p.type === 'day' || p.type === 'month')!.type === 'day';

/** One day, week, month or year. Without a year it's the latest one that has begun. */
function period(s: string, now: Date, locale?: string): Range | null {
  const y = now.getFullYear(), mo = now.getMonth(), d = now.getDate(), at = (y: number, m = 0, d = 1) => new Date(y, m, d).getTime();
  const days = (n: number, long = 1): Range => [at(y, mo, d - n), at(y, mo, d - n + long)], monday = (now.getDay() + 6) % 7;
  const unit = (u: string, n: number): Range => u === 'day' ? days(n) : u === 'week' ? days(monday + 7 * n, 7) : u === 'month' ? [at(y, mo - n), at(y, mo - n + 1)] : [at(y - n), at(y - n + 1)];
  if (s === 'today') return days(0);
  if (s === 'yesterday') return days(1);
  let m = /^(this|current|last|previous) (week|month|year)$/.exec(s);
  if (m) return unit(m[2]!, /^[lp]/.test(m[1]!) ? 1 : 0);
  m = /^(?:last|past|previous) (?:(\d{1,4}|two|three|four|five|six) )?(day|week|month|year)s?$/.exec(s);
  if (m) { const n = Number(m[1] ?? 1) || COUNT[m[1]!]!; return [m[2] === 'day' ? at(y, mo, d - n) : m[2] === 'week' ? at(y, mo, d - 7 * n) : m[2] === 'month' ? at(y, mo - n, d) : at(y - n, mo, d), Infinity]; }
  m = /^(\d{1,4}|an?|one|two|three|four|five|six) (day|week|month|year)s? ago$/.exec(s);
  if (m) return unit(m[2]!, Number(m[1]) || COUNT[m[1]!] || 0);

  const words = s.split(' '), which = words[0] === 'this' || words[0] === 'last' ? words.shift() : undefined;
  if (words.length === 1) { const w = nameOf(words[0]!, 'weekday', locale); if (w >= 0) return days((now.getDay() - w + 7) % 7 || (which === 'last' ? 7 : 0)); }
  const day = (year: number | undefined, month: number, date: number): Range | null => {
    const full = year === undefined ? (at(y, month, date) > now.getTime() ? y - 1 : y) : year < 70 ? 2000 + year : year < 100 ? 1900 + year : year, t = new Date(full, month, date);
    return full >= 1900 && full < 3000 && t.getMonth() === month && t.getDate() === date ? [t.getTime(), at(full, month, date + 1)] : null;
  };
  const month = (year: number | undefined, m: number): Range | null => { const first = m >= 0 && m < 12 ? day(year, m, 1) : null; if (!first) return null; const t = new Date(first[0]); return [first[0], at(t.getFullYear(), m + 1)]; };
  const named = words.findIndex(w => nameOf(w, 'month', locale) >= 0), rest = words.filter((_, i) => i !== named), n = rest.map(Number);
  if (named >= 0 && rest.length <= 2 && rest.every(w => /^\d{1,4}$/.test(w))) {
    const m = nameOf(words[named]!, 'month', locale);
    if (!n.length) return month(which === 'last' && m === mo ? y - 1 : undefined, m);
    if (n.length === 1) return n[0]! > 31 ? month(n[0], m) : day(undefined, m, n[0]!);
    return n[0]! > 31 ? day(n[0], m, n[1]!) : rest[1]!.length > 1 ? day(n[1], m, n[0]!) : null;
  }
  if (which) return null;
  let x = /^(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?$/.exec(s);
  if (x) { const year = Number(x[1]); return x[3] ? day(year, Number(x[2]) - 1, Number(x[3])) : x[2] ? month(year, Number(x[2]) - 1) : year >= 1900 && year < 3000 ? [at(year), at(year + 1)] : null; }
  x = /^(\d{1,2})[-/.](\d{4})$/.exec(s);
  if (x) return month(Number(x[2]), Number(x[1]) - 1);
  x = /^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{4}|\d{2}))?$/.exec(s);
  if (!x) return null;
  const a = Number(x[1]), b = Number(x[2]), year = x[3] ? Number(x[3]) : undefined;
  // Day/month or month/day, as this computer writes it, unless only the other way round can be a date.
  return dayFirst(locale) ? day(year, b - 1, a) ?? day(year, a - 1, b) : day(year, a - 1, b) ?? day(year, b - 1, a);
}
/** Everything after `received:`, such as "last week", ">=1/12/2026", "12 march" or "jan..mar". */
export function dateRange(text: string, now = new Date(), locale?: string): Range | null {
  const s = text.toLowerCase().replace(/[",_]/g, ' ').replace(/(\d)(?:st|nd|rd|th)\b/g, '$1').replace(/(?<=\p{L})-|-(?=\p{L})/gu, ' ').replace(/\bof\b/g, ' ').replace(/\s+/g, ' ').trim();
  const two = /^(.+?) ?\.\. ?(.+)$/.exec(s), [, op = '', rest = ''] = /^(>=|<=|>|<|=)? ?(.*)$/.exec(s)!;
  // Something still going on has no end yet: a sender's clock may be a little ahead.
  const open = (r: Range): Range => r[0] <= now.getTime() && r[1] > now.getTime() ? [r[0], Infinity] : r;
  if (two) { const a = period(two[1]!, now, locale), b = period(two[2]!, now, locale); return a && b ? open([Math.min(a[0], b[0]), Math.max(a[1], b[1])]) : null; }
  const r = period(rest, now, locale);
  return r && (op === '>' ? [r[1], Infinity] : op === '>=' ? [r[0], Infinity] : op === '<' ? [-Infinity, r[0]] : op === '<=' ? [-Infinity, open(r)[1]] : open(r));
}

// ---- sizes -------------------------------------------------------------------------------------
const KB = 1024, MB = KB * KB;
/** Outlook's names for sizes. */
const SIZES: Record<string, Range> = { tiny: [0, 10 * KB], small: [10 * KB, 25 * KB], medium: [25 * KB, 100 * KB], large: [100 * KB, 500 * KB], 'very large': [500 * KB, MB], huge: [MB, 5 * MB], enormous: [5 * MB, Infinity] };
export function sizeRange(text: string): Range | null {
  const s = text.toLowerCase().trim(), one = (v: string) => { const m = /^(\d+(?:[.,]\d+)?)\s*(?:([kmg])b?|b|bytes)?$/.exec(v.trim()); return m ? Math.round(Number(m[1]!.replace(',', '.')) * (m[2] ? { k: KB, m: MB, g: KB * MB }[m[2] as 'k'] : 1)) : null; };
  if (SIZES[s]) return SIZES[s];
  const [, op = '>=', rest = ''] = /^(>=|<=|>|<)?(.*)$/s.exec(s)!, two = rest.split('..'), a = one(two[0]!), b = two.length === 2 ? one(two[1]!) : null;
  if (a === null || two.length > 2 || (two.length === 2 && b === null)) return null;
  return b !== null ? [Math.min(a, b), Math.max(a, b) + 1] : op === '>' ? [a + 1, Infinity] : op === '>=' ? [a, Infinity] : op === '<' ? [0, a] : [0, a + 1];
}

// ---- the language ------------------------------------------------------------------------------
const TEXT: Record<string, [column: string, field: SearchWord['field']]> = {
  from: ['sender', 'from'], sender: ['sender', 'from'], to: ['recipients', 'to'], cc: ['recipients', 'to'], bcc: ['recipients', 'to'], recipients: ['recipients', 'to'], participants: ['sender recipients', ''],
  subject: ['subject', 'subject'], body: ['body', 'body'], contents: ['body', 'body'], attachment: ['files', 'files'], attachments: ['files', 'files'], filename: ['files', 'files'] };
const YES_NO: Record<string, string> = { hasattachment: 'm.has_attachments=1', hasattachments: 'm.has_attachments=1', read: 'm.is_read=1', isread: 'm.is_read=1', flagged: 'm.flag=1', isflagged: 'm.flag=1', hasflag: 'm.flag=1' };
const IS: Record<string, string> = { unread: 'm.is_read=0', read: 'm.is_read=1', flagged: 'm.flag=1', starred: 'm.flag=1', complete: 'm.flag=2', important: 'm.importance=2', replied: 'm.is_answered=1', answered: 'm.is_answered=1', forwarded: 'm.is_forwarded=1', draft: 'm.is_draft=1' };
const HAS: Record<string, string> = { attachment: 'm.has_attachments=1', attachments: 'm.has_attachments=1', file: 'm.has_attachments=1', files: 'm.has_attachments=1', flag: 'm.flag=1', category: "m.categories<>'[]'", categories: "m.categories<>'[]'" };
/** What to put before the date in `before:` and its like. */
const DATE: Record<string, string> = { received: '', sent: '', date: '', before: '<', after: '>', since: '>=' };
const SIZE = ['size', 'messagesize'], IN = ['in', 'folder'], CATEGORY = ['category', 'categories'];
const KEY = new RegExp(`(${[...Object.keys({ ...TEXT, ...YES_NO, ...DATE }), ...SIZE, ...IN, ...CATEGORY, 'is', 'has', 'importance'].join('|')}):`, 'iy');
const DATE_WORD = /^(?:last|this|past|previous|next|current|days?|weeks?|months?|years?|ago|today|[<>=]*[\d./-]+(?:st|nd|rd|th)?,?)$/i;

type Token = { is: '(' | ')' | '-' | 'key' | 'quote' | 'word'; text: string };
function tokens(text: string): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < text.length;) {
    const next = (re: RegExp) => { re.lastIndex = i; const m = re.exec(text); if (m) i = re.lastIndex; return m; };
    let m: RegExpExecArray | null;
    if (next(/\s+/y)) continue;
    if ((m = next(/[()]/y))) out.push({ is: m[0] as '(', text: m[0] });
    else if ((m = next(/"([^"]*)"?/y))) out.push({ is: 'quote', text: m[1]! });
    else if (next(/-(?=[^\s-])/y)) out.push({ is: '-', text: '-' });
    else if ((m = next(KEY))) out.push({ is: 'key', text: m[1]!.toLowerCase() });
    else out.push({ is: 'word', text: next(/[^\s"()]+/y)![0] });
  }
  return out;
}

type Node = { fts: string } | { sql: string; params: Param[] };
const sqlOf = (n: Node) => 'fts' in n ? { sql: 'm.id IN (SELECT rowid FROM search.fts WHERE fts MATCH ?)', params: [n.fts] as Param[] } : n;
/** Words that belong together are looked up in one go, so the index does the work. */
function join(nodes: (Node | null)[], how: 'AND' | 'OR'): Node | null {
  const all = nodes.filter(n => n !== null), fts = all.filter(n => 'fts' in n);
  if (all.length < 2) return all[0] ?? null;
  const words: Node[] = fts.length > 1 ? [{ fts: `(${fts.map(n => n.fts).join(` ${how} `)})` }] : fts;
  if (fts.length === all.length) return words[0]!;
  const rest = [...all.filter(n => !('fts' in n)), ...words].map(sqlOf);
  return { sql: `(${rest.map(n => n.sql).join(` ${how} `)})`, params: rest.flatMap(n => n.params) };
}

/** Outlook's search language. It never fails: what it can't make sense of is left out, and `notes` say so. */
export function parseSearch(text: string, help: SearchHelp = {}): ParsedSearch {
  const list = tokens(text.slice(0, 2000).replace(/[“”„]/g, '"')), words: SearchWord[] = [], notes: string[] = [], now = help.now ?? new Date();
  let i = 0, depth = 0, negated = 0, place = false;
  const is = (t: Token | undefined, re: RegExp) => t?.is === 'word' && re.test(t.text), say = (s: string) => { if (!notes.includes(s)) notes.push(s); };
  const sql = (sql: string, ...params: Param[]): Node => ({ sql, params });

  const find = (v: string, exact: boolean, [column, field]: [string, SearchWord['field']]): Node | null => join((exact ? [v] : v.split(/\s+/)).filter(w => /[\p{L}\p{N}]/u.test(w)).map(w => {
    if (!negated) words.push({ text: w, field, exact });
    return { fts: `${column && `{${column}} : `}"${w.replace(/"/g, '""')}"${exact ? '' : '*'}` };
  }), 'AND');
  /** What a word that isn't looked for as text means, or null. */
  const mean = (key: string, v: string, exact: boolean): Node | null => {
    const s = v.toLowerCase(), within = (column: string, r: Range | null) => r && sql(`(${column}>=? AND ${column}<?)`, Number.isFinite(r[0]) ? r[0] : 0, Number.isFinite(r[1]) ? r[1] : Number.MAX_SAFE_INTEGER);
    if (key in DATE) return within('m.received', dateRange(DATE[key]! && !/^\s*[<>=]/.test(v) ? DATE[key] + v : v, now, help.locale));
    if (SIZE.includes(key)) return within('m.size', sizeRange(v));
    if (key in YES_NO) return /^(y|yes|true|1)$/.test(s) ? sql(YES_NO[key]!) : /^(n|no|false|0)$/.test(s) ? sql(`NOT ${YES_NO[key]}`) : null;
    if (key === 'is' || key === 'has') { const c = (key === 'is' ? IS : HAS)[s]; return c ? sql(c) : null; }
    if (key === 'importance') { const n = ['low', 'normal', 'high'].findIndex(x => x.startsWith(s)); return n < 0 ? null : sql('m.importance=?', n); }
    if (IN.includes(key)) { const ids = help.folders?.(v) ?? []; if (ids.length) place = true; return ids.length ? sql(`m.folder_id IN (${ids.join()})`) : null; }
    const known = help.categories?.some(c => c.toLowerCase() === s);
    return known || exact || !/\s/.test(v) ? sql("EXISTS(SELECT 1 FROM json_each(m.categories) WHERE value LIKE ? ESCAPE '\\')", known ? v.replace(/[\\%_]/g, '\\$&') : `%${v.replace(/[\\%_]/g, '\\$&')}%`) : null;
  };
  const wrong = (key: string, v: string) => key in DATE ? `“${v}” isn't a date Outlookout can read, so it was left out. Try yesterday, last week, March 2026 or ${new Date(2026, 2, 25).toLocaleDateString(help.locale)}.`
    : SIZE.includes(key) ? `“${v}” isn't a size Outlookout can read, so it was left out. Try size:>5mb.`
    : IN.includes(key) ? `There's no folder called “${v}” here, so that was left out.`
    : key in YES_NO ? `${key}: takes yes or no, so “${v}” was left out.`
    : key === 'importance' ? `importance: takes high, normal or low, so “${v}” was left out.`
    : `Outlookout doesn't know “${key}:${v}”, so it was left out. ${key === 'is' ? 'Try is:unread, is:flagged, is:important or is:replied.' : 'Try has:attachment, has:flag or has:category.'}`;

  function value(key?: string): Node | null {
    const t = list[i]!, text = key ? TEXT[key] : undefined;
    if (!key || text) {
      i++;
      const odd = !key && t.is === 'word' ? /^([a-z]{2,}):[^\s/\\:\d]/i.exec(t.text)?.[1]?.toLowerCase() : undefined;
      if (odd && !/^(?:re|fwd?|aw|wg|sv|vs|rv|tr|mailto|tel|sip|cid|data)$/.test(odd)) say(`“${odd}:” isn't one of the search words Outlookout knows, so “${t.text}” was looked for as text.`);
      return find(t.text, t.is === 'quote', text ?? ['', '']);
    }
    // "last week" and "sent items" need no quotes: take as many words as make sense together.
    const run: string[] = [];
    if (t.is === 'quote') run.push(t.text.trim());
    else for (let k = i; run.length < 6 && list[k]?.is === 'word' && !/^(?:and|or|NOT)$/i.test(list[k]!.text); k++) run.push(list[k]!.text);
    for (let n = run.length; n > 0; n--) { const v = mean(key, run.slice(0, n).join(' '), t.is === 'quote'); if (v) { i += n; return v; } }
    let n = 1;
    if (key in DATE) while (n < run.length && (DATE_WORD.test(run[n]!) || nameOf(run[n]!, 'month', help.locale) >= 0 || nameOf(run[n]!, 'weekday', help.locale) >= 0)) n++;
    i += n;
    say(wrong(key, run.slice(0, n).join(' ') || t.text));
    return null;
  }
  function one(key?: string): Node | null {
    const t = list[i]!, after = list[i + 1];
    if (t.is === '-' || is(t, /^NOT$/) || (is(t, /^not$/i) && after?.is === 'key')) {
      i++; if (!after || after.is === ')') return null;
      negated++; const n = one(key); negated--;
      if (!n) return null;
      const s = sqlOf(n); return sql(`NOT (${s.sql})`, ...s.params);
    }
    if (t.is === 'key') {
      i++;
      if (!after || after.is === ')' || after.is === 'key' || is(after, /^OR$/)) { say(`Type something after ${t.text}: to search with it.`); return null; }
      return one(t.text);
    }
    if (t.is !== '(') return value(key);
    i++; if (depth >= 20) return null;
    depth++; const n = any(key); depth--;
    if (list[i]?.is === ')') i++;
    return n;
  }
  function any(key?: string): Node | null {
    const out: (Node | null)[] = []; let group: (Node | null)[] = [];
    for (let t; (t = list[i]) && t.is !== ')';) { if (is(t, /^or$/i)) { i++; out.push(join(group, 'AND')); group = []; } else if (is(t, /^and$/i)) i++; else group.push(one(key)); }
    return join([...out, join(group, 'AND')], 'OR');
  }
  const all: (Node | null)[] = [];
  while (i < list.length) { all.push(any()); i++; /* a bracket too many */ }
  const n = join(all, 'AND');
  if (!n && !notes.length) say('There is nothing in this to search for. Type a word, a name or part of an address.');
  // With nothing left to go on, finding everything would be as wrong as finding nothing without saying why.
  return { ...(n ? sqlOf(n) : { sql: '0', params: [] }), words, notes, place };
}
