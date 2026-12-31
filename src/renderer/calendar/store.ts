import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { accountName, isShared, ownAccounts, writableCalendars } from '../../shared/accounts.ts';
import type { Account, Answer, CalendarEvent, Category, EventInput } from '../../shared/types.ts';
import { contrast, parse } from '../../shared/themes.ts';
import { ask } from '../dialogs/ask.tsx';
import { call, on } from '../lib/api.ts';
import { attempt, get as app, leave, set as go, toast, unsaved, useStore } from '../lib/store.ts';
import { createRows, createStore } from '../lib/rows.ts';
import { focusAfter } from '../lib/ui.tsx';
import { zone } from '../lib/zone.ts';
import * as L from './layout.ts';
import { repeatText } from './repeat.ts';
import { search } from './search.ts';

/** What of a series is meant: one date, that one and all after it, or everything. */
export type Part = 'one' | 'following' | 'all';
export interface Editor { event: CalendarEvent | null; draft: EventInput; part: Part }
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
let range: [number, number] = [0, 0], open = false, stale = false;
export const events = createRows<CalendarEvent>(() => call('events.range', ...range),
  (from, to) => { const { selected, peek } = cal.get(); cal.set({ selected: selected === from ? to : selected, peek: peek?.id === from ? { ...peek, id: to } : peek }); });
/** Tells the events on screen apart. It stays the same when a new one is saved. */
export const keyOf = (e: CalendarEvent) => `${events.keyOf(e.id)}:${e.start}`;
/** What a search found, which can be from any time. */
export const found = createRows<CalendarEvent>(async () => { const { text } = search.get(); return text.trim() ? call('events.search', text) : []; });
/** Load from one time to another. Does nothing when that is already loaded and still right. */
export function show(from: number, to: number) { if (from === range[0] && to === range[1] && events.get().loaded && !stale) return; range = [from, to]; stale = false; void events.reload(); }
/** On screen, the calendar follows every change. Behind another module it only notes that there was one, and catches up when it's opened. */
export function watch() { open = true; return () => { open = false; }; }
const changed = () => { if (!open) { stale = true; return; } void events.reload(); if (search.get().text) void found.reload(); };
on('calendar', changed);
on('engine', e => { if (e.state === 'ready') changed(); });
const eventOf = (id: number | null | undefined) => id == null ? undefined : events.get().items.find(e => e.id === id) ?? found.get().items.find(e => e.id === id);
/** An event on screen, in the calendar or among what was found. */
export function useEvent(id: number | null | undefined) { const a = events.use(s => s.items.find(e => e.id === id)), b = found.use(s => s.items.find(e => e.id === id)); return a ?? b; }

