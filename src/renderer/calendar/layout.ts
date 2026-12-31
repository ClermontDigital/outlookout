// Dates and geometry for the calendar. Everything here works on local wall-clock days, so a day that is 23 or 25 hours
// long because of daylight saving still lines up with the hour labels.
export type CalendarView = 'day' | 'workweek' | 'week' | 'month' | 'agenda';
export interface Span { start: number; end: number; allDay: boolean }

export const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const SNAP = 15;
export const AGENDA_DAYS = 35;

// ---- days ---------------------------------------------------------------------------------------
export const startOfDay = (t: number) => at(t, 0);
/** A wall-clock time on the day containing t. Times skipped by daylight saving move forward, as clocks do. */
export function at(t: number, minutes: number) { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, minutes).getTime(); }
/** The same clock time n days later. */
export function addDays(t: number, n: number) {
  if (!n) return t;
  const d = new Date(t);
  d.setDate(d.getDate() + n);
  return d.getTime();
}
/** The same day n months later, or that month's last day when it is shorter. */
export function addMonths(t: number, n: number) {
  const d = new Date(t), day = d.getDate();
  d.setDate(1); d.setMonth(d.getMonth() + n);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return d.getTime();
}
export const startOfMonth = (t: number) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); };
export const startOfWeek = (t: number, weekStart: number) => addDays(startOfDay(t), -((new Date(t).getDay() - weekStart + 7) % 7));
export const minuteOf = (t: number) => { const d = new Date(t); return d.getHours() * 60 + d.getMinutes(); };
const dayNumber = (t: number) => { const d = new Date(t); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY; };
export const daysBetween = (a: number, b: number) => dayNumber(b) - dayNumber(a);
export const sameDay = (a: number, b: number) => dayNumber(a) === dayNumber(b);
export const sameYear = (a: number, b: number) => new Date(a).getFullYear() === new Date(b).getFullYear();
export const isWeekend = (t: number) => new Date(t).getDay() % 6 === 0;
export const daysFrom = (first: number, n: number) => Array.from({ length: n }, (_, i) => addDays(startOfDay(first), i));
/** ISO week number when weeks start on Monday; otherwise the week that contains 1 January is week 1. */
export function weekNumber(weekFirst: number, weekStart: number) {
  if (weekStart === 1) { const thursday = addDays(weekFirst, 3); return Math.floor(daysBetween(new Date(new Date(thursday).getFullYear(), 0, 1).getTime(), thursday) / 7) + 1; }
  const last = addDays(weekFirst, 6);
  return Math.floor(daysBetween(startOfWeek(new Date(new Date(last).getFullYear(), 0, 1).getTime(), weekStart), weekFirst) / 7) + 1;
}

// ---- views --------------------------------------------------------------------------------------
/** The weeks needed to show a whole month, as one flat list of days. */
export function monthDays(t: number, weekStart: number, weeks?: number) {
  const first = startOfWeek(startOfMonth(t), weekStart);
  const lastDay = addDays(startOfMonth(addMonths(t, 1)), -1);
  return daysFrom(first, 7 * (weeks ?? Math.floor(daysBetween(first, lastDay) / 7) + 1));
}
export function viewDays(view: CalendarView, date: number, weekStart: number): number[] {
  switch (view) {
    case 'day': return [startOfDay(date)];
    case 'week': return daysFrom(startOfWeek(date, weekStart), 7);
    case 'workweek': return daysFrom(addDays(startOfWeek(date, weekStart), (1 - weekStart + 7) % 7), 5);
    case 'month': return monthDays(date, weekStart);
    case 'agenda': return daysFrom(date, AGENDA_DAYS);
  }
}
export const step = (view: CalendarView, date: number, dir: number) =>
  view === 'month' ? addMonths(date, dir) : addDays(date, dir * (view === 'day' ? 1 : view === 'agenda' ? AGENDA_DAYS : 7));

export const overlaps = (e: Span, from: number, to: number) => e.start < to && (e.end > from || e.start >= from);
/** Events of a day or more sit above the hours, as they do in Outlook. */
export const isBar = (e: Span) => e.allDay || e.end - e.start >= DAY;
/** The last day an event touches. An event that ends at midnight doesn't touch the day that is starting. */
export const lastDay = (e: Span) => startOfDay(Math.max(e.start, e.end - 1));

// ---- time grid ----------------------------------------------------------------------------------
export interface Segment<E extends Span> { event: E; from: number; to: number; before: boolean; after: boolean; col: number; cols: number; span: number }

/** The parts of timed events that fall on one day, in minutes after midnight, with side-by-side columns for clashes. */
export function daySegments<E extends Span>(events: E[], day: number, shortest = 30): Segment<E>[] {
  const next = addDays(day, 1);
  const out = events.filter(e => !isBar(e) && overlaps(e, day, next)).map(event => {
    const before = event.start < day, after = event.end > next;
    const from = before ? 0 : minuteOf(event.start);
    let to = event.end >= next ? 1440 : minuteOf(event.end);
    // When clocks go back, an event can end at an earlier reading than it started: fall back to how long it lasts.
    if (to <= from) to = Math.min(1440, from + Math.max(0, (event.end - Math.max(event.start, day)) / MINUTE));
    return { event, from, to, before, after, col: 0, cols: 1, span: 1 };
  });
  return columns(out, shortest);
}

