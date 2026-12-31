import { useEffect, useId, useRef, useState } from 'react';
import type { Address, MessageQuery } from '../../shared/types.ts';
import { call, on, shortcut } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { get, set, useStore } from '../lib/store.ts';
import { openMenu, type MenuItem } from '../lib/ui.tsx';
import { folderById, folderIcon } from './folders.ts';
import { leaveSearch, list, setQuery } from './list.ts';
import { forgetSearches, recall, remember } from './ui-state.ts';

type Scope = NonNullable<MessageQuery['scope']>;
type Hint = { icon: string; text: string; note?: string; /** Replaces the word being typed. */ insert: string; run?: boolean };
const SCOPES: Record<Scope, string> = { folder: 'Current Folder', account: 'Current Mailbox', all: 'All Mailboxes' };
const FILTERS: Hint[] = [
  { icon: 'person', text: 'From', note: 'from:', insert: 'from:' }, { icon: 'mail', text: 'Subject', note: 'subject:', insert: 'subject:' }, { icon: 'send', text: 'To', note: 'to:', insert: 'to:' },
  { icon: 'attach', text: 'Has attachments', note: 'hasattachment:yes', insert: 'hasattachment:yes', run: true }, { icon: 'mail_unread', text: 'Unread', note: 'is:unread', insert: 'is:unread', run: true }, { icon: 'flag', text: 'Flagged', note: 'is:flagged', insert: 'is:flagged', run: true },
  { icon: 'calendar', text: 'Received', note: 'received:', insert: 'received:' }, { icon: 'folder', text: 'In folder', note: 'in:', insert: 'in:' }];
const DATES: Hint[] = ['today', 'yesterday', 'this week', 'last week', 'this month', 'last month', 'this year', 'last year'].map(d => ({ icon: 'calendar', text: `Received ${d}`, note: `received:${d}`, insert: `received:${d}`, run: true }));
const quoted = (s: string) => /[\s()]/.test(s) ? `"${s}"` : s;

/** Outlook's default: search the whole mailbox from an inbox, and just the folder from anywhere else. */
const usual = (): Scope => { const f = get().query.folder; return f === 'inboxes' ? 'all' : folderById(f)?.role === 'inbox' ? 'account' : 'folder'; };

