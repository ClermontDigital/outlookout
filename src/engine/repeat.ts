import type { Repeat } from '../shared/types.ts';
import { expand, parseRule, type Repeating, type Rule } from './ics.ts';
import type { Row } from './store/db.ts';
import { LOCAL, wallOf, zone, zoneName } from './timezones.ts';

// A series that is worked out here is one row: its first date, a rule as iCalendar writes them, and the zone whose clock
// it goes by. Its dates are only ever worked out for the days being looked at, so one without an end costs nothing.
// A date is known by its day on that clock, counted from 1970, which stays the same when it is moved or anyone travels.
const DAY = 86_400_000, DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const clockTime = (wall: number) => ((wall % DAY) + DAY) % DAY;
/** 2027-03-31 for a day, and back. */
export const dayText = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);
export const dayFrom = (text: string) => Date.parse(`${text.slice(0, 10)}T00:00:00Z`) / DAY;

// ---- ids -------------------------------------------------------------------------------------------
const SPAN = 2 ** 20, EPOCH = 2 ** 19;
/** One date of a series as an id of its own. It has no row until something about it changes, and keeps this id then. */
export const dateId = (series: number, day: number) => -(series * SPAN + day + EPOCH);
export const fromDateId = (id: number) => { const series = Math.floor(-id / SPAN); return { series, day: -id - series * SPAN - EPOCH }; };

// ---- rules -----------------------------------------------------------------------------------------
/** iCalendar's way of writing it. Dates past the 28th move forward in months that are too short, as they do in Outlook. */
export function ruleText(r: Repeat, weekStart = 1): string {
  const names = r.days.map(d => DAYS[d]!), which = r.nth === null ? r.date <= 28 ? [`BYMONTHDAY=${r.date}`] : [`BYMONTHDAY=${[28, 29, 30, 31].filter(d => d <= r.date).join(',')}`, 'BYSETPOS=-1'] : names.length === 1 ? [`BYDAY=${r.nth}${names[0]}`] : [`BYDAY=${names.join(',')}`, `BYSETPOS=${r.nth}`];
  return [...({ day: ['FREQ=DAILY'], week: ['FREQ=WEEKLY', `BYDAY=${names.join(',')}`, `WKST=${DAYS[weekStart]}`], month: ['FREQ=MONTHLY', ...which], year: ['FREQ=YEARLY', `BYMONTH=${r.month}`, ...which], other: [] })[r.every], `INTERVAL=${Math.max(1, Math.round(r.interval) || 1)}`,
    ...r.until ? [`UNTIL=${r.until.replace(/-/g, '')}`] : r.count ? [`COUNT=${r.count}`] : []].join(';');
}
/** The same rule, stopping before a day or after so many times. */
export const ending = (rule: string, how: { before: number } | { count: number }) => [...rule.split(';').filter(p => p && !/^(UNTIL|COUNT)=/i.test(p)), 'count' in how ? `COUNT=${how.count}` : `UNTIL=${dayText(how.before - 1).replace(/-/g, '')}`].join(';');

export const OTHER: Repeat = { every: 'other', interval: 1, days: [], nth: null, date: 1, month: 1, until: null, count: null };
/** The rule in the terms people are asked for it, given its first start as a wall reading. */
function describe(rule: Rule, start: number, place: string | null): Repeat {
  const d = new Date(start), date = d.getUTCDate(), { byDay, byMonthDay: dates, byMonth, bySetPos: pick } = rule, plain = !byDay?.some(x => x.n), days = byDay?.map(x => x.day) ?? [];
  let until: string | null = null;
  if (rule.until) { const wall = rule.until.wall ? rule.until.at : wallOf(place, rule.until.at); until = dayText(Math.floor((wall - clockTime(start)) / DAY)); }
  const out: Repeat = { ...OTHER, interval: rule.interval, date, month: byMonth?.[0] ?? d.getUTCMonth() + 1, until, count: rule.count ?? null };
  if (rule.freq === 'DAILY') return dates || byMonth || pick || (byDay && (rule.interval > 1 || !plain)) ? { ...out, every: 'other' } : byDay ? { ...out, every: 'week', days } : { ...out, every: 'day' };
  if (rule.freq === 'WEEKLY') return dates || byMonth || pick || !plain ? { ...out, every: 'other' } : { ...out, every: 'week', days: byDay ? days : [d.getUTCDay()] };
  // Outlook's own files write "every year" as every 12 months.
  const yearly = rule.freq === 'MONTHLY' && !byMonth && rule.interval % 12 === 0; if (yearly) { out.interval /= 12; out.month = d.getUTCMonth() + 1; }
  const every = rule.freq === 'MONTHLY' && !yearly ? 'month' : 'year', short = every === 'month' || out.month === 2, nth = (n: number | undefined) => n === -1 || (n !== undefined && n >= 1 && n <= 4);
  if (every === 'month' ? byMonth : byMonth ? byMonth.length > 1 : !yearly && (byDay || dates)) return out;
  if (byDay) return dates ? out : byDay.length === 1 && !plain && !pick && nth(byDay[0]!.n) ? { ...out, every, days, nth: byDay[0]!.n } : plain && pick?.length === 1 && nth(pick[0]) ? { ...out, every, days, nth: pick[0]! } : out;
  if (!dates) return pick || (date > 28 && short) ? out : { ...out, every };
  if (dates.length === 1 && !pick) return dates[0] === -1 ? { ...out, every, date: 31 } : dates[0]! >= 1 && (dates[0]! <= 28 || !short) ? { ...out, every, date: dates[0]! } : out;
  return pick?.length === 1 && pick[0] === -1 && dates.every((x, i) => x === 28 + i) ? { ...out, every, date: dates.at(-1)! } : out;
}

