import { useState } from 'react';
import type { Repeat } from '../../shared/types.ts';
import { useStore } from '../lib/store.ts';
import * as L from './layout.ts';
import { DateField } from './pickers.tsx';
import { chosen, dayFrom, dayName, dayText, firstOf, monthChoices, newRepeat, usualEnd, whichText, type Every } from './repeat.ts';
import { fmt } from './store.ts';

const EVERY: [Every, string, string][] = [['day', 'Daily', 'day'], ['week', 'Weekly', 'week'], ['month', 'Monthly', 'month'], ['year', 'Yearly', 'year']];

/** A number to type. Half-typed or out of range, it waits. */
function Count({ value, label, onChange }: { value: number; label: string; onChange: (n: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  return <input type="number" className="ed-number" aria-label={label} min={1} max={999} value={text ?? value} onFocus={e => e.target.select()} onBlur={() => setText(null)}
    onChange={e => { setText(e.target.value); const n = Number(e.target.value); if (Number.isInteger(n) && n >= 1 && n <= 999) onChange(n); }} />;
}

/** How often, on which days, and until when. Shown as part of the appointment window's grid. */
export function RepeatFields({ id, value: r, start, wrong, onChange }: { id: string; value: Repeat | null; start: number; wrong: boolean; onChange: (r: Repeat | null) => void }) {
  const weekStart = useStore(s => s.settings.weekStart), put = (patch: Partial<Repeat>) => onChange({ ...r!, ...patch });
  const which = r && (r.every === 'month' || r.every === 'year') ? monthChoices(r, start) : [], first = r ? firstOf(r, start) : start;
  return <>
    <label htmlFor={id}>Repeat</label>
    <div className="ed-repeat">
      <div className="ed-when"><select id={id} value={r?.every ?? ''} onChange={e => onChange(e.target.value ? newRepeat(e.target.value as Every, start, r) : null)}>
        <option value="">Never</option>{EVERY.map(([k, label]) => <option key={k} value={k}>{label}</option>)}{r?.every === 'other' && <option value="other">As it does now</option>}</select>
        {r && r.every !== 'other' && <><span>every</span><Count label={`Repeat every how many ${r.every}s`} value={r.interval} onChange={interval => put({ interval })} /><span>{r.every}{r.interval === 1 ? '' : 's'}</span></>}
        {r?.every === 'week' && <span className="ed-days" role="group" aria-label="On these days">{Array.from({ length: 7 }, (_, i) => (i + weekStart) % 7).map(d => { const on = r.days.includes(d);
          return <button key={d} type="button" aria-pressed={on} aria-label={dayName(d)} title={dayName(d)} onClick={() => { const days = on ? r.days.filter(x => x !== d) : [...r.days, d].sort(); if (days.length) put({ days }); }}>{dayName(d, 'short')}</button>; })}</span>}
        {which.length > 0 && <select aria-label="On which day" value={chosen(r!, which)} onChange={e => put(which[Number(e.target.value)]!)}>{which.map((w, i) => <option key={i} value={i}>on {whichText(w)}{r!.every === 'year' && ` of ${fmt({ month: 'long' }).format(new Date(2024, r!.month - 1))}`}</option>)}</select>}
      </div>
      {r && r.every !== 'other' && <div className="ed-when"><select aria-label="Ends" value={r.until ? 'until' : r.count ? 'count' : ''} onChange={e => put({ until: e.target.value === 'until' ? usualEnd(r, start) : null, count: e.target.value === 'count' ? 10 : null })}>
        <option value="">No end date</option><option value="until">Ends on</option><option value="count">Ends after</option></select>
        {r.until && <DateField label="Last date" invalid={wrong} value={dayFrom(r.until)} onChange={d => put({ until: dayText(d) })} />}
        {r.count !== null && <><Count label="Number of times" value={r.count} onChange={count => put({ count })} /><span>{r.count === 1 ? 'time' : 'times'}</span></>}</div>}
      {wrong ? <span className="field-error" role="alert">The last date is before the first one. Choose a later one.</span>
        : !L.sameDay(first, start) && <span className="field-hint">The first one is on {fmt({ weekday: 'long', day: 'numeric', month: 'long' }).format(first)}.</span>}
    </div>
  </>;
}
