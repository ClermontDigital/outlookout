import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isShared, ownAccounts, withCalendar } from '../../shared/accounts.ts';
import type { RibbonTab } from '../mail/ribbon-types.ts';
import '../styles/modules.css';
import '../styles/calendar.css';
import { call, mod, on, shortcut } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { useArrive } from '../lib/motion.ts';
import { attempt, get as app, saveSettings, useStore } from '../lib/store.ts';
import { Button, focusAfter, openMenu } from '../lib/ui.tsx';
import { Agenda } from './Agenda.tsx';
import { categoryMenu } from './EventChip.tsx';
import { EventDialog } from './EventDialog.tsx';
import { EventPeek } from './EventPeek.tsx';
import * as L from './layout.ts';
import { MonthGrid } from './MonthGrid.tsx';
import { MonthNavigator, Popup } from './pickers.tsx';
import { search } from './search.ts';
import { SearchResults } from './SearchResults.tsx';
import { SHOW_AS, VIEWS, accountLabel, cal, calendarColor, change, defaultSlot, edit, events, goTo, newEvent, rangeTitle, remove, setView, show, toggleCalendar, useEvent, useNow, useVisibleEvents, watch } from './store.ts';
import { TimeGrid } from './TimeGrid.tsx';

export default function CalendarModule() {
  const view = cal.use(s => s.view), date = cal.use(s => s.date), hidden = cal.use(s => s.hidden);
  const weekStart = useStore(s => s.settings.weekStart), accounts = useStore(s => s.accounts), paneOpen = useStore(s => s.settings.folderPaneOpen);
  const { loaded, loading, error } = events.use(s => s);
  const visible = useVisibleEvents(), searching = search.use(s => s.text.trim() !== ''), now = useNow(), today = L.startOfDay(now);
  const day = L.startOfDay(date);
  const days = useMemo(() => L.viewDays(view, day, weekStart), [view, day, weekStart]);

  // Load the days on screen together with the two months in the side pane, which show which days are busy.
  const from = Math.min(days[0]!, L.addMonths(L.startOfMonth(day), -2)), to = Math.max(L.addDays(days.at(-1)!, 1), L.addMonths(L.startOfMonth(day), 4));
  useEffect(watch, []);
  useEffect(() => show(from, to), [from, to]);
  useEffect(() => on('command', e => { if (e.command === 'new-item') newEvent(); }), []);
  // Outlook's keys for the views: Ctrl+Alt+1 to 4.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const v = ({ Digit1: 'day', Digit2: 'workweek', Digit3: 'week', Digit4: 'month' } as Record<string, L.CalendarView>)[e.code];
      // On many keyboards the right Alt key counts as Ctrl+Alt, and with a digit it types @ or #.
      if (e.getModifierState('AltGraph') && (e.target as Element).matches('input, textarea')) return;
      if (v && e.altKey && mod(e) && !e.shiftKey && !document.querySelector('dialog[open]')) { e.preventDefault(); setView(v); }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);
  // When the date rolls over at midnight, a calendar left on "today" follows it.
  const yesterday = useRef(today);
  useEffect(() => { if (yesterday.current !== today) { if (L.sameDay(cal.get().date, yesterday.current)) goTo(today); yesterday.current = today; } }, [today]);

  const bold = useMemo(() => {
    const set = new Set<number>();
    for (const e of visible) for (let d = L.startOfDay(e.start), n = 0; d <= L.lastDay(e) && n < 400; d = L.addDays(d, 1), n++) set.add(d);
    return set;
  }, [visible]);
  const [picking, setPicking] = useState<Element | null>(null);
  const main = useRef<HTMLElement>(null);
  // Sliding means moving through time, so a change of view stays put.
  const slidIn = useRef(view);
  useArrive(main, days[0]!, el => slidIn.current === view ? el.querySelectorAll('.cal-view') : []);
  useLayoutEffect(() => { slidIn.current = view; });
  const viewName = VIEWS.find(v => v.id === view)!;
  const next = view === 'month' ? 'month' : view === 'day' ? 'day' : view === 'agenda' ? 'five weeks' : 'week';

  return <div className="mod calendar">
    {paneOpen && <aside className="mod-pane calendar-pane" data-pane aria-label="Calendars">
      <MonthNavigator months={2} value={day} marked={view === 'week' || view === 'workweek' ? days : undefined} isBold={d => bold.has(d)} onPick={goTo} onWeek={d => { goTo(d); if (view !== 'week' && view !== 'workweek') setView('week'); }} />
      {([['My calendars', ownAccounts(accounts)], ['Shared calendars', withCalendar(accounts.filter(isShared))]] as const).map(([title, all]) => all.length > 0 && <Fragment key={title}><h2 className="mod-title">{title}</h2>
        <ul className="calendars">{all.map(a => <li key={a.id}><label className="calendar-row" style={calendarColor(accounts, a.id)} title={isShared(a) ? `${a.name} (${a.email})` : accountLabel(a)}>
          <input type="checkbox" checked={!hidden.includes(a.id)} onChange={() => toggleCalendar(a.id)} /><span>{accountLabel(a)}</span></label></li>)}</ul></Fragment>)}
      {!accounts.length && <p className="mod-note">Add an account to see its calendar here.</p>}
    </aside>}
    <section ref={main} className="mod-card calendar-main" data-pane aria-label="Calendar" aria-busy={loading}>
      <header className="cal-head">
        <button className="icon-btn" aria-label={paneOpen ? 'Hide the calendar pane' : 'Show the calendar pane'} aria-pressed={paneOpen} onClick={() => void saveSettings({ folderPaneOpen: !paneOpen })}><Icon name="panel_left" /></button>
        {!searching && <>
          <Button onClick={() => goTo(Date.now())} disabled={L.sameDay(date, now)}>Today</Button>
          <button className="icon-btn" aria-label={`Back one ${next}`} onClick={() => goTo(L.step(view, day, -1))}><Icon name="chevron_left" /></button>
          <button className="icon-btn" aria-label={`Forward one ${next}`} onClick={() => goTo(L.step(view, day, 1))}><Icon name="chevron_right" /></button>
        </>}
        {searching ? <h1 className="cal-title found"><span>Search results</span><Button icon="dismiss" onClick={() => focusAfter(() => search.set({ text: '' }), () => main.current?.querySelector<HTMLElement>('[data-cell][tabindex="0"], .cal-title button'))}>Close search</Button></h1> : <h1 className="cal-title"><button aria-haspopup="dialog" title="Go to a date" onClick={e => setPicking(e.currentTarget)}><span className="wide">{rangeTitle(view, days, day)}</span><span className="narrow">{rangeTitle(view, days, day, true)}</span><Icon name="chevron_down" size={16} /></button></h1>}
        <div className="cal-views" role="radiogroup" aria-label="View" onKeyDown={e => {
          const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
          if (by) { e.preventDefault(); const bar = e.currentTarget; focusAfter(() => setView(VIEWS[(VIEWS.indexOf(viewName) + by + VIEWS.length) % VIEWS.length]!.id), () => bar.querySelector<HTMLElement>('[aria-checked=true]')); }
        }}>{VIEWS.map(v => <button key={v.id} role="radio" aria-checked={v.id === view} tabIndex={v.id === view ? 0 : -1} onClick={() => setView(v.id)}>{v.label}</button>)}</div>
        <button className="btn cal-view-menu" aria-haspopup="menu" aria-label={`View: ${viewName.label}`} onClick={e => openMenu(e.currentTarget, VIEWS.map(v => ({ label: v.label, checked: v.id === view, run: () => setView(v.id) })))}>{viewName.label}<Icon name="chevron_down" size={12} /></button>
      </header>
      {loading && <div className="loading-line" />}
      {error && !loaded ? <div className="mod-blank"><Icon name="error_circle" size={48} /><h2>Your calendar couldn’t be opened</h2><p>{error}</p><Button onClick={() => void events.reload()}>Try again</Button></div>
        : searching ? <SearchResults now={now} hidden={hidden} />
        : view === 'month' ? <MonthGrid days={days} events={visible} now={now} month={day} />
        : view === 'agenda' ? (loaded ? <Agenda days={days} events={visible} now={now} /> : <div className="mod-blank" />)
        : <TimeGrid days={days} events={visible} now={now} />}
    </section>
    {picking && <Popup anchor={picking} label="Go to a date" className="date-popup" onClose={() => setPicking(null)}><MonthNavigator value={day} isBold={d => bold.has(d)} onPick={d => { goTo(d); setPicking(null); }} /></Popup>}
    <EventPeek />
    <EventDialog />
  </div>;
}

