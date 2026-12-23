import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as Pointer } from 'react';
import type { CalendarEvent } from '../../shared/types.ts';
import { focusAfter, openMenu } from '../lib/ui.tsx';
import { EventChip, QuickAdd, track } from './EventChip.tsx';
import * as L from './layout.ts';
import { Popup } from './pickers.tsx';
import { cal, change, fmt, goTo, longDay, newEvent, quickAdd, setView, useEventColor } from './store.ts';

const BAR = 24, TOP = 28;
const wholeDay = (d: number, to = d): L.Span => ({ start: Math.min(d, to), end: L.addDays(Math.max(d, to), 1), allDay: true });

/** Everything on one day, for days with more than fits. */
export function MorePopup({ day, anchor, events, onClose }: { day: number; anchor: Element; events: CalendarEvent[]; onClose: () => void }) {
  const color = useEventColor(), list = events.filter(e => L.overlaps(e, day, L.addDays(day, 1))).sort((a, b) => Number(L.isBar(b)) - Number(L.isBar(a)) || a.start - b.start);
  return <Popup anchor={anchor} onClose={onClose} label={longDay(day)} className="more-popup">
    <button className="more-day" onClick={() => { goTo(day); setView('day'); }}>{fmt({ weekday: 'long', day: 'numeric', month: 'long' }).format(day)}</button>
    <div className="cal-view month more-list">{list.map(e => <EventChip key={`${e.id}:${e.start}`} event={e} kind="bar" color={color(e)} before={e.start < day} after={e.end > L.addDays(day, 1)} />)}</div>
  </Popup>;
}

