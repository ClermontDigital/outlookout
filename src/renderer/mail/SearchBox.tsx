import { useEffect, useId, useRef, useState } from 'react';
import type { Address, MessageQuery } from '../../shared/types.ts';
import { call, on, shortcut } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { get, set, useStore } from '../lib/store.ts';
import { openMenu } from '../lib/ui.tsx';
import { folderById } from './folders.ts';
import { list, setQuery } from './list.ts';
import { recall, remember } from './ui-state.ts';

type Scope = NonNullable<MessageQuery['scope']>;
type Hint = { icon: string; text: string; note?: string; /** Replaces the word being typed. */ insert: string; run?: boolean };
const SCOPES: Record<Scope, string> = { folder: 'Current Folder', account: 'Current Mailbox', all: 'All Mailboxes' };
const FILTERS: Hint[] = [
  { icon: 'person', text: 'From', note: 'from:', insert: 'from:' }, { icon: 'mail', text: 'Subject', note: 'subject:', insert: 'subject:' }, { icon: 'send', text: 'To', note: 'to:', insert: 'to:' },
  { icon: 'attach', text: 'Has attachments', note: 'hasattachment:yes', insert: 'hasattachment:yes', run: true }, { icon: 'mail_unread', text: 'Unread', note: 'is:unread', insert: 'is:unread', run: true }, { icon: 'flag', text: 'Flagged', note: 'is:flagged', insert: 'is:flagged', run: true },
  { icon: 'calendar', text: 'Received today', note: 'received:today', insert: 'received:today', run: true }];

/** Outlook's default: search the whole mailbox from an inbox, and just the folder from anywhere else. */
const usual = (): Scope => { const f = get().query.folder; return f === 'inboxes' ? 'all' : folderById(f)?.role === 'inbox' ? 'account' : 'folder'; };

