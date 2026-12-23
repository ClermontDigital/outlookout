import { dayOf, dayText, OTHER, repeatOf, ruleText } from '../repeat.ts';
import type { Row } from '../store/db.ts';
import { wallOf, windowsName, zoneName } from '../timezones.ts';

// How an event repeats, in Microsoft's words and in ours.
const DAY = 86_400_000;
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'], NTH = ['first', 'second', 'third', 'fourth', 'last'];

/** The rule of a series, or null if it isn't one we know. */
export function ruleFrom(recurrence: any): string | null {
  const p = recurrence?.pattern, r = recurrence?.range, m = /^(absolute|relative)(Monthly|Yearly)$/.exec(p?.type ?? ''), every = m ? m[2] === 'Yearly' ? 'year' : 'month' : p?.type === 'daily' ? 'day' : p?.type === 'weekly' ? 'week' : null;
  if (!every) return null;
  const days = (p.daysOfWeek ?? []).map((d: string) => DAYS.indexOf(d.toLowerCase())).filter((d: number) => d >= 0), at = NTH.indexOf(String(p.index ?? 'first').toLowerCase());
  if (!days.length && (every === 'week' || m?.[1] === 'relative')) return null;
  return ruleText({
    ...OTHER, every, interval: p.interval || 1, days, nth: m?.[1] === 'relative' ? at === 4 ? -1 : at + 1 : null, date: p.dayOfMonth || 1, month: p.month || 1,
    until: r?.type === 'endDate' ? String(r.endDate).slice(0, 10) : null, count: r?.type === 'numbered' ? r.numberOfOccurrences : null,
  }, Math.max(0, DAYS.indexOf(String(p.firstDayOfWeek ?? 'sunday').toLowerCase())));
}
/** now: what the server has, for a rule that can only be cut short here. null if it can't be told at all. */
export function recurrenceOf(m: Row, now?: any): object | null {
  const r = repeatOf(m), week = /WKST=(\w\w)/.exec(m.rule)?.[1], range = { startDate: dayText(dayOf(m, m.start)), ...r.until ? { type: 'endDate', endDate: r.until } : r.count ? { type: 'numbered', numberOfOccurrences: r.count } : { type: 'noEnd' } };
  if (r.every === 'other') return now ? { pattern: now.pattern, range: { ...range, startDate: now.range.startDate } } : null;
  const names = r.days.map(d => DAYS[d]), which = r.nth === null ? { dayOfMonth: r.date } : { daysOfWeek: names, index: NTH[r.nth < 0 ? 4 : r.nth - 1] }, how = r.nth === null ? 'absolute' : 'relative';
  const pattern = { day: { type: 'daily' }, week: { type: 'weekly', daysOfWeek: names, firstDayOfWeek: DAYS.find(d => d.startsWith((week ?? 'MO').toLowerCase())) }, month: { type: `${how}Monthly`, ...which }, year: { type: `${how}Yearly`, month: r.month, ...which } }[r.every];
  return { pattern: { ...pattern, interval: r.interval }, range };
}
/** A moment on the clock a series goes by, so that it stays at nine when the clocks change. */
export function onClock(m: Row, at: number): { dateTime: string; timeZone: string } {
  const zone = zoneName(m.zone ?? '') ?? 'UTC'; return { dateTime: new Date(wallOf(zone, at)).toISOString().slice(0, 19), timeZone: windowsName(zone) ?? zone };
}
export const zoneOf = (e: any): string | null => [e.originalStartTimeZone, e.recurrence?.range?.recurrenceTimeZone].map(z => z ? zoneName(z) : null).find(Boolean) ?? null;
/** Which day of its series a date is, wherever it was moved to. */
export const dayMeant = (e: any): number | null => { const at = Date.parse(e.originalStart ?? ''), zone = zoneOf(e); return at && zone ? Math.floor(wallOf(zone, at) / DAY) : null; };
