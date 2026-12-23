import { useRef, type CSSProperties, type PointerEvent as Pointer } from 'react';
import type { CalendarEvent, Category } from '../../shared/types.ts';
import { Icon } from '../lib/icons.tsx';
import { get as app } from '../lib/store.ts';
import { focusAfter, openMenu, type MenuItem } from '../lib/ui.tsx';
import * as L from './layout.ts';
import { SHOW_AS, cal, change, describe, edit, goTo, remove, time } from './store.ts';

export interface ChipProps {
  event: CalendarEvent; kind: 'block' | 'bar' | 'agenda';
  color: CSSProperties; style?: CSSProperties; before?: boolean; after?: boolean; short?: boolean; slim?: boolean; dimmed?: boolean; ghost?: boolean;
  onGrab?: (e: Pointer<HTMLElement>, event: CalendarEvent, edge: 'start' | 'end' | null) => void;
}

export function eventMenu(event: CalendarEvent): MenuItem[] {
  const { categories } = app();
  return [
    { label: 'Open', icon: 'open', run: () => edit(event) }, 'separator',
    { label: 'Show as', icon: 'calendar_clock', items: (Object.keys(SHOW_AS) as CalendarEvent['showAs'][]).map(k => ({ label: SHOW_AS[k], checked: event.showAs === k, run: () => void change(event, { ...event, showAs: k }) })) },
    { label: 'Categorize', icon: 'tag', disabled: !categories.length, items: categoryMenu(event, categories) }, 'separator',
    { label: 'Delete', icon: 'delete', danger: true, run: () => void remove(event) },
  ];
}
export const categoryMenu = (event: CalendarEvent, categories: Category[]): MenuItem[] => [
  ...categories.map(c => ({ label: c.name, swatch: c.color, checked: event.category === c.name, run: () => void change(event, { ...event, category: event.category === c.name ? '' : c.name }) })),
  'separator', { label: 'Clear category', disabled: !event.category, run: () => void change(event, { ...event, category: '' }) },
];

/** Move or resize with the keyboard: Alt and arrows move, Alt+Shift and arrows change where it ends. */
function nudge(e: CalendarEvent, key: string, resize: boolean): CalendarEvent | null {
  const down = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0, right = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : 0;
  if (!down && !right) return null;
  if (!resize) return e.allDay ? L.moveBy(e, right || down * 7) : L.moveBy(e, right, down * L.SNAP);
  if (e.allDay) return L.resizeTo(e, 'end', L.addDays(L.lastDay(e), right || down), 0);
  return right ? { ...e, end: Math.max(L.addDays(e.end, right), e.start + L.SNAP * L.MINUTE) } : { ...e, end: Math.max(e.end + down * L.SNAP * L.MINUTE, e.start + L.SNAP * L.MINUTE) };
}

/** Moving an event to another day draws it somewhere new; keep the focus on it, and bring it into view if it left the screen. */
function follow(e: CalendarEvent) {
  const find = () => document.querySelector<HTMLElement>(`.cal-view [data-event="${e.id}"]:not(.floating)`);
  focusAfter(() => {}, find);
  if (!find()) focusAfter(() => goTo(e.start), find);
}

export function EventChip({ event, kind, color, style, before, after, short, slim, dimmed, ghost, onGrab }: ChipProps) {
  const selected = cal.use(s => s.selected === event.id);
  const timed = !event.allDay, name = event.subject || '(No subject)';
  const icons = <span className="chip-icons">{event.recurring && <Icon name="arrow_repeat_all" size={12} />}{event.isMeeting && kind !== 'bar' && <Icon name="people" size={12} />}</span>;
  return <button type="button" data-event={event.id} tabIndex={ghost ? -1 : 0} aria-hidden={ghost || undefined}
    className={`chip ${kind} ${event.showAs}${selected ? ' on' : ''}${before ? ' before' : ''}${after ? ' after' : ''}${short ? ' short' : ''}${slim ? ' slim' : ''}${dimmed ? ' dimmed' : ''}${ghost ? ' floating' : ''}`}
    style={{ ...color, ...style }} aria-haspopup="dialog" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight Alt+Shift+ArrowUp Alt+Shift+ArrowDown Delete"
    onPointerDown={e => { e.stopPropagation(); if (e.button === 0) onGrab?.(e, event, null); }}
    onClick={e => { e.stopPropagation(); cal.set({ selected: event.id, peek: { id: event.id, anchor: e.currentTarget, focus: e.detail === 0 } }); }}
    onDoubleClick={e => { e.stopPropagation(); edit(event); }}
    onContextMenu={e => { e.preventDefault(); e.stopPropagation(); cal.set({ selected: event.id, peek: null }); openMenu({ x: e.clientX, y: e.clientY }, eventMenu(event)); }}
    onFocus={() => { if (cal.get().selected !== event.id) cal.set({ selected: event.id }); }}
    onKeyDown={e => {
      const next = e.altKey ? nudge(event, e.key, e.shiftKey) : null;
      if (next) { e.preventDefault(); e.stopPropagation(); void change(event, next, () => follow(next)); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); e.stopPropagation(); void remove(event); }
      else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { e.preventDefault(); e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); openMenu({ x: r.left + 8, y: r.top + 8 }, eventMenu(event)); }
      else if (e.key.startsWith('Arrow') && !e.altKey) { e.preventDefault(); e.stopPropagation(); focusNear(e.currentTarget, e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1); }
      else if (e.key === 'Escape') { e.stopPropagation(); e.currentTarget.closest<HTMLElement>('[role=grid]')?.querySelector<HTMLElement>('[data-cell][tabindex="0"]')?.focus(); }
      else if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
    }}>
    <span className="chip-bar" />
    {kind === 'bar' ? <span className="chip-text">{before && <span aria-hidden="true">‹ </span>}{timed && !before && <span className="chip-time">{time(event.start)} </span>}<b>{name}</b>{event.location && <span className="chip-where"> {event.location}</span>}{after && <span aria-hidden="true"> ›</span>}</span>
      : <span className="chip-text"><b>{name}</b>{event.location && <span className="chip-where"> {event.location}</span>}{!short && <span className="chip-when"> {time(event.start)} – {time(event.end)}</span>}</span>}
    <span className="sr">, {describe(event)}</span>
    {icons}
    {onGrab && !ghost && kind === 'block' && <>{!before && <i className="edge top" onPointerDown={e => { e.stopPropagation(); if (e.button === 0) onGrab(e, event, 'start'); }} />}{!after && <i className="edge bottom" onPointerDown={e => { e.stopPropagation(); if (e.button === 0) onGrab(e, event, 'end'); }} />}</>}
    {onGrab && !ghost && kind === 'bar' && event.allDay && !after && <i className="edge right" onPointerDown={e => { e.stopPropagation(); if (e.button === 0) onGrab(e, event, 'end'); }} />}
  </button>;
}

