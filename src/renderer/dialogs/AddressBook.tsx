import { useEffect, useMemo, useRef, useState } from 'react';
import type { Account, Address, Contact, ContactGroup, DirectoryPerson } from '../../shared/types.ts';
import { isShared } from '../../shared/accounts.ts';
import { domainOf } from '../../shared/people.ts';
import { parseList, readable, same, written } from '../compose/addresses.ts';
import { FIELD_LABELS, type FieldName } from '../compose/RecipientField.tsx';
import { call, mod } from '../lib/api.ts';
import { newest } from '../lib/newest.ts';
import { attempt, useStore } from '../lib/store.ts';
import { plural } from '../mail/format.ts';
import { asContact, GAL } from '../people/lookup.tsx';
import { Avatar, Button, openMenu } from '../lib/ui.tsx';
import { Allow } from './Allow.tsx';
import { Dialog } from './Frame.tsx';

type Lists = Record<FieldName, Address[]>;
type Row = Address & { company: string; /** Everyone in it, for a group. */ members?: Address[]; /** For someone from the directory. */ entry?: DirectoryPerson };
/** An organisation's directory, by the account it is seen with. */
interface Book { id: string; domain: string; open: 'yes' | 'ask' }
const FIELDS: FieldName[] = ['to', 'cc', 'bcc'];
const LIMIT = 300, CONTACTS = 'contacts', LAST = 'address-book';
const phone = (p: DirectoryPerson) => p.phones[0]?.number ?? '';
const COLUMNS: [key: string, title: string, of: (p: DirectoryPerson) => string][] = [['title', 'Title', p => p.title], ['department', 'Department', p => p.department], ['office', 'Office', p => p.office], ['phone', 'Phone', phone]];

/** The directories there are, each organisation once. Which ones is only known after asking, as somebody may have to allow it first. */
function useBooks(): Book[] | null {
  const accounts = useStore(s => s.accounts), all = accounts.map(a => a.id).join(' '), [books, setBooks] = useState<Book[] | null>(null);
  useEffect(() => {
    let live = true;
    const can = async (a: Account): Promise<Book | null> => { const open = a.email && !isShared(a) && (a.kind === 'graph' || a.kind === 'local') ? await call('accounts.can', a.id, 'directory').catch(() => a.kind === 'graph' ? 'yes' as const : 'no' as const) : 'no'; return open === 'no' ? null : { id: a.id, domain: domainOf(a.email), open }; };
    void Promise.all(accounts.map(can)).then(all => { if (live) setBooks([...Map.groupBy(all.filter(b => b !== null), b => b.domain).values()].map(same => same.find(b => b.open === 'yes') ?? same[0]!)); });
    return () => { live = false; };
  }, [all]);
  return books;
}