/** Change view, staying with whatever is picked: from a week, Day opens on the chosen event's day. */
export function setView(view: L.CalendarView) {
  const s = cal.get(), picked = (eventOf(s.selected) ?? s.slot)?.start;
  const date = picked === undefined ? s.date : Math.max(picked, L.viewDays(s.view, s.date, app().settings.weekStart)[0]!);
  remember('view', view); search.set({ text: '' }); cal.set({ view, date, peek: null });
}
export const goTo = (date: number) => { search.set({ text: '' }); cal.set({ date, slot: null, selected: null, peek: null }); };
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
  // Their own calendar, unless they are only looking at somebody else's.
  const all = writableCalendars(accounts), own = ownAccounts(all), seen = (a: Account) => !hidden.includes(a.id), account = own.find(seen) ?? all.find(seen) ?? own[0];
  if (!account) { toast('Add an account first, so there is a calendar to save to.', { error: true }); return null; }
  return { accountId: account.id, subject: '', location: '', notes: '', start: slot.start, end: slot.end, allDay: slot.allDay, showAs: slot.allDay ? 'free' : 'busy', category: '', reminderMinutes: isShared(account) ? null : slot.allDay ? 1080 : 15, attendees: [], repeat: null, ...patch };
}
/** Set by the appointment window while it holds changes nobody has saved: asks whether they may go. */
export const eventForm: { leave: null | (() => Promise<boolean>) } = { leave: null };
unsaved.add({ dirty: () => !!eventForm.leave, leave: async () => { const ok = !eventForm.leave || await eventForm.leave(); if (ok) { eventForm.leave = null; cal.set({ editor: null }); } return ok; } });
export async function newEvent(patch: Partial<EventInput> = {}, slot = cal.get().slot ?? defaultSlot()) {
  if (eventForm.leave && !await eventForm.leave()) return;
  const draft = draftFrom(slot, patch);
  if (draft) cal.set({ editor: { event: null, draft, part: 'one' }, peek: null });
}
/** One of its dates only, or more of the series? Asked in the same words wherever it matters. */
function which(event: CalendarEvent, title: string, text: string, danger = false): Promise<Part | null> | Part {
  if (!event.recurring) return 'one';
  const known = event.seriesId !== null, one = { id: 'one' as const, label: 'Just this one' }, following = { id: 'following' as const, label: 'This and all following' };
  return ask<Part>({ title, text: `${event.subject ? `“${event.subject}”` : 'This event'} ${event.repeat && event.repeat.every !== 'other' ? `repeats: ${repeatText(event.repeat, app().settings.weekStart).replace(/^E/, 'e')}` : 'repeats'}. ${text}`, buttons: [{ ...one, primary: !danger }, ...known || danger ? [following] : [], ...known ? [{ id: 'all' as const, label: 'The entire series', danger }] : []] });
}
/** Open an event. For one date of a series, ask first how much of it is meant. */
export async function edit(event: CalendarEvent) {
  cal.set({ peek: null, selected: event.id });
  const part = event.seriesId === null ? 'one' : await which(event, 'Open repeating event', 'What do you want to open?');
  if (part) await openEditor(event, part);
}
export async function openEditor(event: CalendarEvent, part: Part) {
  if (eventForm.leave && !await eventForm.leave()) return; // an appointment that is being written isn't replaced unasked
  cal.set({ peek: null, selected: event.id });
  const before = cal.get().editor, e = part === 'one' ? await events.known(event) : await attempt(call('events.series', event.id, part === 'following'));
  // Never in the place of something that was opened or chosen while this was on its way.
  const { editor, selected } = cal.get(); if (!e || editor !== before || (selected !== event.id && selected !== e.id)) return;
  cal.set({ editor: { event: e, draft: toInput(e, part !== 'one'), part } });
}
/** Show an event that was asked for somewhere else, such as in the reminders window. */
export async function openEvent(id: number) {
  const e = await attempt(call('events.get', id)); if (e === undefined || !await leave()) return;
  go({ module: 'calendar' });
  if (!e) { toast('That event is no longer in your calendar.'); return; }
  goTo(e.start); await openEditor(e, 'one');
}
/** Go to the day of an event, from another module. */
export function showDay(start: number, id: number | null) { go({ module: 'calendar' }); goTo(start); cal.set({ selected: id }); }
/** Add an event straight from the grid with just a subject. */
export function quickAdd(subject: string, slot: L.Span) {
  const draft = draftFrom(slot, { subject }), was = cal.get().selected;
  if (draft) void events.save({ ...draft, id: 0, organizer: '', recurring: false, isMeeting: false, seriesId: null, repeat: null, response: null, cancelled: false }, () => call('events.save', draft)).then(e => { if (e && cal.get().selected === was) cal.set({ selected: e.id }); });
}
/** What can be saved of an event. How it repeats is the business of the whole series, not of one of its dates. */
export function toInput(e: CalendarEvent, series = !e.recurring): EventInput {
  const { id, accountId, subject, location, notes, start, end, allDay, showAs, category, reminderMinutes, attendees } = e;
  return { id, accountId, subject, location, notes, start, end, allDay, showAs, category, reminderMinutes, attendees, ...series ? { repeat: e.repeat } : {} };
}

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
  void events.save(next, e => call('events.save', toInput(e)));
  shown?.();
}
/** Events on screen in the order the arrow keys walk through them. */
export function inOrder(view: Element): HTMLElement[] {
  const all = [...view.querySelectorAll<HTMLElement>('[data-event]:not(.floating)')]; if (view.matches('.month, .agenda-view')) return all;
  return all.map(el => ({ el, r: el.getBoundingClientRect() })).sort((a, b) => a.r.left - b.r.left || a.r.top - b.r.top).map(o => o.el);
}
/** Where the keyboard goes when an event is gone: to the one after it, or before it, or else to the grid. */
function neighbours(id: number) {
  const view = document.querySelector('.calendar-main .cal-view'), all = view ? inOrder(view).map(el => el.dataset.event!) : [], i = all.indexOf(String(id)), near = i < 0 ? [] : [...all.slice(i + 1), ...all.slice(0, i).reverse()];
  return () => {
    const at = document.activeElement; if (at && at !== document.body && at.checkVisibility()) return;
    const now = document.querySelector('.calendar-main .cal-view'), next = near.map(k => now?.querySelector<HTMLElement>(`[data-event="${k}"]:not(.floating)`)).find(Boolean);
    (next ?? now?.querySelector<HTMLElement>('[data-cell][tabindex="0"], .btn') ?? document.querySelector<HTMLElement>('.cal-title button'))?.focus();
  };
}
/** Delete an event. For one date of a series, ask first how much of it is meant, unless that is already known. */
export async function remove(asked: CalendarEvent, part?: Part) {
  cal.set({ peek: null });
  const event = await events.known(asked); if (!event) return;
  const name = event.subject || 'this event', quoted = event.subject ? `“${event.subject}”` : name, tells = tellsPeople(event), back = neighbours(event.id);
  const more = [tells && 'Everyone invited will be told it is cancelled.', event.response && event.response !== 'declined' && !event.cancelled && 'The organizer isn’t told. To let them know you aren’t coming, decline it instead.'].filter(Boolean);
  if (event.recurring && !part) part = await which(event, `Delete ${quoted}?`, ['What do you want to delete?', ...more].join(' '), true) ?? undefined;
  else if (event.isMeeting || event.recurring) {
    const detail = part === 'all' ? 'All its dates will be removed from your calendar, past ones too.' : part === 'following' ? 'This date and all after it will be removed from your calendar.' : event.recurring ? 'Only this date will be removed. The others stay in your calendar.' : 'It will be removed from your calendar.';
    part = await attempt(call('host.confirm', { message: `Delete ${quoted}?`, ok: 'Delete', danger: true, detail: [detail, ...more].join(' ') })) ? part ?? 'one' : undefined;
  } else part = 'one';
  if (!part) return;
  const id = part === 'all' ? event.seriesId ?? event.id : event.id, run = () => part === 'following' ? call('events.delete', id, part) : call('events.delete', id);
  const gone = part === 'one' ? await events.remove(id, run) : await attempt(run().then(() => events.reload()).then(() => true));
  if (!gone) return;
  if (found.get().items.length) await found.reload();
  focusAfter(() => cal.set({ selected: null }), () => null); back();
  // Whoever was invited has been told, and can't be untold.
  toast(part === 'one' ? `Deleted ${name}` : `Deleted ${name} and its other dates`, tells ? {} : { action: { label: 'Undo', run: () => void attempt(call('events.restore', id).then(e => {
    if (!e) toast('That can’t be undone any more.'); else if (part === 'one') { events.put(e); cal.set({ selected: e.id }); }
  })) } });
}

