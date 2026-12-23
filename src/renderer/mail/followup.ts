import type { FollowUp } from '../../shared/types.ts';
import * as L from '../calendar/layout.ts';

/** What Outlook's follow-up menu means by each day. "This week" starts in two days and ends on the last workday. */
export function followUps(now = Date.now()): { label: string; when: Pick<FollowUp, 'flagStart' | 'flagDue'> }[] {
  const today = L.startOfDay(now), tomorrow = L.addDays(today, 1), monday = L.startOfWeek(now, 1), friday = Math.max(L.addDays(monday, 4), today);
  const c = (label: string, flagStart: number | null, flagDue: number | null) => ({ label, when: { flagStart, flagDue } });
  return [c('Today', today, today), c('Tomorrow', tomorrow, tomorrow), c('This week', Math.min(L.addDays(today, 2), friday), friday), c('Next week', L.addDays(monday, 7), L.addDays(monday, 11)), c('No date', null, null)];
}
/** When to remind about something due that day: as work starts, or for today an hour before it ends, or else soon. */
export function reminderFor(due: number | null, hours: { workStart: number; workEnd: number }, now = Date.now()): number {
  const today = L.startOfDay(now), day = Math.max(due ?? today, today), at = L.at(day, day === today ? (hours.workEnd - 1) * 60 : hours.workStart * 60);
  return at > now ? at : Math.ceil((now + 30 * L.MINUTE) / (30 * L.MINUTE)) * 30 * L.MINUTE;
}

const formats = new Map<string, Intl.DateTimeFormat>();
const fmt = (o: Intl.DateTimeFormatOptions) => { const k = JSON.stringify(o); let f = formats.get(k); if (!f) formats.set(k, f = new Intl.DateTimeFormat(undefined, o)); return f; };
export function dueText(due: number, now: number) {
  const n = L.daysBetween(now, due);
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  if (n === -1) return 'Yesterday';
  return fmt({ weekday: 'short', day: 'numeric', month: 'short', year: new Date(due).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' }).format(due);
}
export const isOverdue = (m: { flag: number; flagDue: number | null }, now: number) => m.flag === 1 && m.flagDue !== null && L.daysBetween(now, m.flagDue) < 0;
/** The follow-up in words, for the line above a message. */
export function followText(m: FollowUp & { flag: number }, now: number): { text: string; due: string; reminder: string } {
  const long = (t: number) => fmt({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(t), n = m.flagDue === null ? 0 : L.daysBetween(now, m.flagDue);
  return {
    text: 'Follow up.' + (m.flagStart !== null && m.flagStart !== m.flagDue ? ` Start by ${long(m.flagStart)}.` : ''),
    due: m.flagDue === null ? '' : n < 0 ? `This was due ${n === -1 ? 'yesterday' : `on ${long(m.flagDue)}`}.` : n === 0 ? 'Due today.' : n === 1 ? 'Due tomorrow.' : `Due by ${long(m.flagDue)}.`,
    reminder: m.remindAt === null ? '' : `Reminder: ${fmt({ weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }).format(m.remindAt)}.`,
  };
}