/** Give clashing items their own columns, then let each one widen over columns that are free beside it. */
export function columns<T extends { from: number; to: number; col: number; cols: number; span: number }>(items: T[], shortest = 0): T[] {
  const bottom = (i: T) => Math.max(i.to, i.from + shortest);
  const clash = (a: T, b: T) => a.from < bottom(b) && b.from < bottom(a);
  items.sort((a, b) => a.from - b.from || bottom(b) - bottom(a));
  let group: T[] = [], ends: number[] = [];
  const close = () => {
    for (const i of group) {
      i.cols = ends.length; i.span = 1;
      while (i.col + i.span < i.cols && !group.some(o => o.col === i.col + i.span && clash(i, o))) i.span++;
    }
    group = []; ends = [];
  };
  for (const i of items) {
    if (group.length && ends.every(e => e <= i.from)) close();
    const free = ends.findIndex(e => e <= i.from);
    i.col = free < 0 ? ends.length : free;
    ends[i.col] = bottom(i);
    group.push(i);
  }
  close();
  return items;
}

// ---- month grid and the all-day row ---------------------------------------------------------------
export interface Bar<E extends Span> { event: E; col: number; span: number; lane: number; before: boolean; after: boolean }

/** Lay events along a run of days, each on the highest free line. */
export function bars<E extends Span>(events: E[], days: number[]): Bar<E>[] {
  const first = days[0]!, end = addDays(days.at(-1)!, 1), lanes: boolean[][] = [];
  return events.filter(e => overlaps(e, first, end)).map(event => {
    const from = daysBetween(first, event.start), to = daysBetween(first, lastDay(event));
    const col = Math.max(0, from), last = Math.min(days.length - 1, to);
    return { event, col, span: last - col + 1, lane: 0, before: from < 0, after: to > days.length - 1 };
  }).sort((a, b) => a.col - b.col || Number(isBar(b.event)) - Number(isBar(a.event)) || b.span - a.span || a.event.start - b.event.start || a.event.end - b.event.end)
    .map(b => {
      const cols = Array.from({ length: b.span }, (_, i) => b.col + i);
      let lane = 0;
      while (cols.some(d => lanes[lane]?.[d])) lane++;
      for (const d of cols) (lanes[lane] ??= [])[d] = true;
      return { ...b, lane };
    });
}
/** Hide what doesn't fit in `lines` lines, keeping the last line of a crowded day free for "+N more". */
export function fit<E extends Span>(all: Bar<E>[], days: number, lines: number): { shown: Bar<E>[]; more: number[] } {
  const crowded = Array.from({ length: days }, () => false), more = crowded.map(() => 0);
  const each = (b: Bar<E>, fn: (d: number) => void) => { for (let d = b.col; d < b.col + b.span; d++) fn(d); };
  for (const b of all) if (b.lane >= lines) each(b, d => { crowded[d] = true; });
  const shown = all.filter(b => {
    let hide = b.lane >= lines;
    if (b.lane === lines - 1) each(b, d => { hide ||= crowded[d]!; });
    if (hide) each(b, d => { more[d]!++; });
    return !hide;
  });
  return { shown, more };
}

// ---- moving and resizing --------------------------------------------------------------------------
export const snap = (minutes: number, to = SNAP) => Math.round(minutes / to) * to;

/** Move by whole days and clock minutes. Meetings keep their length; all-day events keep their days. */
export function moveBy<E extends Span>(e: E, days: number, minutes = 0): E {
  if (e.allDay) return { ...e, start: addDays(e.start, days), end: addDays(e.end, days) };
  const shift = (t: number) => minutes ? at(addDays(startOfDay(t), days), minuteOf(t) + minutes) : addDays(t, days);
  const start = shift(e.start);
  return { ...e, start, end: isBar(e) ? shift(e.end) : start + (e.end - e.start) };
}
/** Put an event at a time on a day, turning an all-day event into a timed one if it was dropped among the hours. */
export function placeAt<E extends Span>(e: E, day: number, minutes: number): E {
  if (e.allDay) { const start = at(day, minutes); return { ...e, allDay: false, start, end: start + 30 * MINUTE }; }
  return moveBy(e, daysBetween(e.start, day), minutes - minuteOf(e.start));
}
export function placeAllDay<E extends Span>(e: E, day: number): E {
  return e.allDay ? moveBy(e, daysBetween(e.start, day)) : { ...e, allDay: true, start: startOfDay(day), end: addDays(startOfDay(day), daysBetween(e.start, lastDay(e)) + 1) };
}
/** Drag one edge to a time, never closer than 15 minutes (or one day) to the other edge. */
export function resizeTo<E extends Span>(e: E, edge: 'start' | 'end', day: number, minutes: number): E {
  if (e.allDay) return edge === 'end' ? { ...e, end: Math.max(addDays(startOfDay(day), 1), addDays(e.start, 1)) } : { ...e, start: Math.min(startOfDay(day), addDays(e.end, -1)) };
  const t = at(day, minutes), least = SNAP * MINUTE;
  return edge === 'end' ? { ...e, end: Math.max(t, e.start + least) } : { ...e, start: Math.min(t, e.end - least) };
}
/** The span between two half-hour slots, whichever way they were dragged. */
export function slotSpan(a: { day: number; minute: number }, b: { day: number; minute: number }, slot = 30): Span {
  const [p, q] = at(a.day, a.minute) <= at(b.day, b.minute) ? [a, b] : [b, a];
  const start = at(p.day, p.minute);
  return { start, end: Math.max(at(q.day, q.minute + slot), start + slot * MINUTE), allDay: false };
}