/** The first day from this one on that fits, so that a series begins on a date it goes by. */
export function firstDay(r: Repeat, day: number): number {
  const fits = (n: number) => {
    const d = new Date(n * DAY), y = d.getUTCFullYear(), m = d.getUTCMonth(), date = d.getUTCDate(), last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    if (r.every === 'day' || r.every === 'other') return true;
    if (r.every === 'week') return !r.days.length || r.days.includes(d.getUTCDay());
    if (r.every === 'year' && m + 1 !== r.month) return false;
    if (r.nth === null) return date === Math.min(r.date, last);
    const all = Array.from({ length: last }, (_, i) => i + 1).filter(x => r.days.includes(new Date(Date.UTC(y, m, x)).getUTCDay()));
    return date === (r.nth < 0 ? all.at(-1) : all[r.nth - 1]);
  };
  for (let n = day; n < day + 800; n++) if (fits(n)) return n;
  return day;
}

// ---- rows ------------------------------------------------------------------------------------------
const rules = new Map<string, Rule | null>();
const ruleOf = (text: string) => { let r = rules.get(text); if (r === undefined) { if (rules.size > 5000) rules.clear(); rules.set(text, r = parseRule(text)); } return r; };
/** The zone a series goes by; null for the clock on this computer, which is also what whole days go by. */
const placeOf = (m: Row): string | null => m.all_day || !m.zone ? null : zoneName(m.zone);
export const dayOf = (m: Row, at: number) => Math.floor(wallOf(placeOf(m), at) / DAY);
function timing(m: Row): Repeating | null {
  const rule = m.rule ? ruleOf(m.rule) : null; if (!rule) return null;
  const place = placeOf(m), wall = wallOf(place, m.start);
  return { wall, zone: place ? zone(place) : LOCAL, rule, length: Math.max(0, wallOf(place, m.end) - wall), skipDays: new Set(JSON.parse(m.skip) as number[]) };
}
export interface SeriesDate { start: number; end: number; day: number }
/** The dates of a series between two moments, without those that were deleted or changed by themselves. */
export function dates(m: Row, from: number, to: number, changed?: ReadonlySet<number>, limit = 5000): SeriesDate[] {
  const t = timing(m); if (!t) return [];
  for (const d of changed ?? []) t.skipDays!.add(d);
  return expand(t, from, to, limit);
}
/** When the date of a series that falls on a day starts and ends, whether or not it still does. null if none ever did. */
export function dateOn(m: Row, day: number): SeriesDate | null {
  const t = timing(m); if (!t) return null;
  const start = t.zone(day * DAY + clockTime(t.wall));
  return expand({ ...t, skipDays: undefined }, start, start + 1, 1).find(d => d.day === day) ?? null;
}
/** How many dates there were before a day, deleted ones included, which is how a number of times is counted. */
export function countBefore(m: Row, day: number): number { const t = timing(m); return t ? expand({ ...t, skipDays: undefined }, -1e15, t.zone(day * DAY), 1e5).filter(d => d.day < day).length : 0; }
export function repeatOf(m: Row): Repeat { const t = timing(m); return t ? describe(t.rule!, t.wall, placeOf(m)) : OTHER; }
/** Moves the start of an event to the first date its rule allows. */
export function beginning(r: Repeat, start: number, end: number, place: string | null): { start: number; end: number } {
  const wall = wallOf(place, start), day = Math.floor(wall / DAY), by = (firstDay(r, day) - day) * DAY; if (!by) return { start, end };
  const z = place ? zone(place) : LOCAL; return { start: z(wall + by), end: z(wallOf(place, end) + by) };
}