export function SearchBox() {
  const query = useStore(s => s.query); useStore(s => s.folders);
  const [text, setText] = useState(query.search ?? ''), [open, setOpen] = useState(false), [at, setAt] = useState(-1), [people, setPeople] = useState<Address[]>([]);
  const [picked, setPicked] = useState<Scope | null>(null), scope = picked ?? usual();
  const input = useRef<HTMLInputElement>(null), box = useRef<HTMLDivElement>(null), timer = useRef(0), id = useId();

  useEffect(() => on('command', e => { if (e.command === 'search') { input.current?.focus(); input.current?.select(); } }), []);
  // Changing folder clears the search; "Find related" fills it in.
  useEffect(() => { setText(t => query.search === undefined ? (document.activeElement === input.current && get().query.folder === query.folder && t.trim().length === 1 ? t : '') : t.trim() === query.search ? t : query.search); if (query.search === undefined) setPicked(null); }, [query]);

  const run = (value: string, now = scope) => {
    clearTimeout(timer.current);
    const search = value.trim() || undefined;
    if (search === get().query.search && (!search || now === get().query.scope)) return;
    setQuery({ search, scope: search ? now : undefined });
  };
  const type = (value: string) => {
    setText(value); setOpen(true); setAt(-1); clearTimeout(timer.current);
    // Search as you type once there's enough to go on; a filter still waiting for its value isn't.
    if (!value.trim() || (value.trim().length > 1 && !/:"?$/.test(value.trim()))) timer.current = window.setTimeout(() => run(value), 280);
  };
  const word = /(?:[^\s"]|"[^"]*"?)*$/.exec(text)![0], [, field, part = ''] = /^(from:|to:)?"?(.*?)"?$/.exec(word) ?? [];
  useEffect(() => {
    let live = true;
    if (!open || part.length < 1) { setPeople([]); return; }
    const t = setTimeout(() => call('contacts.suggest', part).then(p => { if (live) setPeople(p.slice(0, 5)); }, () => {}), 120);
    return () => { live = false; clearTimeout(t); };
  }, [open, part]);

  const old = recall<string[]>('searches', []);
  const hints: Hint[] = !text.trim() ? [...old.slice(0, 4).map(s => ({ icon: 'clock', text: s, insert: s, run: true })), ...FILTERS]
    : [...people.map(p => ({ icon: 'person', text: p.name || p.address, note: p.name ? p.address : undefined, insert: `${field ?? 'from:'}${p.address}`, run: true })), ...FILTERS.filter(f => !field && word && (f.insert.startsWith(word.toLowerCase()) || f.text.toLowerCase().startsWith(word.toLowerCase())) && f.insert !== word)];
  const save = (s: string) => { if (s.trim().length > 1) remember('searches', [s.trim(), ...old.filter(x => x !== s.trim())].slice(0, 8)); };
  const choose = (h: Hint) => {
    const value = text.slice(0, text.length - word.length) + h.insert + (h.run ? ' ' : '');
    setText(value); setAt(-1); input.current?.focus();
    if (h.run) { save(value); run(value); setOpen(false); }
  };
  const clear = () => { setText(''); setOpen(false); run(''); };
  const key = (e: React.KeyboardEvent) => {
    if (!/^F\d+$/.test(e.key)) e.stopPropagation();
    if (e.key === 'ArrowDown' && open && hints.length) { e.preventDefault(); setAt(i => (i + 1) % hints.length); }
    else if (e.key === 'ArrowUp' && open && hints.length) { e.preventDefault(); setAt(i => (i <= 0 ? hints.length : i) - 1); }
    else if (e.key === 'Enter') { if (at >= 0 && hints[at]) choose(hints[at]); else { save(text); run(text); setOpen(false); document.querySelector<HTMLElement>('.mw-list-scroll')?.focus(); void list.go('home'); } }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); }
    else if (e.key === 'Escape') { if (open && text && hints.length) setOpen(false); else { clear(); document.querySelector<HTMLElement>('.mw-list-scroll')?.focus(); } }
  };
  const label = scope === 'folder' ? `Search ${query.folder === 'inboxes' ? 'All Inboxes' : folderById(query.folder)?.name ?? ''}`.trim() : scope === 'account' ? 'Search this mailbox' : 'Search all mailboxes';
  return <div className={`mw-search${open ? ' mw-open' : ''}`} ref={box} data-pane="search" onBlur={e => { if (!box.current?.contains(e.relatedTarget)) setOpen(false); }}>
    <button type="button" className="mw-search-scope" aria-haspopup="menu" aria-label={`Search in: ${SCOPES[scope]}`} onClick={e => openMenu(e.currentTarget.parentElement!, (Object.keys(SCOPES) as Scope[]).map(s => ({ label: SCOPES[s], checked: s === scope, run: () => { setPicked(s); if (text.trim()) run(text, s); input.current?.focus(); } })))}><span>{SCOPES[scope]}</span><Icon name="chevron_down" size={12} /></button>
    <Icon name="search" size={16} />
    <input ref={input} type="text" role="combobox" aria-expanded={open && hints.length > 0} aria-controls={id} aria-autocomplete="list" aria-activedescendant={at >= 0 ? `${id}-${at}` : undefined} aria-label={label} placeholder={label} title={`Search (${shortcut('Ctrl+E')})`} spellCheck={false} value={text}
      onFocus={() => { if (get().module !== 'mail') set({ module: 'mail' }); setOpen(true); }} onChange={e => type(e.target.value)} onKeyDown={key} />
    {(text || query.search) && <button type="button" className="icon-btn" aria-label="Clear search" title="Clear search" onClick={() => { clear(); input.current?.focus(); }}><Icon name="dismiss" size={14} /></button>}
    {open && hints.length > 0 && <div className="mw-search-hints" role="listbox" id={id} aria-label="Search suggestions" onMouseDown={e => e.preventDefault()}>
      {hints.map((h, i) => <div key={h.icon + h.text + i} id={`${id}-${i}`} role="option" aria-selected={i === at} onPointerEnter={() => setAt(i)} onClick={() => choose(h)}><Icon name={h.icon} size={16} /><span>{h.text}</span>{h.note && <small>{h.note}</small>}</div>)}</div>}
  </div>;
}