/** What is being typed: the last word, or all of a date or folder name, which may have spaces in it. */
function endOf(text: string) {
  const long = /(?:^|\s)((?:received|in):[^"]*)$/i.exec(text)?.[1], low = long?.toLowerCase() ?? '';
  return long !== undefined && (low.startsWith('in:') ? inFolder(low.slice(3)).length : DATES.some(d => d.insert.startsWith(low))) ? long : /(?:[^\s"]|"[^"]*"?)*$/.exec(text)![0];
}
const inFolder = (name: string): Hint[] => {
  const all = get().folders.filter(f => f.name.toLowerCase().startsWith(name) && f.name.toLowerCase() !== name), names = new Set<string>();
  return all.filter(f => !names.has(f.name) && names.add(f.name)).slice(0, 8).map(f => ({ icon: folderIcon(f), text: f.name, note: folderById(f.parentId)?.name, insert: `in:${quoted(f.name)}`, run: true }));
};

export function SearchBox() {
  const query = useStore(s => s.query); useStore(s => s.folders);
  const [text, setText] = useState(query.search ?? ''), [open, setOpen] = useState(false), [at, setAt] = useState(-1), [people, setPeople] = useState<Address[]>([]);
  const [, redraw] = useState(0), [picked, setPicked] = useState<Scope | null>(null), scope = picked ?? usual();
  const input = useRef<HTMLInputElement>(null), box = useRef<HTMLDivElement>(null), timer = useRef(0), id = useId();

  const [old, setOld] = useState<string[]>([]);
  useEffect(() => { forgetSearches(); void call('searches.list').then(setOld, () => {}); }, []);
  useEffect(() => on('command', e => { if (e.command === 'search') { input.current?.focus(); input.current?.select(); } }), []);
  // Changing folder clears the search; "Find related" fills it in.
  useEffect(() => { setText(t => query.search === undefined ? (document.activeElement === input.current && get().query.folder === query.folder && t.trim().length === 1 ? t : '') : t.trim() === query.search ? t : query.search); if (query.search === undefined) { setPicked(null); clearTimeout(timer.current); /* Left before the last letters were searched for. */ } }, [query]);

  // Asking for Junk and Deleted Items once lasts until the search is over; the menu makes it last.
  const wide = query.search ? !!query.everywhere : recall('search-everywhere', false);
  const run = (value: string, now = scope, all = get().query.search ? !!get().query.everywhere : wide) => {
    clearTimeout(timer.current);
    const search = value.trim() || undefined, q = get().query;
    if (search === q.search && (!search || (now === q.scope && all === !!q.everywhere))) return;
    if (search) setQuery({ search, scope: now, everywhere: all || undefined }); else leaveSearch();
  };
  const type = (value: string) => {
    setText(value); setOpen(true); setAt(-1); clearTimeout(timer.current);
    // Search as you type once there's enough to go on; a filter still waiting for its value isn't, nor is half a date.
    const start = endOf(value).toLowerCase(), half = (start.includes(':') && DATES.some(d => d.insert.startsWith(start) && d.insert !== start)) || /^(?:received|sent|date|before|after|since):[<>=]*(?:[a-z]{1,2}|\d{1,3}|[\d./-]*[./-])$/.test(start);
    if (!value.trim() || (value.trim().length > 1 && !half && !/:"?$/.test(value.trim()))) timer.current = window.setTimeout(() => run(value), 280);
  };
  const word = endOf(text), low = word.toLowerCase(), [, field, part = ''] = /^(from:|to:)?"?([^:]*?)"?$/i.exec(word) ?? [];
  useEffect(() => {
    let live = true;
    if (!open || part.length < 1) { setPeople([]); return; }
    const t = setTimeout(() => call('contacts.suggest', part).then(p => { if (live) setPeople(p.slice(0, 5)); }, () => {}), 120);
    return () => { live = false; clearTimeout(t); };
  }, [open, part]);

  const hints: Hint[] = !text.trim() ? [...old.slice(0, 4).map(s => ({ icon: 'clock', text: s, insert: s, run: true })), ...FILTERS]
    : [...DATES.filter(d => d.insert !== low && (d.insert.startsWith(low) || (low.length > 2 && d.text.slice(9).startsWith(low)))).slice(0, low.includes(':') ? 8 : 2),
      ...(low.startsWith('in:') ? inFolder(low.slice(3).replace(/"/g, '')) : []), ...people.map(p => ({ icon: 'person', text: p.name || p.address, note: p.name ? p.address : undefined, insert: `${field ?? 'from:'}${p.address}`, run: true })), ...FILTERS.filter(f => !field && word && (f.insert.startsWith(low) || f.text.toLowerCase().startsWith(low)) && f.insert !== low)];
  const save = (s: string) => { if (s.trim().length > 1) void call('searches.add', s).then(setOld, () => {}); };
  const choose = (h: Hint) => {
    const value = text.slice(0, text.length - word.length) + h.insert + (h.run ? ' ' : '');
    setText(value); setAt(-1); input.current?.focus();
    if (h.run) { save(value); run(value); setOpen(false); } else setOpen(true);
  };
  const clear = () => { setText(''); setOpen(false); run(''); };
  const key = (e: React.KeyboardEvent) => {
    if (!/^F\d+$/.test(e.key)) e.stopPropagation();
    if (e.key === 'ArrowDown' && open && hints.length) { e.preventDefault(); setAt(i => (i + 1) % hints.length); }
    else if (e.key === 'ArrowUp' && open && hints.length) { e.preventDefault(); setAt(i => (i <= 0 ? hints.length : i) - 1); }
    else if (e.key === 'Enter') { if (at >= 0 && hints[at]) choose(hints[at]); else { save(text); run(text); setOpen(false); document.querySelector<HTMLElement>('.mw-list-scroll')?.focus(); void list.first(); } }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); }
    else if (e.key === 'Escape') { if (open && text && hints.length) setOpen(false); else { clear(); document.querySelector<HTMLElement>('.mw-list-scroll')?.focus(); } }
  };
  const label = scope === 'folder' ? `Search ${query.folder === 'inboxes' ? 'All Inboxes' : folderById(query.folder)?.name ?? ''}`.trim() : scope === 'account' ? 'Search this mailbox' : 'Search all mailboxes';
  return <div className={`mw-search${open ? ' mw-open' : ''}`} ref={box} data-pane="search" onBlur={e => { if (!box.current?.contains(e.relatedTarget)) setOpen(false); }}>
    <button type="button" className="mw-search-scope" aria-haspopup="menu" aria-label={`Search in: ${SCOPES[scope]}`} onClick={e => openMenu(e.currentTarget.parentElement!, (Object.keys(SCOPES) as Scope[]).map(s => ({ label: SCOPES[s], checked: s === scope, run: () => { setPicked(s); if (text.trim()) run(text, s); input.current?.focus(); } }) as MenuItem).concat('separator',
      { label: 'Include Junk Email and Deleted Items', checked: wide, disabled: scope === 'folder', run: () => { remember('search-everywhere', !wide); if (text.trim()) run(text, scope, !wide); redraw(n => n + 1); input.current?.focus(); } }))}><span>{SCOPES[scope]}</span><Icon name="chevron_down" size={12} /></button>
    <Icon name="search" size={16} />
    <input ref={input} type="text" role="combobox" aria-expanded={open && hints.length > 0} aria-controls={id} aria-autocomplete="list" aria-activedescendant={at >= 0 ? `${id}-${at}` : undefined} aria-label={label} placeholder={label} title={`Search (${shortcut('Ctrl+E')})`} spellCheck={false} value={text}
      onFocus={() => { if (get().module !== 'mail') set({ module: 'mail' }); setOpen(true); }} onChange={e => type(e.target.value)} onKeyDown={key} />
    {(text || query.search) && <button type="button" className="icon-btn" aria-label="Clear search" title="Clear search" onClick={() => { clear(); input.current?.focus(); }}><Icon name="dismiss" size={14} /></button>}
    {open && hints.length > 0 && <div className="mw-search-hints" role="listbox" id={id} aria-label="Search suggestions" onMouseDown={e => e.preventDefault()}>
      {hints.map((h, i) => <div key={h.icon + h.text + i} id={`${id}-${i}`} role="option" aria-selected={i === at} onPointerEnter={() => setAt(i)} onClick={() => choose(h)}><Icon name={h.icon} size={16} /><span>{h.text}</span>{h.note && <small>{h.note}</small>}</div>)}</div>}
  </div>;
}
