import { useEffect } from 'react';
import { Icon } from '../lib/icons.tsx';
import { Button } from '../lib/ui.tsx';
import type { CalendarEvent } from '../../shared/types.ts';
import { EventChip } from './EventChip.tsx';
import * as L from './layout.ts';
import { search } from './search.ts';
import { fmt, found, longDay, setView, showDay, time, useEventColor } from './store.ts';

/** What a search found: what is still to come first, then what has been, latest first. */
export function SearchResults({ now, hidden }: { now: number; hidden: string[] }) {
  const text = search.use(s => s.text), { items, loaded, loading, error } = found.use(s => s), color = useEventColor();
  useEffect(() => { const t = setTimeout(() => void found.reload(), loaded ? 150 : 0); return () => clearTimeout(t); }, [text]);
  const all = items.filter(e => !hidden.includes(e.accountId)), over = (e: CalendarEvent) => Math.max(e.end, e.start + 1) <= now;
  const groups = [{ name: 'Coming up', list: all.filter(e => !over(e)) }, { name: 'Past', list: all.filter(over) }].filter(g => g.list.length);
  const said = !loaded || loading ? '' : all.length === 1 ? '1 event found' : `${all.length >= 200 ? 'The first 200' : all.length} events found`;
  const open = (e: CalendarEvent) => { showDay(e.start, e.id); setView('day'); };
  return <div className="cal-view agenda-view search-view">
    <p className="sr" role="status">{said}</p>
    {error ? <div className="mod-blank"><Icon name="error_circle" size={48} /><h2>The search didn’t work</h2><p>{error}</p><Button onClick={() => void found.reload()}>Try again</Button></div>
      : !groups.length ? loaded && !loading && <div className="mod-blank"><Icon name="search" size={48} /><h2>Nothing found</h2><p>No event has “{text.trim()}” in its title, place, people or notes{hidden.length ? ', in the calendars that are switched on' : ''}.</p></div>
      : groups.map(g => <section key={g.name} aria-label={g.name}><h2 className="search-group">{g.name}</h2><ul>{g.list.map(e => <li key={e.id}>
        <button className="search-day" title="Show this day" aria-label={`Show ${longDay(e.start)}`} onClick={() => open(e)}><b>{fmt({ weekday: 'short', day: 'numeric', month: 'short', ...L.sameYear(e.start, now) ? {} : { year: 'numeric' } }).format(e.start)}</b><small>{e.allDay ? 'All day' : time(e.start)}</small></button>
        <EventChip event={e} kind="agenda" color={color(e)} short={!e.location} />
      </li>)}</ul></section>)}
  </div>;
}
