import { useEffect, useRef } from 'react';
import { on, shortcut } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { search } from './search.ts';

const into = () => document.querySelector<HTMLElement>('.search-view [data-event], .cal-view [data-cell][tabindex="0"]')?.focus();
/** Takes the place of the mail search in the title bar while the calendar is open. */
export function CalendarSearch() {
  const text = search.use(s => s.text), input = useRef<HTMLInputElement>(null);
  const clear = () => search.set({ text: '' });
  useEffect(() => on('command', e => { if (e.command === 'search') { input.current?.focus(); input.current?.select(); } }), []);
  useEffect(() => clear, []);
  return <div className="mw-search mw-plain" data-pane="calendar-search" role="search">
    <Icon name="search" size={16} />
    <input ref={input} type="text" aria-label="Search the calendar" placeholder="Search the calendar" title={`Search by title, place, people or notes (${shortcut('Ctrl+E')})`} spellCheck={false} value={text} onChange={e => search.set({ text: e.target.value })}
      onKeyDown={e => {
        if (!/^F\d+$/.test(e.key)) e.stopPropagation();
        if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); into(); }
        else if (e.key === 'Escape') { e.preventDefault(); clear(); requestAnimationFrame(into); }
      }} />
    {text && <button type="button" className="icon-btn" aria-label="Clear search" title="Clear search" onClick={() => { clear(); input.current?.focus(); }}><Icon name="dismiss" size={14} /></button>}
  </div>;
}
