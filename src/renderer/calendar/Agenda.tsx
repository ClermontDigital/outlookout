import type { CalendarEvent } from '../../shared/types.ts';
import { Icon } from '../lib/icons.tsx';
import { Button } from '../lib/ui.tsx';
import { EventChip } from './EventChip.tsx';
import * as L from './layout.ts';
import { fmt, keyOf, longDay, newEvent, time, useEventColor } from './store.ts';

/** What's coming up, day by day. Days with nothing on are left out. */
export function Agenda({ days, events, now }: { days: number[]; events: CalendarEvent[]; now: number }) {
  const color = useEventColor();
  const busy = days.map(day => ({ day, list: events.filter(e => L.overlaps(e, day, L.addDays(day, 1))).sort((a, b) => Number(L.isBar(b)) - Number(L.isBar(a)) || a.start - b.start) })).filter(d => d.list.length);
  if (!busy.length) return <div className="cal-view agenda-view mod-blank"><Icon name="calendar_agenda" size={48} /><h2>Nothing planned</h2><p>There is nothing in your calendar for the next five weeks from {fmt({ day: 'numeric', month: 'long' }).format(days[0])}.</p><Button icon="calendar_add" onClick={() => newEvent()}>New appointment</Button></div>;
  return <div className="cal-view agenda-view">
    {busy.map(({ day, list }) => <section key={day} className={'ag-day' + (L.sameDay(day, now) ? ' today' : '')} aria-label={longDay(day)}>
      <h2 className="ag-date"><b>{new Date(day).getDate()}</b><span>{L.sameDay(day, now) ? 'Today' : fmt({ weekday: 'long' }).format(day)}<small>{fmt({ month: 'long', year: 'numeric' }).format(day)}</small></span></h2>
      <ul>{list.map(e => <li key={keyOf(e)}>
        <span className="ag-time" aria-hidden="true">{L.isBar(e) || (e.start < day && e.end >= L.addDays(day, 1)) ? 'All day' : <>{e.start < day ? 'Continues' : time(e.start)}<small>{e.end > L.addDays(day, 1) ? 'to next day' : e.start < day ? `until ${time(e.end)}` : time(e.end)}</small></>}</span>
        <EventChip event={e} kind="agenda" color={color(e)} short={!e.location} />
      </li>)}</ul>
    </section>)}
  </div>;
}
