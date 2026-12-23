import { addDays, at, HOUR, isWeekend, MINUTE, minuteOf, startOfDay } from '../calendar/layout.ts';

/** Moments people usually mean by "later", soonest first, as in Outlook. */
export function moments(now: number, workStart: number): { label: string; at: number }[] {
  const morning = (workStart < 12 ? workStart : 8) * 60, noon = 13 * 60, today = startOfDay(now), tomorrow = addDays(today, 1), soon = now + 30 * MINUTE;
  const monday = addDays(today, (8 - new Date(now).getDay()) % 7 || 7);
  return [
    ...(at(today, morning) > soon ? [{ label: 'This morning', at: at(today, morning) }] : []), ...(at(today, noon) > soon ? [{ label: 'This afternoon', at: at(today, noon) }] : []),
    { label: 'Tomorrow morning', at: at(tomorrow, morning) }, { label: 'Tomorrow afternoon', at: at(tomorrow, noon) },
    ...(monday > tomorrow ? [{ label: 'Monday morning', at: at(monday, morning) }] : []),
  ].slice(0, 4);
}
/** The next whole hour that is at least an hour away. */
export const nextHour = (now: number) => { const d = new Date(now + 2 * HOUR); d.setMinutes(0, 0, 0); return d.getTime(); };
/** The time range most people would choose for being away: from the next working hour until the working morning after it. */
export function away(now: number, workStart: number, workEnd: number): { start: number; end: number } {
  const next = new Date(now + HOUR); next.setMinutes(0, 0, 0);
  const morning = (after: number) => { let day = startOfDay(after); while (isWeekend(day) || at(day, workStart * 60) <= after) day = addDays(day, 1); return at(day, workStart * 60); };
  const hour = next.getTime(), minute = minuteOf(hour), start = !isWeekend(hour) && minute >= workStart * 60 && minute < workEnd * 60 ? hour : morning(hour);
  return { start, end: morning(start) };
}
/** Which clock is meant, by name. It is the one in force at that moment, because summer time may start or end before then. */
export const zoneName = (t: number) => new Intl.DateTimeFormat(undefined, { timeZoneName: 'long' }).formatToParts(t).find(p => p.type === 'timeZoneName')?.value ?? '';