const ANSWERED: Record<Answer, [string, string]> = { accepted: ['Accept', 'Accepted'], tentative: ['Accept tentatively', 'Tentatively accepted'], declined: ['Decline', 'Declined'] };
/** Answer a meeting someone else called. Resolves to false when nothing came of it. */
export async function respond(event: CalendarEvent, answer: Answer, part?: Part): Promise<boolean> {
  const back = neighbours(event.id), form = cal.get().editor, [verb, done] = ANSWERED[answer], account = app().accounts.find(a => a.id === event.accountId);
  part ??= event.seriesId === null ? 'one' : await ask<Part>({ title: `${verb}: ${event.subject || 'repeating meeting'}`, text: 'This meeting repeats. What do you want to answer?', buttons: [{ id: 'one', label: 'Just this one' }, { id: 'all', label: 'The entire series', primary: true }] }) ?? undefined;
  if (!part || !await attempt(call('events.respond', part === 'all' ? event.seriesId ?? event.id : event.id, answer).then(() => true))) return false;
  await events.reload(); if (found.get().items.length) await found.reload();
  toast([`${done}.`, event.organizer && account?.kind !== 'local' && 'The organizer will be told.', answer === 'declined' && 'It’s no longer in your calendar.'].filter(Boolean).join(' '));
  // Only the form it was answered from closes, not one that was opened since.
  if (cal.get().editor === form) focusAfter(() => cal.set({ editor: null }), () => null);
  back();
  return true;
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
export const organizerName = (e: CalendarEvent, account?: Account) => isMine(e, account) ? isShared(account) ? account!.name : 'You' : e.attendees.find(a => a.address.toLowerCase() === e.organizer.toLowerCase())?.name || e.organizer;

export const accountLabel = accountName;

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
export const describe = (e: CalendarEvent) => [e.cancelled && 'cancelled', whenText(e), SHOW_AS[e.showAs], e.response === 'none' && 'not answered yet', e.recurring && 'repeats', e.category].filter(Boolean).join(', ');
