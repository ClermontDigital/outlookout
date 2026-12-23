import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { Account, CalendarEvent, Category, EventInput } from '../../shared/types.ts';
import { contrast, parse } from '../../shared/themes.ts';
import { call } from '../lib/api.ts';
import { attempt, get as app, toast, useStore } from '../lib/store.ts';
import { createRows, createStore } from '../lib/rows.ts';
import { zone } from '../lib/zone.ts';
import * as L from './layout.ts';

export interface Editor { event: CalendarEvent | null; draft: EventInput }
interface CalendarState {
  view: L.CalendarView; date: number;
  /** The time or days picked in the grid; new events start here. */
  slot: L.Span | null;
  selected: number | null;
  peek: { id: number; anchor: Element; focus: boolean } | null;
  hidden: string[];
  editor: Editor | null;
}

// Which view and calendars are on is only a matter of this screen, so it stays out of the synced settings.
const remembered = (key: string) => { try { return JSON.parse(localStorage.getItem(`calendar.${key}`) ?? 'null'); } catch { return null; } };
const remember = (key: string, value: unknown) => { try { localStorage.setItem(`calendar.${key}`, JSON.stringify(value)); } catch { /* not worth interrupting anyone */ } };
export const VIEWS: { id: L.CalendarView; label: string; icon: string }[] = [
  { id: 'day', label: 'Day', icon: 'calendar_day' }, { id: 'workweek', label: 'Work Week', icon: 'calendar_work_week' },
  { id: 'week', label: 'Week', icon: 'calendar_week_start' }, { id: 'month', label: 'Month', icon: 'calendar_month' }, { id: 'agenda', label: 'Agenda', icon: 'calendar_agenda' },
];
const savedView = remembered('view');
export const cal = createStore<CalendarState>({
  view: VIEWS.some(v => v.id === savedView) ? savedView : 'workweek', date: Date.now(), slot: null, selected: null, peek: null,
  hidden: Array.isArray(remembered('hidden')) ? remembered('hidden') : [], editor: null,
});

// ---- events -------------------------------------------------------------------------------------
let range: [number, number] = [0, 0];
export const events = createRows<CalendarEvent>(() => call('events.range', ...range));
/** Load from one time to another. Does nothing when that is already loaded. */
export function show(from: number, to: number) { if (from === range[0] && to === range[1] && events.get().loaded) return; range = [from, to]; void events.reload(); }

/** Change view, staying with whatever is picked: from a week, Day opens on the chosen event's day. */
export function setView(view: L.CalendarView) {
  const s = cal.get(), picked = (events.get().items.find(e => e.id === s.selected) ?? s.slot)?.start;
  const date = picked === undefined ? s.date : Math.max(picked, L.viewDays(s.view, s.date, app().settings.weekStart)[0]!);
  remember('view', view); cal.set({ view, date, peek: null });
}
export const goTo = (date: number) => cal.set({ date, slot: null, selected: null, peek: null });
export function toggleCalendar(id: string) {
  const { hidden } = cal.get(), next = hidden.includes(id) ? hidden.filter(h => h !== id) : [...hidden, id];
  remember('hidden', next); cal.set({ hidden: next, peek: null });
}

/** The time a new event gets when nothing better was picked: the next half hour today, or the start of work. */
export function defaultSlot(date = cal.get().date): L.Span {
  const now = Date.now(), minute = L.sameDay(date, now) ? Math.min(1410, Math.ceil((L.minuteOf(now) + 1) / 30) * 30) : app().settings.workStart * 60;
  const start = L.at(date, minute);
  return { start, end: start + 30 * L.MINUTE, allDay: false };
}
function draftFrom(slot: L.Span, patch: Partial<EventInput> = {}): EventInput | null {
  const { accounts } = app(), { hidden } = cal.get();
  const account = accounts.find(a => !hidden.includes(a.id)) ?? accounts[0];
  if (!account) { toast('Add an account first, so there is a calendar to save to.', { error: true }); return null; }
  return { accountId: account.id, subject: '', location: '', notes: '', start: slot.start, end: slot.end, allDay: slot.allDay, showAs: slot.allDay ? 'free' : 'busy', category: '', reminderMinutes: slot.allDay ? 1080 : 15, attendees: [], ...patch };
}
export function newEvent(patch: Partial<EventInput> = {}, slot = cal.get().slot ?? defaultSlot()) {
  const draft = draftFrom(slot, patch);
  if (draft) cal.set({ editor: { event: null, draft }, peek: null });
}
export const edit = (event: CalendarEvent) => cal.set({ editor: { event, draft: toInput(event) }, peek: null, selected: event.id });
/** Add an event straight from the grid with just a subject. */
export function quickAdd(subject: string, slot: L.Span) {
  const draft = draftFrom(slot, { subject });
  if (draft) void events.save({ ...draft, id: 0, organizer: '', recurring: false, isMeeting: false }, () => call('events.save', draft)).then(e => { if (e) cal.set({ selected: e.id }); });
}
export function toInput(e: CalendarEvent): EventInput { const { recurring: _r, isMeeting: _m, organizer: _o, ...input } = e; return input; }

