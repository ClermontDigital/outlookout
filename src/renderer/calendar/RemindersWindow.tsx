import { useEffect, useRef, useState } from 'react';
import type { Reminder } from '../../shared/types.ts';
import { Toasts } from '../dialogs/Toasts.tsx';
import { call, on } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, boot, useStore } from '../lib/store.ts';
import { Button } from '../lib/ui.tsx';
import { TitleBar } from '../mail/Frame.tsx';
import * as L from './layout.ts';
import { fmt, lengthText, useNow, whenText } from './store.ts';
import '../styles/mail.css';
import '../styles/reminders.css';

const ICON = { event: 'calendar', task: 'task_list_ltr', message: 'flag' };
const LATER = [5, 10, 15, 30, 60, 120, 240, 1440, 10080], BEFORE = [15, 10, 5, 0];
/** How long until it starts or is due, or since. */
export function dueText(r: Pick<Reminder, 'start' | 'allDay'>, now: number) {
  if (r.allDay) { const d = L.daysBetween(now, r.start); return !d ? 'Today' : d === 1 ? 'Tomorrow' : d === -1 ? 'Yesterday' : d > 0 ? `in ${d} days` : `${-d} days ago`; }
  const m = Math.round((r.start - now) / L.MINUTE), n = Math.abs(m), text = lengthText(L.MINUTE * (n < 60 ? n : n < 1440 ? Math.round(n / 60) * 60 : Math.round(n / 1440) * 1440));
  return !m ? 'Now' : m > 0 ? `in ${text}` : `${text} ago`;
}
/** When to come back to it: some time from now, or so long before it starts. */
export function snoozeTimes(r: Pick<Reminder, 'start' | 'allDay'>, now: number): { id: string; label: string; until: (now: number) => number }[] {
  const before = r.allDay ? [] : BEFORE.filter(m => r.start - m * L.MINUTE - now > L.MINUTE);
  return [...before.map(m => ({ id: `b${m}`, label: m ? `${m} minutes before the start` : 'when it starts', until: () => r.start - m * L.MINUTE })), ...LATER.map(m => ({ id: `${m}`, label: `in ${m === 10080 ? '1 week' : lengthText(m * L.MINUTE)}`, until: (at: number) => at + m * L.MINUTE }))];
}
const remembered = () => { try { return localStorage.getItem('reminders.snooze'); } catch { return null; } };

/** Everything that is due, in a small window that stays until each has been dealt with. */
export default function RemindersWindow() {
  const ready = useStore(s => s.ready), now = useNow();
  const [due, setDue] = useState<Reminder[] | null>(null), [picked, setPicked] = useState(''), [wait, setWait] = useState(remembered() ?? '5');
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const load = () => void attempt(call('reminders.list')).then(r => { if (r) setDue(r); });
    void attempt(boot()); load();
    const off = [on('reminders', e => setDue(e.due)), on('engine', e => { if (e.state === 'ready') load(); })];
    return () => off.forEach(f => f());
  }, []);
  // What was dealt with is gone from the list, and the one that took its place is next.
  const place = useRef(0), at = due?.findIndex(r => r.key === picked) ?? -1, chosen = due?.[at < 0 ? Math.min(place.current, due.length - 1) : at];
  place.current = Math.max(0, chosen ? due!.indexOf(chosen) : 0);
  const title = !due?.length ? 'No reminders' : due.length === 1 ? '1 reminder' : `${due.length} reminders`;
  useEffect(() => { document.title = title; }, [title]);
  useEffect(() => { if (ready && due && document.activeElement === document.body) list.current?.focus(); }, [ready, due === null]);
  useEffect(() => { list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }); }, [chosen?.key]);
  useEffect(() => { const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) void call('host.closeWindow'); }; addEventListener('keydown', key); return () => removeEventListener('keydown', key); }, []);
  if (!ready || !due) return null;

  const times = chosen ? snoozeTimes(chosen, now) : [], time = times.find(t => t.id === wait) ?? times.find(t => t.id === '5');
  const dismiss = (keys: string[]) => void attempt(call('reminders.dismiss', keys));
  const snooze = () => { if (chosen && time) void attempt(call('reminders.snooze', [chosen.key], time.until(Date.now()))); };
  const open = (r: Reminder) => void attempt(call('host.showItem', r.kind, r.id));
  const text = (r: Reminder) => r.kind === 'event' ? whenText(r) : `Due ${fmt({ weekday: 'short', day: 'numeric', month: 'short', ...r.allDay ? {} : { hour: 'numeric', minute: '2-digit' } }).format(r.start)}`;
  return <div className="reminders">
    <TitleBar><h1 className="mw-window-title" role="status">{title}</h1></TitleBar>
    {!due.length ? <div className="rem-none"><Icon name="alert" size={40} /><p>Nothing to be reminded of right now.</p></div>
      : <div ref={list} role="listbox" tabIndex={0} aria-label="Due now" aria-activedescendant={chosen && `r${chosen.key}`} className="rem-list" onKeyDown={e => {
        const to = { ArrowDown: place.current + 1, ArrowUp: place.current - 1, Home: 0, End: due.length - 1 }[e.key];
        if (to !== undefined) { e.preventDefault(); setPicked(due[Math.max(0, Math.min(due.length - 1, to))]!.key); }
        else if (e.key === 'Enter' && chosen) { e.preventDefault(); open(chosen); }
        else if ((e.key === 'Delete' || e.key === 'Backspace') && chosen) { e.preventDefault(); dismiss([chosen.key]); }
      }}>
        {due.map(r => <div key={r.key} id={`r${r.key}`} role="option" aria-selected={r === chosen} className="rem-row" onClick={() => setPicked(r.key)} onDoubleClick={() => open(r)}>
          <Icon name={ICON[r.kind]} size={20} /><span className="rem-what"><b>{r.subject || '(No subject)'}</b><small>{text(r)}</small>{r.location && <small>{r.location}</small>}</span><span className={`rem-due${!r.allDay && r.start < now ? ' late' : ''}`}>{dueText(r, now)}</span></div>)}
      </div>}
    <footer className="rem-foot">
      <div><label htmlFor="snooze">Remind me again</label><select id="snooze" disabled={!chosen} value={time?.id ?? ''} onChange={e => { setWait(e.target.value); try { localStorage.setItem('reminders.snooze', e.target.value); } catch { /* 5 minutes will do */ } }}>{times.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}</select>
        <Button icon="clock" disabled={!chosen} onClick={snooze}>Snooze</Button></div>
      <div><Button disabled={!chosen} icon="open" onClick={() => open(chosen!)}>Open</Button><Button disabled={!due.length} onClick={() => dismiss(due.map(r => r.key))}>Dismiss all</Button><Button primary disabled={!chosen} onClick={() => dismiss([chosen!.key])}>Dismiss</Button></div>
    </footer>
    <Toasts />
  </div>;
}
