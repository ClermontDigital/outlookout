import { Fragment, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import type { Address, Attendee } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { useStore } from '../lib/store.ts';
import { openMenu } from '../lib/ui.tsx';
import { inQuotes, misleads, parseList, readable, same } from '../compose/addresses.ts';
import { checkName, choices, doubt, GAL, lookingUp, openQuestions, track, unseen, useSuggestions, Who, type Found, type Guess } from '../people/lookup.tsx';
import * as L from './layout.ts';
import { fmt, lengthText, longDay, time } from './store.ts';

/** A small floating panel in the browser's top layer, so it also works inside dialogs. Escape or a click elsewhere closes it. */
export function Popup({ anchor, onClose, side = 'bottom', className = '', label, focus = true, children }: { anchor: Element; onClose: () => void; side?: 'bottom' | 'right'; className?: string; label: string; focus?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const el = ref.current!, a = anchor.getBoundingClientRect(), before = document.activeElement as HTMLElement | null;
    if (!el.matches(':popover-open')) el.showPopover();
    const r = el.getBoundingClientRect(), pad = 8;
    let x: number, y: number;
    if (side === 'right') {
      x = a.right + pad; y = a.top;
      if (x + r.width > innerWidth - pad) x = a.left - r.width - pad;
      if (x < pad) { x = a.left; y = a.bottom + 4; if (y + r.height > innerHeight - pad && a.top - r.height - 4 >= pad) y = a.top - r.height - 4; }
    } else { x = a.left; y = a.bottom + 4; if (y + r.height > innerHeight - pad) y = a.top - r.height - 4; }
    el.style.left = `${Math.max(pad, Math.min(x, innerWidth - r.width - pad))}px`;
    el.style.top = `${Math.max(pad, Math.min(y, innerHeight - r.height - pad))}px`;
    if (focus) (el.querySelector<HTMLElement>('[data-autofocus]') ?? el).focus();
    const resize = () => close.current();
    addEventListener('resize', resize);
    return () => { removeEventListener('resize', resize); if (el.contains(document.activeElement)) before?.focus(); };
  }, [anchor]);
  return <div ref={ref} popover="auto" role="dialog" aria-label={label} tabIndex={-1} className={'popup ' + className}
    onToggle={e => { if (e.newState === 'closed') close.current(); }} onKeyDown={e => { if (e.key !== 'Escape') e.stopPropagation(); }}>{children}</div>;
}