// ---- typing dates and times -------------------------------------------------------------------------
/** Reads "9", "930", "9:30 pm", "9.30", "17:00", "5p", "noon". Returns minutes after midnight, or null. */
export function parseTime(text: string): number | null {
  const s = text.trim().toLowerCase().replace(/[\s\u202f\u00a0]+/g, ' ');
  if (s === 'noon' || s === 'midday') return 720;
  if (s === 'midnight') return 0;
  const m = /^(\d{1,2})(?:[:. ]?(\d{2}))?(?:[:.]\d{2})? ?(?:(a|p)\.?(?:m\.?)?)?$/.exec(s);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (min > 59 || h > 23 || (m[3] && (h > 12 || h === 0))) return null;
  if (m[3] === 'p' && h < 12) h += 12;
  if (m[3] === 'a' && h === 12) h = 0;
  return h * 60 + min;
}
/** Reads a date in the order this computer writes them, plus "today", "tomorrow", "fri" and "24 dec". */
export function parseDate(text: string, today: number, locale?: string): number | null {
  const s = text.trim().toLowerCase(), base = startOfDay(today), now = new Date(base);
  if (!s) return null;
  if (s === 'today') return base;
  if (s === 'tomorrow') return addDays(base, 1);
  if (s === 'yesterday') return addDays(base, -1);
  const words = s.match(/\p{L}{3,}/gu) ?? [], numbers = (s.match(/\d+/g) ?? []).map(Number);
  const find = (o: Intl.DateTimeFormatOptions, n: number, date: (i: number) => Date) => {
    const f = new Intl.DateTimeFormat(locale, o), names = Array.from({ length: n }, (_, i) => f.format(date(i)).toLowerCase());
    for (const w of words) { const i = names.findIndex(name => name.startsWith(w)); if (i >= 0) return i; }
    return -1;
  };
  const make = (y: number, m: number, d: number) => {
    const r = new Date(y < 100 ? y + 2000 : y, m, d);
    return r.getFullYear() >= 1900 && r.getFullYear() < 3000 && r.getMonth() === m && r.getDate() === d ? r.getTime() : null;
  };
  // Without a year it is the nearest one: "5 Jan" typed in December is next month, not eleven months ago.
  const near = (m: number, d: number) => { const t = make(now.getFullYear(), m, d); return t !== null && base - t > 183 * DAY ? make(now.getFullYear() + 1, m, d) ?? t : t; };
  const month = find({ month: 'long' }, 12, i => new Date(2024, i, 1));
  if (month >= 0) {
    const [day = 1, year] = numbers[0]! > 31 ? [1, numbers[0]] : numbers;
    return year === undefined ? near(month, day) : make(year, month, day);
  }
  if (!numbers.length) {
    const weekday = find({ weekday: 'long' }, 7, i => new Date(2024, 0, 7 + i));
    return weekday < 0 ? null : addDays(base, (weekday - now.getDay() + 7) % 7 || 7);
  }
  const [a, b, c] = numbers as [number, number?, number?];
  if (b === undefined) return a <= 31 ? make(now.getFullYear(), now.getMonth(), a) : null;
  if (numbers.length > 3) return null;
  if (a > 31) return c === undefined ? null : make(a, b - 1, c);
  const dayFirst = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'numeric' }).formatToParts(now).find(p => p.type !== 'literal')!.type === 'day';
  const [m, d] = dayFirst ? [b - 1, a] : [a - 1, b];
  return c === undefined ? near(m, d) : make(c, m, d);
}

// ---- to-do groups --------------------------------------------------------------------------------
export type DueGroup = 'overdue' | 'today' | 'tomorrow' | 'week' | 'later' | 'none';
export function dueGroup(due: number | null, now: number, weekStart: number): DueGroup {
  if (due === null) return 'none';
  const n = daysBetween(now, due);
  return n < 0 ? 'overdue' : n === 0 ? 'today' : n === 1 ? 'tomorrow' : due < addDays(startOfWeek(now, weekStart), 7) ? 'week' : 'later';
}