/**
 * Whether changing this event makes the server write to people: Microsoft 365 does so for the organizer. The organizer can be
 * filed under another address of the same person, so a meeting counts as someone else's only when this account is on its list.
 */
const tellsPeople = (e: CalendarEvent) => {
  const a = app().accounts.find(x => x.id === e.accountId), invited = e.attendees.filter(p => p.response !== 'organizer');
  return a?.kind === 'graph' && invited.length > 0 && (isMine(e, a) || !invited.some(p => p.address.toLowerCase() === a.email.toLowerCase()));
};
/** Change an event in place. A new time for a meeting is sent to everyone invited, so a slip of the mouse has to be confirmed first. `shown` runs once the change is on screen. */
export async function change(event: CalendarEvent, next: CalendarEvent, shown?: () => void) {
  if (JSON.stringify(event) === JSON.stringify(next)) return;
  if ((event.start !== next.start || event.end !== next.end) && tellsPeople(event) && !await attempt(call('host.confirm', {
    message: `Change the time of ${event.subject ? `“${event.subject}”` : 'this meeting'}?`, detail: `The new time is ${whenText(next)}. Everyone invited will be sent it.`, ok: 'Change & Send',
  }))) return;
  void events.save(next, () => call('events.save', toInput(next)));
  shown?.();
}
export async function remove(event: CalendarEvent) {
  cal.set({ peek: null });
  const name = event.subject || 'this event';
  if (event.isMeeting || event.recurring) {
    const ok = await attempt(call('host.confirm', {
      message: `Delete ${event.subject ? `“${event.subject}”` : name}?`, ok: 'Delete', danger: true,
      detail: [event.recurring ? 'This event repeats. Only this one will be deleted; the others stay in your calendar.' : 'It will be removed from your calendar.', tellsPeople(event) && 'Everyone invited will be told it is cancelled.'].filter(Boolean).join(' '),
    }));
    if (!ok) return;
  }
  const gone = await events.remove(event.id, () => call('events.delete', event.id));
  if (!gone) return;
  cal.set({ selected: null });
  // A single appointment can be put back exactly; a meeting or one of a series can't, which is why those ask first.
  if (event.isMeeting || event.recurring) toast('Event deleted');
  else toast(`Deleted ${name}`, { action: { label: 'Undo', run: () => { const { id: _, ...input } = toInput(event); void events.save({ ...event, id: 0 }, () => call('events.save', input)); } } });
}

// ---- hooks and colours ------------------------------------------------------------------------------
/** The time, updated each minute. */
export function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const t = setInterval(() => setNow(n => Math.floor(Date.now() / L.MINUTE) === Math.floor(n / L.MINUTE) ? n : Date.now()), 5000); return () => clearInterval(t); }, []);
  return now;
}
/** Events in calendars that are switched on, in time order. */
export function useVisibleEvents() {
  const items = events.use(s => s.items), hidden = cal.use(s => s.hidden);
  return useMemo(() => items.filter(e => !hidden.includes(e.accountId)).sort((a, b) => a.start - b.start || b.end - a.end || a.id - b.id), [items, hidden]);
}