/** The ribbon while the calendar is open. */
export function useCalendarRibbon(): RibbonTab[] {
  const view = cal.use(s => s.view), selected = cal.use(s => s.selected), event = useEvent(selected);
  const categories = useStore(s => s.categories), settings = useStore(s => s.settings);
  const views = { label: 'Arrange', items: VIEWS.map(v => ({ id: `view-${v.id}`, label: v.label, icon: v.icon, active: v.id === view, run: () => setView(v.id) })) };
  const home: RibbonTab = { id: 'home', label: 'Home', groups: [
    { label: 'New', items: [
      { id: 'new-appointment', label: 'New Appointment', icon: 'calendar_add', size: 'large', tone: 'blue', tip: `New appointment (${shortcut('Ctrl+N')})`, run: () => newEvent() },
      { id: 'new-meeting', label: 'New Meeting', icon: 'people_add', size: 'large', tone: 'blue', tip: 'New event with people invited', run: () => focusAfter(newEvent, () => document.querySelector<HTMLElement>('.event-dialog .tokens input')) },
      { id: 'new-event', label: 'All Day Event', icon: 'calendar_day', tone: 'blue', run: () => { const start = L.startOfDay((cal.get().slot ?? defaultSlot()).start); newEvent({}, { start, end: L.addDays(start, 1), allDay: true }); } },
    ] },
    { label: 'Go To', items: [
      { id: 'today', label: 'Today', icon: 'calendar_today', size: 'large', run: () => goTo(Date.now()) },
      { id: 'next7', label: 'Next 7 Days', icon: 'calendar_arrow_right', size: 'large', tip: 'What’s coming up, as a list', run: () => { goTo(Date.now()); setView('agenda'); } },
    ] },
    views,
    { label: 'Actions', items: [
      { id: 'open', label: 'Open', icon: 'open', disabled: !event, run: () => { if (event) void edit(event); } },
      { id: 'show-as', label: 'Show As', icon: 'calendar_clock', disabled: !event, menu: () => event ? (Object.keys(SHOW_AS) as (keyof typeof SHOW_AS)[]).map(k => ({ label: SHOW_AS[k], checked: event.showAs === k, run: () => void change(event, { ...event, showAs: k }) })) : [] },
      { id: 'categorize', label: 'Categorize', icon: 'tag', disabled: !event, menu: () => event ? categoryMenu(event, categories) : [] },
      { id: 'delete', label: 'Delete', icon: 'delete', tone: 'red', disabled: !event, run: () => { if (event) void remove(event); } },
    ] },
  ] };
  const hour = (h: number) => new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).format(new Date(2024, 0, 1, h));
  const viewTab: RibbonTab = { id: 'view', label: 'View', groups: [
    views,
    { label: 'Layout', items: [
      { id: 'pane', label: 'Calendar Pane', icon: 'panel_left', size: 'large', active: settings.folderPaneOpen, run: () => void saveSettings({ folderPaneOpen: !app().settings.folderPaneOpen }) },
      { id: 'reminders', label: 'Reminders', icon: 'alert', tip: 'Show what is due now', run: () => void attempt(call('host.showReminders')) },
      { id: 'week-start', label: 'First Day of Week', icon: 'calendar_week_start', menu: () => (['Sunday', 'Monday'] as const).map((label, i) => ({ label, checked: settings.weekStart === i, run: () => void saveSettings({ weekStart: i as 0 | 1 }) })) },
      { id: 'work-start', label: 'Work Starts', icon: 'clock', menu: () => [6, 7, 8, 9, 10, 11].map(h => ({ label: hour(h), checked: settings.workStart === h, run: () => void saveSettings({ workStart: h }) })) },
      { id: 'work-end', label: 'Work Ends', icon: 'clock', menu: () => [15, 16, 17, 18, 19, 20].map(h => ({ label: hour(h), checked: settings.workEnd === h, run: () => void saveSettings({ workEnd: h }) })) },
    ] },
  ] };
  return [home, viewTab];
}