/** One or two months to pick a day from. Arrow keys move by day and week, Page Up and Page Down by month. */
export function MonthNavigator({ value, onPick, months = 1, marked, isBold, onWeek }: { value: number; onPick: (day: number) => void; months?: 1 | 2; marked?: number[]; isBold?: (day: number) => boolean; onWeek?: (firstDay: number) => void }) {
  const weekStart = useStore(s => s.settings.weekStart);
  const [first, setFirst] = useState(() => L.startOfMonth(value));
  const [focus, setFocus] = useState(() => L.startOfDay(value));
  const box = useRef<HTMLDivElement>(null), refocus = useRef(false);
  const inView = (d: number, from: number) => d >= from && d < L.addMonths(from, months);
  useEffect(() => { setFocus(L.startOfDay(value)); setFirst(f => inView(value, f) ? f : L.startOfMonth(value)); }, [value]);
  useEffect(() => { if (refocus.current) { refocus.current = false; box.current!.querySelector<HTMLElement>('.mini-day[tabindex="0"]')?.focus(); } });
  const page = (n: number) => { setFirst(f => L.addMonths(f, n)); setFocus(f => L.startOfDay(L.addMonths(f, n))); };
  const move = (day: number) => { refocus.current = true; setFocus(day); setFirst(f => inView(day, f) ? f : L.startOfMonth(L.addMonths(day, day < f ? 0 : 1 - months))); };
  const today = L.startOfDay(Date.now());
  return <div ref={box} className="mini-months" onKeyDown={e => {
    if (!(e.target as Element).matches('.mini-day')) return;
    const by: Record<string, number> = { ArrowLeft: L.addDays(focus, -1), ArrowRight: L.addDays(focus, 1), ArrowUp: L.addDays(focus, -7), ArrowDown: L.addDays(focus, 7), PageUp: L.addMonths(focus, -1), PageDown: L.addMonths(focus, 1), Home: L.startOfWeek(focus, weekStart), End: L.addDays(L.startOfWeek(focus, weekStart), 6) };
    if (e.key in by) { e.preventDefault(); e.stopPropagation(); move(by[e.key]!); }
  }}>
    {Array.from({ length: months }, (_, m) => L.addMonths(first, m)).map((month, m) => {
      const days = L.monthDays(month, weekStart, 6), title = fmt({ month: 'long', year: 'numeric' }).format(month);
      return <div className="mini" key={m}>
        <div className="mini-head">
          {m === 0 ? <button className="icon-btn" aria-label="Previous month" onClick={() => page(-1)}><Icon name="chevron_left" size={16} /></button> : <span />}
          <span className="mini-title" aria-live="polite">{title}</span>
          {m === 0 ? <button className="icon-btn" aria-label="Next month" onClick={() => page(1)}><Icon name="chevron_right" size={16} /></button> : <span />}
        </div>
        <div role="grid" aria-label={title} className={'mini-grid' + (onWeek ? ' weeks' : '')}>
          <div role="row" className="mini-row">
            {onWeek && <span role="columnheader"><span className="sr">Week</span></span>}
            {days.slice(0, 7).map(d => <span key={d} role="columnheader" className="mini-dow" aria-label={fmt({ weekday: 'long' }).format(d)}>{fmt({ weekday: 'narrow' }).format(d)}</span>)}
          </div>
          {[0, 1, 2, 3, 4, 5].map(w => {
            const week = days.slice(w * 7, w * 7 + 7);
            // Days outside the month show only at the two ends, as in Outlook, so no day appears twice.
            const out = (d: number) => new Date(d).getMonth() !== new Date(month).getMonth();
            const hidden = (d: number) => out(d) && (d < month ? m > 0 : m < months - 1);
            const empty = week.every(hidden);
            const number = L.weekNumber(week[0]!, weekStart);
            return <div role="row" className="mini-row" key={w} aria-hidden={empty || undefined}>
              {onWeek && (empty ? <span /> : <span role="rowheader"><button className="mini-week" tabIndex={-1} title={`Show week ${number}`} aria-label={`Show week ${number}`} onClick={() => onWeek(week[0]!)}>{number}</button></span>)}
              {week.map(d => hidden(d) ? <span key={d} role={empty ? undefined : 'gridcell'} /> : <span key={d} role="gridcell" aria-selected={L.sameDay(d, value)}>
                <button className={'mini-day' + (out(d) ? ' out' : '') + (marked?.includes(d) ? ' in' : '') + (L.sameDay(d, value) ? ' on' : '') + (d === today ? ' today' : '') + (isBold?.(d) ? ' busy' : '')}
                  tabIndex={d === focus && !out(d) ? 0 : -1} aria-label={longDay(d) + (d === today ? ', today' : '') + (isBold?.(d) ? ', has events' : '')} aria-current={d === today ? 'date' : undefined} onClick={() => onPick(d)}>{new Date(d).getDate()}</button>
              </span>)}
            </div>;
          })}
        </div>
      </div>;
    })}
  </div>;
}

