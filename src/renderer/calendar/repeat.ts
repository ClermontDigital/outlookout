import type { Repeat } from '../../shared/types.ts';
import * as L from './layout.ts';

// How an event repeats, in words and in the choices the appointment window offers.
export type Every = Exclude<Repeat['every'], 'other'>;
type Which = Pick<Repeat, 'nth' | 'days' | 'date'>;

const NTH: Record<number, string> = { 1: 'first', 2: 'second', 3: 'third', 4: 'fourth', [-1]: 'last' };
/** 7 January 2024 was a Sunday. */
export const dayName = (d: number, weekday: 'long' | 'short' | 'narrow' = 'long') => new Intl.DateTimeFormat(undefined, { weekday }).format(new Date(2024, 0, 7 + d));
const listed = (names: string[], word: string) => names.length < 2 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} ${word} ${names.at(-1)}`;
const kind = (days: number[]) => { const s = [...new Set(days)].sort().join(''); return s === '12345' ? 'weekday' : s === '06' ? 'weekend day' : s === '0123456' ? 'day' : null; };
const inOrder = (days: number[], weekStart: number) => [...days].sort((a, b) => (a - weekStart + 7) % 7 - (b - weekStart + 7) % 7);
/** The second Tuesday, day 15, the last day. */
export const whichText = (w: Which) => w.nth === null ? w.date === 31 ? 'the last day' : `day ${w.date}` : `the ${NTH[w.nth]} ${kind(w.days) ?? listed(w.days.map(d => dayName(d)), 'or')}`;

export const dayText = (t: number) => { const d = new Date(t), two = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
export const dayFrom = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(y!, m! - 1, d!).getTime(); };

export function repeatText(r: Repeat, weekStart = 1): string {
  if (r.every === 'other') return 'Repeats in a way of its own';
  const n = r.interval, every = n === 1 ? `Every ${r.every}` : `Every ${n} ${r.every}s`, month = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, o).format(new Date(2024, r.month - 1, r.date > 28 && r.month === 2 ? 28 : Math.min(r.date, 30)));
  const text = r.every === 'day' ? every : r.every === 'week' ? kind(r.days) === 'weekday' && n === 1 ? 'Every weekday' : kind(r.days) === 'day' && n === 1 ? 'Every day' : `${every} on ${listed(inOrder(r.days, weekStart).map(d => dayName(d)), 'and')}`
    : r.every === 'month' ? `${every} on ${whichText(r)}` : r.nth === null ? `${every} on ${r.date > 30 ? `the last day of ${month({ month: 'long' })}` : month({ day: 'numeric', month: 'long' })}` : `${every} on ${whichText(r)} of ${month({ month: 'long' })}`;
  return text + (r.until ? `, until ${new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric' }).format(dayFrom(r.until))}` : r.count ? `, ${r.count === 1 ? 'once' : `${r.count} times`}` : '');
}

/** What to start from when someone picks daily, weekly, monthly or yearly. */
export function newRepeat(every: Every, start: number, was?: Repeat | null): Repeat {
  const d = new Date(start);
  return { every, interval: 1, days: every === 'week' ? [d.getDay()] : [], nth: null, date: d.getDate(), month: d.getMonth() + 1, until: was?.until ?? null, count: was?.count ?? null };
}
const nthOf = (t: number) => Math.ceil(new Date(t).getDate() / 7), monthEnd = (t: number) => new Date(new Date(t).getFullYear(), new Date(t).getMonth() + 1, 0).getDate();
const same = (a: Which, b: Which) => a.nth === b.nth && (a.nth === null ? a.date === b.date : a.days.join() === b.days.join());
/** The ways a month can count the day it starts on: by date, or as the second Tuesday. What is chosen now is always one of them. */
export function monthChoices(r: Repeat, start: number): Which[] {
  const d = new Date(start), date = d.getDate(), days = [d.getDay()], n = nthOf(start), last = monthEnd(start);
  const all: Which[] = [{ nth: null, days: [], date }, ...date === last && date < 31 ? [{ nth: null, days: [], date: 31 }] : [], ...n <= 4 ? [{ nth: n, days, date }] : [], ...date + 7 > last ? [{ nth: -1, days, date }] : []];
  return all.some(w => same(w, r)) ? all : [{ nth: r.nth, days: r.days, date: r.date }, ...all];
}
export const chosen = (r: Repeat, all: Which[]) => all.findIndex(w => same(w, r));

/** When the first date moves, a repeat that went by it moves along: from every Monday to every Tuesday. */
export function follow(r: Repeat, from: number, to: number): Repeat {
  if (L.sameDay(from, to) || r.every === 'other' || r.every === 'day') return r;
  const a = new Date(from), b = new Date(to), day = (d: number[]) => d.length === 1 && d[0] === a.getDay() ? [b.getDay()] : d;
  if (r.every === 'week') return { ...r, days: day(r.days) };
  const month = r.month === a.getMonth() + 1 ? b.getMonth() + 1 : r.month;
  if (r.nth === null) return { ...r, month, date: r.date === a.getDate() || (r.date === 31 && a.getDate() === monthEnd(from)) ? b.getDate() : r.date };
  const n = nthOf(to), fits = r.days.length === 1 && r.days[0] === a.getDay() && (r.nth < 0 || r.nth === nthOf(from));
  return { ...r, month, ...fits ? { days: [b.getDay()], nth: n > 4 || (r.nth < 0 && b.getDate() + 7 > monthEnd(to)) ? -1 : n } : {} };
}
/** The first date of a weekly event, which may be later than the day it was given. */
export const firstOf = (r: Repeat, start: number) => r.every === 'week' && r.days.length ? L.addDays(start, Math.min(...r.days.map(d => (d - new Date(start).getDay() + 7) % 7))) : start;
/** A last day to begin with, far enough on to be of use. */
export const usualEnd = (r: Repeat, start: number) => dayText(L.addMonths(start, { day: 1, week: 6, month: 12, year: 60, other: 12 }[r.every]));
