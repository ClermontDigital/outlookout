import type { Address, MessageRow } from '../../shared/types.ts';

const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, o);
const TIME = fmt({ hour: 'numeric', minute: '2-digit' }), WEEK = fmt({ weekday: 'short', day: 'numeric', month: 'numeric' });
const DATE = fmt({ day: '2-digit', month: '2-digit', year: 'numeric' }), FULL = fmt({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const WIDE = fmt({ weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const DAY = 86_400_000;
const midnight = (t: number) => new Date(t).setHours(0, 0, 0, 0);

/** Today: the time. The past week: weekday and date. Older: the date. */
export function listTime(t: number, now = Date.now()) {
  const days = Math.round((midnight(now) - midnight(t)) / DAY);
  return days === 0 ? TIME.format(t) : days > 0 && days < 7 ? WEEK.format(t).replace(',', '') : DATE.format(t);
}
export const wideTime = (t: number) => WIDE.format(t).replace(/,/g, '');
export const fullTime = (t: number) => FULL.format(t);
export const clock = (t: number) => TIME.format(t);
export function span(start: number, end: number, allDay: boolean) {
  const day = fmt({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  if (allDay) return midnight(end - 1) > midnight(start) ? `${day.format(start)} – ${day.format(end - 1)}` : `${day.format(start)} (all day)`;
  return midnight(start) === midnight(end) ? `${day.format(start)}, ${clock(start)} – ${clock(end)}` : `${day.format(start)}, ${clock(start)} – ${day.format(end)}, ${clock(end)}`;
}

export const count = (n: number) => n.toLocaleString();
export const plural = (n: number, one: string, many = one + 's') => `${count(n)} ${n === 1 ? one : many}`;
export function bytes(n: number) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB']; let i = -1;
  do { n /= 1024; i++; } while (n >= 1000 && i < 2);
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}
export const nameOf = (a: Address) => a.name || a.address;
export const senderOf = (m: MessageRow) => m.fromName || m.fromAddr || '(No sender)';
export const subjectOf = (m: { subject: string }) => m.subject || '(No subject)';