const PALETTE = ['', '#107C41', '#8764B8', '#CA5010', '#038387', '#C239B3', '#8F6B00', '#A4262C', '#4F6BED', '#69797E'];
/** Colour variables for a calendar. The first calendar takes the theme's own colour. */
export function calendarColor(accounts: Account[], id: string): CSSProperties {
  const hex = PALETTE[Math.max(0, accounts.findIndex(a => a.id === id)) % PALETTE.length];
  return hex ? colorVars(hex) : { '--c': 'var(--accent)', '--c-fg': 'var(--accent-fg)' } as CSSProperties;
}
const colorVars = (hex: string) => ({ '--c': hex, '--c-fg': contrast(parse(hex), [255, 255, 255]) >= 4.5 ? '#fff' : '#000' }) as CSSProperties;
export function eventColor(e: Pick<CalendarEvent, 'category' | 'accountId'>, accounts: Account[], categories: Category[]): CSSProperties {
  const c = e.category && categories.find(k => k.name === e.category)?.color;
  return c && /^#[0-9a-f]{6}$/i.test(c) ? colorVars(c) : calendarColor(accounts, e.accountId);
}
export function useEventColor() {
  const accounts = useStore(s => s.accounts), categories = useStore(s => s.categories);
  return (e: Pick<CalendarEvent, 'category' | 'accountId'>) => eventColor(e, accounts, categories);
}

export const isMine = (e: CalendarEvent, account?: Account) => Boolean(account?.email && e.organizer.toLowerCase().includes(account.email.toLowerCase()));
/** The organizer as a person would say it. */
export const organizerName = (e: CalendarEvent, account?: Account) => isMine(e, account) ? 'You' : e.attendees.find(a => a.address.toLowerCase() === e.organizer.toLowerCase())?.name || e.organizer;

/** An account's calendar, contacts and tasks go by its address, as in the folder pane; two accounts can share a person's name. */
export const accountLabel = (a: Account) => a.email || a.name;

export const SHOW_AS: Record<CalendarEvent['showAs'], string> = { free: 'Free', tentative: 'Tentative', busy: 'Busy', oof: 'Out of office', elsewhere: 'Working elsewhere' };
export const REMINDERS: [number | null, string][] = [[null, 'None'], [0, 'At start time'], [5, '5 minutes before'], [10, '10 minutes before'], [15, '15 minutes before'], [30, '30 minutes before'], [60, '1 hour before'], [120, '2 hours before'], [1080, '18 hours before'], [1440, '1 day before'], [2880, '2 days before'], [10080, '1 week before']];
export function reminderText(m: number | null) {
  const known = REMINDERS.find(r => r[0] === m);
  return known ? known[1] : m! % 1440 === 0 ? `${m! / 1440} days before` : m! % 60 === 0 ? `${m! / 60} hours before` : `${m} minutes before`;
}

// ---- wording for dates ---------------------------------------------------------------------------------
const formats = new Map<string, Intl.DateTimeFormat>();
export function fmt(o: Intl.DateTimeFormatOptions) { const k = zone() + JSON.stringify(o); let f = formats.get(k); if (!f) formats.set(k, f = new Intl.DateTimeFormat(undefined, o)); return f; }
export const time = (t: number) => fmt({ hour: 'numeric', minute: '2-digit' }).format(t);
export const longDay = (t: number) => fmt({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(t);
export function whenText(e: L.Span) {
  if (e.allDay) return `${fmt({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).formatRange(e.start, L.lastDay(e))}, all day`;
  return fmt({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).formatRange(e.start, e.end);
}
export function lengthText(ms: number) {
  const m = Math.round(ms / L.MINUTE), n = (v: number, unit: string) => `${Number(v.toFixed(2)).toLocaleString()} ${unit}${v === 1 ? '' : 's'}`;
  return m < 60 ? n(m, 'minute') : m < 1440 ? n(m / 60, 'hour') : n(m / 1440, 'day');
}
export function rangeTitle(view: L.CalendarView, days: number[], date: number, short = false) {
  const month = short ? 'short' : 'long';
  if (view === 'month') return fmt({ month: 'long', year: 'numeric' }).format(date);
  if (view === 'day') return fmt({ weekday: month, day: 'numeric', month, year: 'numeric' }).format(date);
  return fmt({ day: 'numeric', month, year: 'numeric' }).formatRange(days[0]!, days.at(-1)!);
}
/** What an event's colours and icons say, for screen readers, which read its name and place first. */
export const describe = (e: CalendarEvent) => [whenText(e), SHOW_AS[e.showAs], e.recurring && 'repeats', e.category].filter(Boolean).join(', ');