/** Arrow keys walk through the events on screen in time order. */
function focusNear(from: HTMLElement, dir: number) {
  const all = [...from.closest('.cal-view')!.querySelectorAll<HTMLElement>('[data-event]:not(.floating)')];
  const order = all.map(el => ({ el, r: el.getBoundingClientRect() })).sort((a, b) => a.r.left - b.r.left || a.r.top - b.r.top).map(o => o.el);
  if (from.closest('.month, .agenda-view')) order.sort((a, b) => all.indexOf(a) - all.indexOf(b));
  order[order.indexOf(from) + dir]?.focus();
}

/** Follow the pointer until it is let go. Escape puts everything back; dragging near an edge scrolls. */
export function track(start: Pointer, scroller: HTMLElement | null, on: { move: (x: number, y: number) => void; done: (moved: boolean) => void; cancel: () => void }) {
  let x = start.clientX, y = start.clientY, moved = false, frame = 0;
  const scroll = () => {
    frame = requestAnimationFrame(scroll);
    if (!moved || !scroller) return;
    const r = scroller.getBoundingClientRect(), top = r.top + (parseFloat(scroller.style.scrollPaddingTop) || 0), edge = 28;
    const by = y < top + edge && y > top - 4 ? -1 : y > r.bottom - edge ? 1 : 0;
    if (by) { const was = scroller.scrollTop; scroller.scrollTop += by * 6; if (scroller.scrollTop !== was) on.move(x, y); }
  };
  const move = (e: PointerEvent) => {
    x = e.clientX; y = e.clientY;
    if (!moved && Math.hypot(x - start.clientX, y - start.clientY) < 4) return;
    if (!moved) { moved = true; document.documentElement.classList.add('dragging'); }
    on.move(x, y);
  };
  const stop = () => {
    cancelAnimationFrame(frame); document.documentElement.classList.remove('dragging');
    removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', cancel); removeEventListener('blur', cancel); removeEventListener('keydown', key, true);
  };
  const up = () => {
    stop();
    // The browser still sends a click after a drag; it mustn't open anything.
    if (moved) { const eat = (e: Event) => { e.stopPropagation(); e.preventDefault(); }; addEventListener('click', eat, { capture: true, once: true }); setTimeout(() => removeEventListener('click', eat, true)); }
    on.done(moved);
  };
  const cancel = () => { stop(); on.cancel(); };
  const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); } };
  addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', cancel); addEventListener('blur', cancel); addEventListener('keydown', key, true);
  frame = requestAnimationFrame(scroll);
}

/** Type a subject straight into the grid. Enter and clicking elsewhere keep it, Escape doesn't. After a key, the focus belongs back in the grid; after a click, it is where the click put it. */
export function QuickAdd({ initial, onDone }: { initial: string; onDone: (subject: string | null, byKey: boolean) => void }) {
  const settled = useRef(false);
  const finish = (v: string | null, byKey: boolean) => { if (!settled.current) { settled.current = true; onDone(v?.trim() || null, byKey); } };
  return <input className="quick-add" autoFocus aria-label="Subject of the new event" placeholder="Subject" defaultValue={initial} onPointerDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
    onBlur={e => finish(e.target.value, false)} onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') finish(e.currentTarget.value, true); else if (e.key === 'Escape') finish(null, true); }} />;
}