/** Outlook's "Select Names": pick people on top, see where they go below. Without onDone it is the Address Book, for looking people up. */
export function AddressBook({ field = 'to', to = [], cc = [], bcc = [], onDone, onClose }: Partial<Lists> & { field?: FieldName; onDone?: (r: Lists) => void; onClose: () => void }) {
  const [q, setQ] = useState(''), [rows, setRows] = useState<Row[] | null>(null), [answered, setAnswered] = useState(''), [total, setTotal] = useState(0), [error, setError] = useState(''), [said, setSaid] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set()), [cursor, setCursor] = useState(0), [again, setAgain] = useState(0), [allowed, setAllowed] = useState<string[]>([]);
  const [lists, setLists] = useState<Record<FieldName, string>>({ to: to.map(written).join('; '), cc: cc.map(written).join('; '), bcc: bcc.map(written).join('; ') });
  const list = useRef<HTMLUListElement>(null), anchor = useRef(0), box = useRef<HTMLInputElement>(null);
  const books = useBooks(), [place, setPlace] = useState(() => localStorage.getItem(LAST) ?? CONTACTS), book = books?.find(b => b.id === place) ?? null, ask = book?.open === 'ask' && !allowed.includes(book.id);
  const wide = useStore(s => s.accounts.some(a => a.kind === 'graph')) || !!books?.length || place !== CONTACTS || !onDone;
  // Until it's known which address books there are, nothing is shown of one that was used last time.
  const source = place !== CONTACTS && books === null ? null : book ? ask ? null : book.id : CONTACTS;

  /** The rows answer what is in the box now. Until they do, the keys leave them alone: they'd choose somebody by where they were. */
  const question = `${source}\n${q.trim()}`, sure = rows !== null && answered === question;
  const show = (all: Row[], to: string) => {
    const now = all.slice(0, LIMIT), at = now.findIndex(r => picked.has(r.address)); setTotal(all.length); setRows(now); setAnswered(to); setError('');
    setPicked(p => new Set(now.map(r => r.address).filter(a => p.has(a)))); setCursor(Math.max(at, 0)); anchor.current = Math.max(at, 0);
  };
  const shown = useRef(show); shown.current = show;
  const [line] = useState(() => newest(async ([from, q]: [string, string]): Promise<Row[]> => {
    if (from !== CONTACTS) return (await call('directory.search', q, from)).people.map(p => ({ name: p.name, address: p.address, company: p.company, entry: p }));
    const [cs, gs]: [Contact[], ContactGroup[]] = await Promise.all([call('contacts.list', q || undefined), call('groups.list')]);
    const words = q.toLowerCase().split(/\s+/).filter(Boolean), groups = gs.filter(g => words.every(w => g.name.toLowerCase().includes(w))).sort((a, b) => a.name.localeCompare(b.name));
    return [...groups.map(g => ({ name: g.name, address: `group ${g.id}`, company: '', members: g.members })), ...cs.flatMap(c => c.emails.filter(Boolean).map(address => ({ name: readable(c.name), address, company: c.company })))];
  }, ([from, q], all) => shown.current(all, `${from}\n${q}`), ([from, q], e) => { shown.current([], `${from}\n${q}`); setError(e.message); }));
  useEffect(() => {
    if (source === null) return;
    const t = setTimeout(() => line.ask([source, q.trim()]), q ? source === CONTACTS ? 80 : 220 : 0);
    return () => { clearTimeout(t); line.stop(); };
  }, [q, source, again, line]);

  const turnTo = (id: string) => { if (id === place) return; localStorage.setItem(LAST, id); setPlace(id); setRows(null); setTotal(0); setPicked(new Set()); setError(''); setSaid(''); };
  const chosen = () => (rows ?? []).filter(r => picked.has(r.address)), people = (some: Row[]) => some.flatMap((r): Address[] => r.members ?? [{ name: r.name, address: r.address }]);
  const add = (f: FieldName, some = chosen()) => {
    const all = people(some), now = parseList(lists[f]).filter(a => a.address), fresh = all.filter((c, i) => !now.some(a => same(a, c)) && all.findIndex(a => same(a, c)) === i);
    setLists(l => ({ ...l, [f]: [...now, ...fresh].map(written).join('; ') })); setPicked(new Set());
  };
  const write = (some = chosen()) => { if (some.length) void attempt(call('host.compose', { mode: 'new', to: people(some) })).then(() => onClose()); };
  /** Enter and a double click: what the dialog is for. */
  const take = (some?: Row[]) => onDone ? add(field, some) : write(some);
  const keep = async (some = chosen()) => {
    const added: string[] = [], had: string[] = [];
    try {
      for (const { entry } of some) if (entry) {
        if ((await call('contacts.list', entry.address)).some(c => c.emails.some(e => same({ name: '', address: e }, entry)))) had.push(entry.name); else { await call('contacts.save', asContact(entry)); added.push(entry.name); }
      }
      setSaid([added.length === 1 ? `${readable(added[0]!)} is in your contacts now.` : added.length ? `${added.length} people are in your contacts now.` : '', had.length === 1 ? `${readable(had[0]!)} was there already.` : had.length ? `${had.length} were there already.` : ''].filter(Boolean).join(' '));
    } catch (e) { setSaid((e as Error).message); }
  };
  const pick = (i: number, how: 'one' | 'toggle' | 'range') => {
    const r = rows?.[i]; if (!r) return;
    setCursor(i); setSaid('');
    if (how === 'range') { const [a, b] = [Math.min(i, anchor.current), Math.max(i, anchor.current)]; setPicked(new Set(rows!.slice(a, b + 1).map(x => x.address))); }
    else { anchor.current = i; setPicked(p => { if (how === 'one') return new Set([r.address]); const n = new Set(p); if (!n.delete(r.address)) n.add(r.address); return n; }); }
    list.current?.querySelectorAll('[role=option]')[i]?.scrollIntoView({ block: 'nearest' });
  };
  const menu = (i: number, x: number, y: number) => {
    const r = rows![i]!, some = picked.has(r.address) ? chosen() : [r]; if (!picked.has(r.address)) pick(i, 'one');
    openMenu({ x, y }, [...onDone ? FIELDS.map(f => ({ label: `Add to ${FIELD_LABELS[f]}`, run: () => add(f, some) })) : [{ label: 'New email', icon: 'mail_add', run: () => write(some) }],
      ...r.entry ? ['separator' as const, { label: 'Add to contacts', icon: 'person_add', run: () => void keep(some) }] : [],
      ...r.members ? [] : [{ label: 'Copy address', icon: 'copy', run: () => void attempt(call('host.copyText', r.address).then(() => setSaid('Address copied'))) }]]);
  };
  const keys = (e: React.KeyboardEvent) => {
    const d = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (d && rows?.length) { e.preventDefault(); if (sure) pick(Math.max(0, Math.min(rows.length - 1, picked.size || d < 0 ? cursor + d : cursor)), e.shiftKey ? 'range' : 'one'); }
    else if (e.key === 'Enter' && picked.size) { e.preventDefault(); if (sure) take(); }
    else if ((e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) && rows?.length && picked.size) { e.preventDefault(); const r = list.current!.querySelectorAll('[role=option]')[cursor]!.getBoundingClientRect(); menu(cursor, r.left + 40, r.bottom); }
  };
  const done = () => { onDone!(Object.fromEntries(FIELDS.map(f => [f, parseList(lists[f]).filter(a => a.address)])) as Lists); onClose(); };
  // Microsoft may only tell names and addresses. Then there are no empty columns.
  const columns = useMemo(() => book ? COLUMNS.filter(([, , of]) => rows?.some(r => r.entry && of(r.entry))) : [], [rows, book]);
  const label = book ? `Search the ${GAL}` : 'Search your address book', widths = book ? { '--cols': `26px minmax(0, 1.25fr) ${columns.map(c => c[0] === 'title' ? 'minmax(0, 1.3fr)' : 'minmax(0, 1fr)').join(' ')} minmax(0, 1.5fr)` } as React.CSSProperties : undefined;
  return <Dialog title={onDone ? 'Select names' : 'Address book'} width={wide ? 860 : 620} onClose={onClose} footer={<>{said && <span className="foot-note" role="status">{said}</span>}
    {onDone ? <><Button onClick={onClose}>Cancel</Button><Button primary onClick={done}>OK</Button></> : <><Button onClick={onClose}>Close</Button><Button primary icon="mail_add" disabled={!picked.size} onClick={() => write()}>New email</Button></>}</>}>
    <div className="book-bar"><input ref={box} type="search" data-first autoFocus placeholder={label} aria-label={label} role="combobox" aria-expanded="true" aria-controls="names" aria-activedescendant={picked.size ? `name-${cursor}` : undefined} value={q} onKeyDown={keys} onChange={e => { setQ(e.target.value); setPicked(new Set()); }} />
      {!!books?.length && <label><span>Address book</span><select aria-label="Address book" value={book ? place : CONTACTS} onChange={e => { turnTo(e.target.value); }}><option value={CONTACTS}>Contacts</option>{books.map(b => <option key={b.id} value={b.id}>{GAL} – {b.domain}</option>)}</select></label>}</div>
    {book && ask ? <div className="pick-list names ask"><Allow accountId={book.id} what="directory" icon="people_team" title={`Look up people at ${book.domain}`} onAllowed={() => { setAllowed(a => [...a, book.id]); box.current?.focus(); }}><p>Outlookout can look up the names and addresses of people in your organisation, but Microsoft wants you to allow that first. Your browser opens for it. Nothing is changed there.</p></Allow></div>
      : <>
        {book && <div className="names-head" style={widths} aria-hidden="true"><span /><span>Name</span>{columns.map(c => <span key={c[0]} className={c[0]}>{c[1]}</span>)}<span className="address">Email</span></div>}
        <ul ref={list} id="names" className={`pick-list names${book ? ' gal' : ''}`} style={widths} role="listbox" aria-multiselectable="true" aria-label="People">
          {rows?.map((r, i) => <li key={r.address + i} id={`name-${i}`} role="option" aria-selected={picked.has(r.address)} onMouseDown={e => e.preventDefault()} onClick={e => pick(i, e.shiftKey ? 'range' : mod(e) ? 'toggle' : 'one')} onDoubleClick={() => take([r])} onContextMenu={e => { e.preventDefault(); menu(i, e.clientX, e.clientY); }}
            title={r.entry && [r.name, ...COLUMNS.map(c => c[2](r.entry!)), r.address].filter(Boolean).join('\n')}>
            <Avatar name={r.name} address={r.members ? '' : r.address} icon={r.members && 'people'} size={26} /><span><bdi>{r.name || r.address}</bdi></span>
            {r.entry ? <>{columns.map(([key, , of]) => <small key={key} className={key}>{of(r.entry!)}</small>)}<small className="address">{r.address}</small></> : <><small className="address">{r.members ? `Group, ${plural(r.members.length, 'person', 'people')}` : r.address}</small><small>{r.company}</small></>}</li>)}
          {!rows && <li role="presentation" className="pick-none">{book ? 'Looking people up…' : ''}</li>}
          {rows && !rows.length && <li role="presentation" className="pick-none">{error ? <>{error} {book && <Button onClick={() => { setRows(null); setAgain(n => n + 1); }}>Try again</Button>}</> : q ? `Nobody matches “${q}”.` : book ? 'Type a name to look somebody up.' : 'Your address book is empty. You can still type addresses below.'}</li>}
        </ul>
        {total > LIMIT ? <p className="muted">Showing the first {LIMIT} of {total.toLocaleString()}. Search to find someone else.</p> : book && !!rows?.length && <p className="muted book-foot"><span>{q ? total > 75 ? 'Showing the first people who match. Type more of the name to find someone else.' : plural(total, 'person', 'people') : total > 99 ? 'The first people by name. Search to find anyone else.' : plural(total, 'person', 'people')}</span><Button icon="person_add" disabled={!picked.size} onClick={() => void keep()}>Add to contacts</Button></p>}
      </>}
    {onDone && <div className="to-grid">{FIELDS.map(f => [<Button key={f} disabled={!picked.size} onClick={() => add(f)}>{FIELD_LABELS[f]} →</Button>, <input key={f + 'i'} aria-label={FIELD_LABELS[f]} value={lists[f]} spellCheck={false} onChange={e => setLists({ ...lists, [f]: e.target.value })} />])}</div>}
  </Dialog>;
}