const shortDate = (t: number) => fmt({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(t);

/** A date you can type or pick. `value` null shows an empty box. */
export function DateField({ value, onChange, onClear, label, id, invalid, placeholder = 'None' }: { value: number | null; onChange: (day: number) => void; /** Where no date is a choice. */ onClear?: () => void; label: string; id?: string; invalid?: boolean; placeholder?: string }) {
  const [text, setText] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null), reopen = useRef(0);
  const commit = () => { if (text !== null) { const d = L.parseDate(text, Date.now()); if (d !== null) onChange(d); else if (!text.trim()) onClear?.(); setText(null); } };
  return <span className="date-field" ref={box}>
    <input id={id} aria-label={label} aria-invalid={invalid || undefined} placeholder={placeholder} value={text ?? (value === null ? '' : shortDate(value))} onChange={e => setText(e.target.value)} onFocus={e => e.target.select()} onBlur={commit}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        else if (e.key === 'ArrowDown' && e.altKey) { e.preventDefault(); commit(); setOpen(true); }
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setText(null); onChange(L.addDays(L.startOfDay(value ?? Date.now()), e.key === 'ArrowDown' ? 1 : -1)); }
      }} />
    <button type="button" className="icon-btn" aria-label={`Choose ${label.toLowerCase()}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => { if (performance.now() - reopen.current > 200) setOpen(true); }}><Icon name="calendar_month" size={16} /></button>
    {open && <Popup anchor={box.current!} label={label} className="date-popup" onClose={() => { setOpen(false); reopen.current = performance.now(); }}>
      <MonthNavigator value={value ?? Date.now()} onPick={d => { onChange(d); setOpen(false); }} />
      <button className="btn" onClick={() => { onChange(L.startOfDay(Date.now())); setOpen(false); }}>Today</button>
      {onClear && <button className="btn" onClick={() => { onClear(); setOpen(false); }}>{placeholder}</button>}
    </Popup>}
  </span>;
}

/** A time you can type or pick from half hours. With `from`, the list starts there and says how long each choice is. */
export function TimeField({ day, value, from, onChange, label, invalid }: { day: number; value: number; from?: number; onChange: (t: number) => void; label: string; invalid?: boolean }) {
  const [text, setText] = useState<string | null>(null), [at, setAt] = useState(-1);
  const id = useId(), list = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null);
  const open = at >= 0;
  const options = useMemo(() => from === undefined ? Array.from({ length: 48 }, (_, i) => L.at(day, i * 30)) : Array.from({ length: 48 }, (_, i) => from + i * 30 * L.MINUTE).filter(t => L.sameDay(t, day)), [day, from]);
  const show = () => { const near = options.findIndex(t => t >= value); setAt(near < 0 ? options.length - 1 : near); };
  const commit = () => { if (text !== null) { const m = L.parseTime(text); if (m !== null) onChange(L.at(day, m)); setText(null); } setAt(-1); };
  const pick = (t: number) => { onChange(t); setText(null); setAt(-1); };
  useLayoutEffect(() => {
    const el = list.current;
    if (!open || !el) return;
    if (!el.matches(':popover-open')) {
      el.showPopover();
      const a = input.current!.getBoundingClientRect(), below = innerHeight - a.bottom - 12, h = Math.min(260, el.scrollHeight + 2, Math.max(below, a.top - 12));
      Object.assign(el.style, { left: `${a.left}px`, minWidth: `${a.width}px`, maxHeight: `${h}px`, top: `${below >= h ? a.bottom + 2 : a.top - h - 2}px` });
    }
    el.children[at]?.scrollIntoView({ block: 'nearest' });
  }, [at]);
  return <span className="time-field">
    <input ref={input} role="combobox" aria-label={label} aria-invalid={invalid || undefined} aria-expanded={open} aria-controls={id} aria-autocomplete="none" aria-activedescendant={open ? `${id}-${at}` : undefined}
      value={text ?? time(value)} onChange={e => { setText(e.target.value); setAt(-1); }} onFocus={e => e.target.select()} onClick={show} onBlur={commit}
      onKeyDown={e => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!open) show(); else setAt(Math.max(0, Math.min(options.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))); }
        else if (e.key === 'Enter') { e.preventDefault(); if (open && text === null) pick(options[at]!); else commit(); }
        else if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setAt(-1); }
      }} />
    {open && <div ref={list} id={id} role="listbox" aria-label={label} popover="manual" className="popup options" onPointerDown={e => e.preventDefault()}>
      {options.map((t, i) => <div key={t} id={`${id}-${i}`} role="option" aria-selected={i === at} className="option" onClick={() => pick(t)}>{time(t)}{from !== undefined && <span className="option-note">{lengthText(t - from)}</span>}</div>)}
    </div>}
  </span>;
}

export const isEmail = (s: string) => /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(s);
const RESPONSES: Record<Attendee['response'], string> = { none: 'No reply yet', accepted: 'Accepted', tentative: 'Tentative', declined: 'Declined', organizer: 'Organizer' };
export const responseText = (r: Attendee['response']) => RESPONSES[r];

export interface PeopleHandle { /** Takes in what is still in the box and waits until every name has been looked up. Resolves to what has to be put right first, or '' when nothing has. */ settle: (then: string) => Promise<string> }
/** People to invite, as removable tokens with suggestions from contacts, past mail and the organisation's directory. */
export function AttendeeField({ value, onChange, id, describedBy, ref }: { value: Attendee[]; onChange: (a: Attendee[]) => void; id: string; describedBy?: string; ref?: Ref<PeopleHandle> }) {
  const [text, setText] = useState(''), [, redraw] = useState(0);
  /** By typed name: who it may be, or that it's still being looked up. became: who was put in its place, and on what grounds. */
  const names = useRef(new Map<string, Found[] | 'looking'>()), became = useRef(new Map<string, { address: string; guess?: Guess }>());
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null), box = useRef<HTMLDivElement>(null), latest = useRef(value); latest.current = value;
  const listId = useId();
  const near = useSuggestions(text, value, () => 6, async q => (await call('contacts.suggest', q)).filter(p => !latest.current.some(a => same(a, p))).slice(0, 6), 80), { found, at } = near;
  const change = (next: Attendee[]) => { latest.current = next; onChange(next); };
  const add = (people: Address[]) => {
    const next = [...latest.current], isNew = (p: Address) => p.address && !next.some(a => same(a, p));
    for (const p of people) if (isNew(p)) next.push({ name: readable(p.name), address: p.address, response: 'none' });
    change(next); setText('');
  };
  const know = (typed: string, who?: Found[] | 'looking') => { if (who?.length) names.current.set(typed, who); else names.current.delete(typed); redraw(n => n + 1); };
  /** Puts who was meant in place of a typed name, if that is still there. */
  const put = (typed: string, who: Found, guess?: Guess) => {
    const all = latest.current, i = all.findIndex(a => a.address === typed); if (i < 0) return;
    became.current.set(typed, { address: who.address, guess }); change(all.flatMap((a, n) => n !== i ? [a] : all.some((b, k) => k !== i && same(b, who)) ? [] : [{ name: readable(who.name), address: who.address, response: 'none' as const }]));
  };
  const check = (typed: string) => {
    know(typed, 'looking');
    void track(checkName(typed).then(({ who, sure }) => { if (sure) put(typed, who[0]!, sure === 'part' ? { typed, at: Date.now() } : undefined); know(typed, sure ? undefined : who); }, () => know(typed)));
  };
  // What is chosen counts, also when a look-up has put somebody else there while the menu was open.
  const choose = (typed: string, who: Found) => { const now = became.current.get(typed)?.address; put(latest.current.some(a => a.address === typed) ? typed : now ?? typed, who); know(typed); input.current?.focus(); };
  const addTyped = (typed = text) => { const people = parseList(typed); add(people); for (const p of people) if (!p.address.includes('@')) check(p.address); };
  useImperativeHandle(ref, () => ({ settle: async then => {
    const since = Date.now(); if (input.current?.value.trim()) addTyped(input.current.value);
    for (const a of latest.current) if (!a.address.includes('@') && !names.current.has(a.address)) check(a.address);
    for (let more; (more = lookingUp());) await more;
    if (input.current?.value.trim()) { input.current.focus(); return `You were changing the people while names were being checked. Finish that, ${then}`; }
    const open = latest.current.filter(a => !isEmail(a.address)).map(a => ({ typed: a.address, who: names.current.get(a.address)?.length ?? 0 })), guesses = [...became.current.values()].filter(b => unseen(b.guess, since));
    const guessed = latest.current.flatMap(a => { const b = guesses.find(b => b.address === a.address); return b ? [{ ...a, guess: b.guess }] : []; }); for (const b of guesses) b.guess = undefined;
    return openQuestions({ unknown: open.filter(o => !o.who).map(o => o.typed), several: open.filter(o => o.who > 1).map(o => o.typed), unclear: open.filter(o => o.who === 1).map(o => o.typed), guessed }, then, 'email address');
  } }));
  const open = found.length > 0;
  useLayoutEffect(() => {
    if (!open) return;
    const el = list.current!, a = box.current!.getBoundingClientRect();
    if (!el.matches(':popover-open')) el.showPopover();
    Object.assign(el.style, { left: `${a.left}px`, width: `${Math.min(a.width, 460)}px`, maxHeight: `${Math.max(120, Math.min(360, Math.max(innerHeight - a.bottom, a.top) - 12))}px` });
    el.style.top = `${a.bottom + el.offsetHeight + 8 > innerHeight ? a.top - el.offsetHeight - 2 : a.bottom + 2}px`;
  }, [open, found.length, near.own, value]);
  const go = (n: number) => { near.go(n); list.current?.querySelectorAll('[role=option]')[n]?.scrollIntoView({ block: 'nearest' }); };
  return <div className="tokens" ref={box} onClick={e => { if (e.target === e.currentTarget) input.current?.focus(); }}>
    {value.map((a, i) => {
      const ok = isEmail(a.address), who = ok ? undefined : names.current.get(a.address), many = Array.isArray(who) ? who : null, label = readable(a.name) || a.address;
      return <span key={a.address} className={'token' + (ok || who === 'looking' ? '' : many ? ' many' : ' bad')} title={many ? doubt(a.address, many.length) : a.name ? `${readable(a.name)} <${a.address}>` : a.address}>
        {many ? <button type="button" className="token-text" aria-haspopup="menu" aria-label={`${a.address}, ${many.length > 1 ? `${many.length} people match` : 'it isn’t certain who this is'}. Choose who you mean.`} onClick={e => openMenu(e.currentTarget, choices(many, p => choose(a.address, p)))}>{label}</button>
          : <span className="token-text">{label}{misleads(a) && ` <${readable(a.address)}>`}</span>}
        <button type="button" className="token-x" aria-label={`Remove ${label}`} onClick={() => { change(value.filter((_, n) => n !== i)); input.current?.focus(); }}><Icon name="dismiss" size={12} /></button>
      </span>;
    })}
    <input ref={input} id={id} role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list" aria-activedescendant={open && at >= 0 ? `${listId}-${at}` : undefined} aria-describedby={describedBy} autoComplete="off" spellCheck={false}
      placeholder={value.length ? '' : 'Name or email address'} value={text} onChange={e => { const v = e.target.value; if (/[;,]\s*$/.test(v) && !inQuotes(v)) addTyped(v); else setText(v); }}
      onBlur={() => { if (text.trim()) addTyped(); }}
      onKeyDown={e => {
        if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); go(e.key === 'ArrowDown' ? (at + 1) % found.length : (at < 1 ? found.length : at) - 1); }
        else if (((e.key === 'Enter' && !e.ctrlKey && !e.metaKey) || (e.key === 'Tab' && !e.shiftKey)) && text.trim()) { e.preventDefault(); if (at >= 0 && near.sure && (near.chosen.current || !isEmail(text.trim()))) add([found[at]!]); else addTyped(); }
        else if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); near.close(); }
        else if (e.key === 'Backspace' && !text && value.length) change(value.slice(0, -1));
      }} />
    {open && <div ref={list} id={listId} role="listbox" aria-label="Suggestions" popover="manual" className="popup options" onPointerDown={e => e.preventDefault()}>
      {found.map((p, i) => <Fragment key={p.address}>{i === near.own && <div role="presentation" className="option-from">{GAL}</div>}
        <div id={`${listId}-${i}`} role="option" aria-selected={i === at} className={`option${p.about === undefined ? '' : ' far'}`} onClick={() => add([p])}><span className={p.name ? undefined : 'address'}><bdi>{readable(p.name) || p.address}</bdi></span>{p.about !== undefined ? <small><Who a={p} /></small> : p.name && <span className="option-note">{p.address}</span>}</div></Fragment>)}
    </div>}
  </div>;
}