export function MonthGrid({ days, events, now, month }: { days: number[]; events: CalendarEvent[]; now: number; month: number }) {
  const slot = cal.use(s => s.slot), color = useEventColor();
  const box = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState(3);
  const [ghost, setGhost] = useState<CalendarEvent | null>(null);
  const [typing, setTyping] = useState<string | null>(null);
  const [more, setMore] = useState<{ day: number; anchor: Element } | null>(null);
  const weeks = days.length / 7, first = days[0]!, end = L.addDays(days.at(-1)!, 1);

  useLayoutEffect(() => {
    const el = box.current!, measure = () => setLines(Math.max(1, Math.floor((el.querySelector('.mg-week')!.clientHeight - TOP - 2) / BAR)));
    measure();
    const o = new ResizeObserver(measure);
    o.observe(el);
    return () => o.disconnect();
  }, [weeks]);
  const rows = useMemo(() => Array.from({ length: weeks }, (_, w) => { const week = days.slice(w * 7, w * 7 + 7); return L.fit(L.bars(events, week), 7, lines); }), [events, first, weeks, lines]);
  const ghosts = ghost ? Array.from({ length: weeks }, (_, w) => L.bars([ghost], days.slice(w * 7, w * 7 + 7))[0]) : [];

  const count = (d: number) => events.filter(e => L.overlaps(e, d, L.addDays(d, 1))).length;
  const inMonth = (d: number) => new Date(d).getMonth() === new Date(month).getMonth();
  const home = slot && slot.start >= first && slot.start < end ? L.startOfDay(slot.start) : days.find(d => L.sameDay(d, cal.get().date)) ?? first;
  const last = useRef(home);
  useEffect(() => {
    if (last.current === home) return;
    last.current = home;
    if (document.activeElement?.matches('.month-grid [data-cell]')) box.current!.querySelector<HTMLElement>('[data-cell][tabindex="0"]')?.focus();
  });

  const hit = (x: number, y: number) => {
    const g = box.current!.querySelector('.mg-weeks')!.getBoundingClientRect();
    const col = Math.max(0, Math.min(6, Math.floor((x - g.left) / g.width * 7))), row = Math.max(0, Math.min(weeks - 1, Math.floor((y - g.top) / g.height * weeks)));
    return days[row * 7 + col]!;
  };
  const choose = (e: Pointer, day: number) => {
    if (e.button !== 0 || (e.target as Element).closest('input')) return;
    const was = cal.get().slot;
    setTyping(null);
    cal.set({ slot: wholeDay(day), date: inMonth(day) ? day : cal.get().date, selected: null, peek: null });
    track(e, null, { move: (x, y) => cal.set({ slot: wholeDay(day, hit(x, y)) }), done: moved => { if (moved) setTyping(''); }, cancel: () => cal.set({ slot: was }) });
  };
  const grab = (e: Pointer<HTMLElement>, event: CalendarEvent, edge: 'start' | 'end' | null) => {
    const from = hit(e.clientX, e.clientY);
    let next = event;
    track(e, null, {
      move: (x, y) => { const to = hit(x, y); next = edge ? L.resizeTo(event, edge, to, 0) : L.moveBy(event, L.daysBetween(from, to)); setGhost(next); },
      done: moved => { setGhost(null); if (moved) void change(event, next); }, cancel: () => setGhost(null),
    });
  };
  const key = (e: React.KeyboardEvent) => {
    if (!(e.target as Element).matches('[data-cell]') || e.altKey || e.ctrlKey || e.metaKey) return;
    const pick = (d: number) => { e.preventDefault(); e.stopPropagation(); cal.set({ slot: wholeDay(d), date: d, selected: null }); };
    const by: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (e.key in by) {
      if (e.shiftKey && slot && by[e.key]) { e.preventDefault(); e.stopPropagation(); const to = L.addDays(slot.end, by[e.key]!); if (to > slot.start) cal.set({ slot: { ...slot, end: to } }); }
      else pick(L.addDays(home, by[e.key]!));
    } else if (e.key === 'PageDown') pick(L.addMonths(home, 1));
    else if (e.key === 'PageUp') pick(L.addMonths(home, -1));
    else if (e.key === 'Home' || e.key === 'End') { const i = days.indexOf(home); pick(days[i - i % 7 + (e.key === 'Home' ? 0 : 6)]!); }
    else if (e.key === 'Enter' || (e.key.length === 1 && e.key !== ' ')) { e.preventDefault(); e.stopPropagation(); if (!slot) cal.set({ slot: wholeDay(home) }); setTyping(e.key === 'Enter' ? '' : e.key); }
  };
  return <div className="cal-view month month-grid" ref={box} style={{ ['--weeks' as string]: weeks }}>
    <div role="grid" aria-label={fmt({ month: 'long', year: 'numeric' }).format(month)} aria-multiselectable="true" className="mg" onKeyDown={key}>
      <div role="row" className="mg-heads">{days.slice(0, 7).map(d => <span key={d} role="columnheader" aria-label={fmt({ weekday: 'long' }).format(d)}>{fmt({ weekday: 'short' }).format(d)}</span>)}</div>
      <div role="rowgroup" className="mg-weeks">
        {rows.map(({ shown, more: rest }, w) => <div role="row" className="mg-week" key={w}>
          {days.slice(w * 7, w * 7 + 7).map((d, i) => {
            const today = L.sameDay(d, now), date = new Date(d), firstOne = date.getDate() === 1 || (w === 0 && i === 0);
            return <div key={i} role="gridcell" data-cell tabIndex={d === home ? 0 : -1} aria-label={longDay(d) + (today ? ', today' : '') + (count(d) ? `, ${count(d)} ${count(d) === 1 ? 'event' : 'events'}` : '')} aria-current={today ? 'date' : undefined} aria-selected={Boolean(slot && d >= L.startOfDay(slot.start) && d < slot.end)}
              className={'mg-day' + (today ? ' today' : '') + (inMonth(d) ? '' : ' out') + (L.isWeekend(d) ? ' weekend' : '')}
              onPointerDown={e => choose(e, d)} onDoubleClick={() => newEvent({}, wholeDay(d))}
              onContextMenu={e => { e.preventDefault(); cal.set({ slot: wholeDay(d) }); openMenu({ x: e.clientX, y: e.clientY }, [
                { label: 'New appointment', icon: 'calendar_add', run: () => { const start = L.at(d, 540); newEvent({}, { start, end: start + 30 * L.MINUTE, allDay: false }); } },
                { label: 'New all-day event', icon: 'calendar_day', run: () => newEvent({}, wholeDay(d)) }, 'separator', { label: 'Show this day', icon: 'calendar_day', run: () => { goTo(d); setView('day'); } }]); }}>
              <span className="mg-date"><b>{date.getDate()}</b>{firstOne && ` ${fmt({ month: 'short' }).format(d)}`}</span>
              {shown.filter(b => b.col === i).map(b => <EventChip key={`${b.event.id}:${b.event.start}`} event={b.event} kind="bar" color={color(b.event)} before={b.before} after={b.after} dimmed={ghost?.id === b.event.id} onGrab={grab} style={{ top: TOP + b.lane * BAR, width: `calc(${b.span * 100}% - 6px)` }} />)}
              {ghosts[w]?.col === i && <EventChip event={ghosts[w]!.event} kind="bar" color={color(ghosts[w]!.event)} before={ghosts[w]!.before} after={ghosts[w]!.after} ghost style={{ top: TOP, width: `calc(${ghosts[w]!.span * 100}% - 6px)` }} />}
              {rest[i]! > 0 && <button className="more" style={{ top: TOP + (lines - 1) * BAR }} aria-label={`+${rest[i]} more on ${longDay(d)}`} onPointerDown={e => e.stopPropagation()} onClick={e => setMore({ day: d, anchor: e.currentTarget })}>+{rest[i]} more</button>}
              {typing !== null && slot && L.sameDay(slot.start, d) && <QuickAdd initial={typing} onDone={(subject, byKey) => { const done = () => { setTyping(null); if (subject) quickAdd(subject, slot.allDay ? slot : wholeDay(d)); }; if (byKey) focusAfter(done, () => box.current?.querySelector<HTMLElement>('[data-cell][tabindex="0"]')); else done(); }} />}
            </div>;
          })}
        </div>)}
      </div>
    </div>
    {more && <MorePopup {...more} events={events} onClose={() => setMore(null)} />}
  </div>;
}
