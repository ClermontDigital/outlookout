import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as Pointer } from 'react';
import type { CalendarEvent } from '../../shared/types.ts';
import { useStore } from '../lib/store.ts';
import { focusAfter, openMenu } from '../lib/ui.tsx';
import { EventChip, QuickAdd, track } from './EventChip.tsx';
import { MorePopup } from './MonthGrid.tsx';
import * as L from './layout.ts';
import { cal, change, fmt, goTo, longDay, newEvent, quickAdd, setView, time, useEventColor } from './store.ts';

const HOUR_PX = 48, BAR = 24, HEAD = 48, LANES = 4;
/** How tall a block is, and how many lines of its title fit. */
const size = (s: { from: number; to: number }) => { const height = Math.max(22, (s.to - s.from) / 60 * HOUR_PX - 2); return { height, ['--lines' as string]: Math.max(1, Math.floor((height - 6) / 16)) }; };
type Hit = { day: number; minute: number; allDay: boolean };

/** Day, Work Week and Week: hours down the side, a column for each day, long events in a row on top. */
export function TimeGrid({ days, events, now }: { days: number[]; events: CalendarEvent[]; now: number }) {
  const workStart = useStore(s => s.settings.workStart), workEnd = useStore(s => s.settings.workEnd);
  const slot = cal.use(s => s.slot), color = useEventColor();
  const scroller = useRef<HTMLDivElement>(null), area = useRef<HTMLDivElement>(null);
  const [ghost, setGhost] = useState<CalendarEvent | null>(null);
  const [typing, setTyping] = useState<string | null>(null);
  const [more, setMore] = useState<{ day: number; anchor: Element } | null>(null);
  const first = days[0]!, end = L.addDays(days.at(-1)!, 1), n = days.length;

  const long = useMemo(() => events.filter(L.isBar), [events]);
  const lanes = useMemo(() => L.fit(L.bars(long, days), n, LANES), [long, first, n]);
  const segments = useMemo(() => days.map(d => L.daySegments(events, d)), [events, first, n]);
  const lines = Math.max(1, ...lanes.shown.map(b => b.lane + 1), ...lanes.more.map(m => m ? LANES : 0));
  const headHeight = HEAD + lines * BAR + 12;

  // Open at the start of the working day, or near the present when that would be out of sight.
  useLayoutEffect(() => {
    const el = scroller.current!, room = el.clientHeight - headHeight, at = L.minuteOf(now) / 60 * HOUR_PX;
    let top = Math.max(0, workStart * HOUR_PX - 12);
    if (now >= first && now < end && (at < top || at > top + room - HOUR_PX)) top = at - room / 3;
    el.scrollTop = top;
  }, [n]);

  // The one cell Tab lands on: where the picked time starts, or the start of work.
  const home = slot && slot.start >= first && slot.start < end ? { day: L.startOfDay(slot.start), minute: slot.allDay ? -1 : Math.floor(L.minuteOf(slot.start) / 30) * 30 } : { day: days.find(d => L.sameDay(d, now)) ?? first, minute: workStart * 60 };
  const cellKey = `${home.day}:${home.minute}`, last = useRef(cellKey);
  useEffect(() => {
    if (last.current === cellKey) return;
    last.current = cellKey;
    if (document.activeElement?.matches('.time-grid [data-cell]')) scroller.current!.querySelector<HTMLElement>('[data-cell][tabindex="0"]')?.focus();
  });

  const hit = (x: number, y: number): Hit => {
    const r = area.current!.getBoundingClientRect(), s = scroller.current!.getBoundingClientRect();
    return { day: days[Math.max(0, Math.min(n - 1, Math.floor((x - r.left) / r.width * n)))]!, minute: Math.max(0, Math.min(1440, (y - r.top) / HOUR_PX * 60)), allDay: y < s.top + headHeight };
  };

  /** Drag across empty space to choose a time. */
  const choose = (e: Pointer, from: Hit) => {
    if (e.button !== 0 || (e.target as Element).closest('input')) return;
    const floor = (h: Hit) => ({ day: from.day, minute: Math.min(1410, Math.floor(h.minute / 30) * 30) });
    const span = (to: Hit): L.Span => from.allDay ? { start: Math.min(from.day, to.day), end: L.addDays(Math.max(from.day, to.day), 1), allDay: true } : L.slotSpan(floor(from), floor(to));
    const was = cal.get().slot, start = span(from);
    const again = typing === null && was && was.start === start.start && was.allDay === start.allDay && document.activeElement?.closest('.time-grid');
    setTyping(null);
    cal.set({ slot: start, selected: null, peek: null });
    track(e, scroller.current, {
      move: (x, y) => cal.set({ slot: span(hit(x, y)) }),
      // Outlook starts typing on a second click or after a drag; a single click only picks the time.
      done: moved => { if (moved || again) setTyping(''); },
      cancel: () => cal.set({ slot: was }),
    });
  };

  const grab = (e: Pointer<HTMLElement>, event: CalendarEvent, edge: 'start' | 'end' | null) => {
    const from = hit(e.clientX, e.clientY);
    const offset = L.daysBetween(event.start, from.day) * 1440 + from.minute - L.minuteOf(event.start);
    let next = event;
    const place = (to: Hit): CalendarEvent => {
      if (edge) return L.resizeTo(event, edge, to.day, L.snap(to.minute));
      if (L.isBar(event) && !event.allDay) return L.moveBy(event, L.daysBetween(from.day, to.day));
      if (to.allDay) return event.allDay ? L.moveBy(event, L.daysBetween(from.day, to.day)) : L.placeAllDay(event, to.day);
      if (event.allDay) return L.placeAt(event, to.day, L.snap(to.minute - 15, 30));
      const total = L.daysBetween(first, to.day) * 1440 + L.snap(to.minute - offset);
      return L.placeAt(event, L.addDays(first, Math.floor(total / 1440)), ((total % 1440) + 1440) % 1440);
    };
    track(e, scroller.current, { move: (x, y) => { next = place(hit(x, y)); setGhost(next); }, done: moved => { setGhost(null); if (moved) void change(event, next); }, cancel: () => setGhost(null) });
  };

  const startTyping = (text: string) => { if (!slot) cal.set({ slot: { start: L.at(home.day, home.minute), end: L.at(home.day, home.minute + 30), allDay: false } }); setTyping(text); };
  const key = (e: React.KeyboardEvent) => {
    if (!(e.target as Element).matches('[data-cell]')) return;
    const { day, minute } = home, s = slot ?? { start: L.at(day, minute), end: L.at(day, minute + 30), allDay: false };
    const pick = (d: number, m: number) => {
      e.preventDefault(); e.stopPropagation();
      if (d < first || d >= end) goTo(d);
      cal.set({ slot: m < 0 ? { start: d, end: L.addDays(d, 1), allDay: true } : L.slotSpan({ day: d, minute: m }, { day: d, minute: m }), selected: null });
    };
    const extend = (by: number) => { e.preventDefault(); e.stopPropagation(); const to = s.allDay ? L.addDays(s.end, by) : s.end + by * 30 * L.MINUTE; if (to > s.start && (s.allDay || L.daysBetween(s.start, to - 1) === 0)) cal.set({ slot: { ...s, end: to } }); };
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    switch (e.key) {
      case 'ArrowDown': if (e.shiftKey && !s.allDay) extend(1); else pick(day, minute < 0 ? 0 : Math.min(1410, minute + 30)); break;
      case 'ArrowUp': if (e.shiftKey && !s.allDay) extend(-1); else pick(day, minute - 30 < 0 ? -1 : minute - 30); break;
      case 'ArrowRight': if (e.shiftKey && s.allDay) extend(1); else pick(L.addDays(day, 1), minute); break;
      case 'ArrowLeft': if (e.shiftKey && s.allDay) extend(-1); else pick(L.addDays(day, -1), minute); break;
      case 'Home': pick(day, workStart * 60); break;
      case 'End': pick(day, Math.max(0, workEnd * 60 - 30)); break;
      case 'PageDown': pick(L.addDays(day, n === 1 ? 1 : 7), minute); break;
      case 'PageUp': pick(L.addDays(day, n === 1 ? -1 : -7), minute); break;
      case 'Enter': e.preventDefault(); e.stopPropagation(); startTyping(''); break;
      default: if (e.key.length === 1 && e.key !== ' ') { e.preventDefault(); e.stopPropagation(); startTyping(e.key); }
    }
  };
  const firstStop = () => scroller.current?.querySelector<HTMLElement>('[data-cell][tabindex="0"]');
  const quick = typing !== null && slot && <QuickAdd initial={typing} onDone={(subject, byKey) => { const done = () => { setTyping(null); if (subject) quickAdd(subject, slot); }; if (byKey) focusAfter(done, firstStop); else done(); }} />;
  const menu = (e: React.MouseEvent, at: L.Span) => {
    e.preventDefault();
    const span = slot && at.start >= slot.start && at.start < slot.end && at.allDay === slot.allDay ? slot : at;
    cal.set({ slot: span });
    openMenu({ x: e.clientX, y: e.clientY }, [
      { label: 'New appointment', icon: 'calendar_add', run: () => newEvent({}, span) },
      { label: 'New all-day event', icon: 'calendar_day', run: () => newEvent({}, { start: L.startOfDay(span.start), end: L.addDays(L.startOfDay(span.start), 1), allDay: true }) }, 'separator',
      { label: 'Go to today', icon: 'calendar_today', run: () => goTo(Date.now()) },
    ]);
  };

  const inSlot = (from: number, to: number) => slot && !slot.allDay && slot.start < to && slot.end > from;
  const ghostSegments = ghost && !L.isBar(ghost) ? days.map(d => L.daySegments([ghost], d)[0]) : [];
  const ghostBar = ghost && L.isBar(ghost) ? L.bars([ghost], days)[0] : undefined;
  return <div className="cal-view time-grid" ref={scroller} style={{ scrollPaddingTop: headHeight, ['--days' as string]: n, ['--hour' as string]: `${HOUR_PX}px`, ['--head' as string]: `${headHeight}px` }}>
    <div role="grid" aria-label="Calendar" aria-multiselectable="true" onKeyDown={key}>
      <div className="tg-top">
        <div role="row" className="tg-row tg-heads">
          <span role="columnheader" className="tg-corner"><span className="sr">Time</span></span>
          {days.map(d => <div role="columnheader" key={d} className={'tg-head' + (L.sameDay(d, now) ? ' today' : '')} aria-current={L.sameDay(d, now) ? 'date' : undefined}>
            <button tabIndex={-1} title={`Show ${longDay(d)}`} onClick={() => { goTo(d); setView('day'); }}><span className="tg-num">{new Date(d).getDate()}</span>{' '}<span className="tg-dow">{fmt({ weekday: n > 1 ? 'short' : 'long' }).format(d)}</span><span className="sr">, {fmt({ month: 'long', year: 'numeric' }).format(d)}</span></button>
          </div>)}
        </div>
        <div role="row" className="tg-row tg-allday" style={{ height: lines * BAR + 12 }}>
          <span role="rowheader" className="tg-label"><span className="sr">All day</span></span>
          {days.map((d, i) => <div key={i} role="gridcell" data-cell tabIndex={home.day === d && home.minute < 0 ? 0 : -1} aria-label={`${longDay(d)}, all day`} aria-selected={Boolean(slot?.allDay && d >= slot.start && d < slot.end)}
            className="tg-cell day" onPointerDown={e => choose(e, { day: d, minute: 0, allDay: true })} onDoubleClick={() => newEvent({}, { start: d, end: L.addDays(d, 1), allDay: true })} onContextMenu={e => menu(e, { start: d, end: L.addDays(d, 1), allDay: true })}>
            {lanes.shown.filter(b => b.col === i).map(b => <EventChip key={`${b.event.id}:${b.event.start}`} event={b.event} kind="bar" color={color(b.event)} before={b.before} after={b.after} dimmed={ghost?.id === b.event.id} onGrab={grab} style={{ top: b.lane * BAR + 2, width: `calc(${b.span * 100}% - 4px)` }} />)}
            {ghostBar?.col === i && <EventChip event={ghostBar.event} kind="bar" color={color(ghostBar.event)} ghost style={{ top: 2, width: `calc(${ghostBar.span * 100}% - 4px)` }} />}
            {lanes.more[i]! > 0 && <button className="more" style={{ top: (LANES - 1) * BAR + 2 }} onPointerDown={e => e.stopPropagation()} onClick={e => setMore({ day: d, anchor: e.currentTarget })}>+{lanes.more[i]} more</button>}
            {slot?.allDay && L.sameDay(slot.start, d) && quick}
          </div>)}
        </div>
      </div>
      <div className="tg-body">
        {Array.from({ length: 48 }, (_, r) => {
          const minute = r * 30, work = minute >= workStart * 60 && minute < workEnd * 60;
          return <div role="row" className={'tg-row tg-slot' + (r % 2 ? ' half' : '')} key={r}>
            <span role="rowheader" className="tg-label">{r % 2 || !r ? <span className="sr">{time(new Date(2024, 0, 1, 0, minute).getTime())}</span> : fmt({ hour: 'numeric' }).format(new Date(2024, 0, 1, r / 2))}</span>
            {days.map((d, i) => {
              const from = L.at(d, minute), to = L.at(d, minute + 30);
              return <div key={i} role="gridcell" data-cell tabIndex={home.day === d && home.minute === minute ? 0 : -1} aria-label={`${longDay(d)}, ${time(from)}`} aria-selected={Boolean(inSlot(from, to))}
                className={'tg-cell' + (work && !L.isWeekend(d) ? ' work' : '') + (L.sameDay(d, now) ? ' today' : '')}
                onPointerDown={e => choose(e, hit(e.clientX, e.clientY))} onDoubleClick={() => newEvent({}, slot ?? { start: from, end: to, allDay: false })} onContextMenu={e => menu(e, { start: from, end: to, allDay: false })}>
                {segments[i]!.filter(s => Math.min(47, Math.floor(s.from / 30)) === r).map(s => <EventChip key={`${s.event.id}:${s.event.start}`} event={s.event} kind="block" color={color(s.event)} before={s.before} after={s.after} short={s.to - s.from < 60} slim={s.cols - s.span > (s.to - s.from < 60 ? 0 : 1)} dimmed={ghost?.id === s.event.id} onGrab={grab}
                  style={{ top: (s.from - minute) / 60 * HOUR_PX, ...size(s), left: `calc((100% - 10px) * ${s.col / s.cols} + 1px)`, width: `calc((100% - 10px) * ${s.span / s.cols} - 2px)` }} />)}
                {slot && !slot.allDay && slot.start >= from && slot.start < to && quick && <div className="quick-slot" style={{ height: Math.max(24, (Math.min(slot.end, L.addDays(d, 1)) - slot.start) / L.HOUR * HOUR_PX) }}>{quick}</div>}
              </div>;
            })}
          </div>;
        })}
        <div className="tg-area" ref={area} aria-hidden="true">
          {ghostSegments.map((s, i) => s && <EventChip key={i} event={s.event} kind="block" color={color(s.event)} before={s.before} after={s.after} short={s.to - s.from < 60} ghost style={{ top: s.from / 60 * HOUR_PX, ...size(s), left: `calc(${i / n * 100}% + 1px)`, width: `calc(${100 / n}% - 12px)` }} />)}
          {now >= first && now < end && <i className="tg-now" style={{ top: L.minuteOf(now) / 60 * HOUR_PX }}><b style={{ left: `${L.daysBetween(first, now) / n * 100}%`, width: `${100 / n}%` }} /></i>}
        </div>
      </div>
    </div>
    {more && <MorePopup {...more} events={events} onClose={() => setMore(null)} />}
  </div>;
}
