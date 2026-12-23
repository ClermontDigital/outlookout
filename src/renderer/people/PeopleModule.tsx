import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ownAccounts } from '../../shared/accounts.ts';
import type { RibbonTab } from '../mail/ribbon-types.ts';
import '../styles/modules.css';
import '../styles/calendar.css';
import '../styles/people.css';
import { on, shortcut } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { useGlide } from '../lib/motion.ts';
import { get as app, saveSettings, useStore } from '../lib/store.ts';
import { Avatar, Button, openMenu } from '../lib/ui.tsx';
import { EventDialog } from '../calendar/EventDialog.tsx';
import { accountLabel } from '../calendar/store.ts';
import { ContactCard } from './ContactCard.tsx';
import { ContactForm } from './ContactForm.tsx';
import { GroupCard, GroupForm } from './Group.tsx';
import { plural } from '../mail/format.ts';
import { domainOf } from '../../shared/people.ts';
import { GAL, useDirectory } from './lookup.tsx';
import { GROUPS, LETTERS, byName, contacts, editContact, email, letterOf, asEntry, keepContact, matches, meet, nameOf, newContact, newGroup, people, removeContact, select, type Person } from './store.ts';

type Line = { top: number; height: number } & ({ letter: string } | { contact: Person; index: number });
const HEAD = 28, ROW = { compact: 48, normal: 56, roomy: 64 };

export default function PeopleModule() {
  const accounts = ownAccounts(useStore(s => s.accounts)), paneOpen = useStore(s => s.settings.folderPaneOpen);
  const { items, loaded, loading, error } = contacts.use(s => s);
  const account = people.use(s => s.account), search = people.use(s => s.search), selected = people.use(s => s.selected), editing = people.use(s => s.editing);
  const query = useDeferredValue(search);
  useEffect(() => { void contacts.reload(); return on('contacts', () => void contacts.reload()); }, []);
  useEffect(() => on('command', e => { if (e.command === 'new-item') void newContact(); }), []);

  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return items.filter(c => (!account || c.accountId === account) && matches(c, words)).sort(byName);
  }, [items, account, query]);
  // While searching, those in the organisation's directory come below, except who is in the contacts already.
  const { people: there, looking } = useDirectory(account === GROUPS ? '' : query, account ?? undefined), microsoft = useStore(s => s.accounts.some(a => a.kind === 'graph' && (!account || a.id === account)));
  const entries = useMemo(() => { const have = new Set(items.flatMap(c => c.members ? [] : c.emails.map(e => e.toLowerCase()))); return there.filter(p => !have.has(p.address.toLowerCase())).map(asEntry); }, [there, items]);
  useEffect(() => { people.set({ entries }); return () => people.set({ entries: [] }); }, [entries]);
  const all = useMemo(() => entries.length ? [...shown, ...entries] : shown, [shown, entries]);
  const current = items.find(c => c.id === selected) ?? entries.find(c => c.id === selected);
  const list = useRef<{ jump: (letter: string) => void }>(null);
  const letters = useMemo(() => new Set(shown.map(letterOf)), [shown]);
  const name = (id: string) => { const a = accounts.find(x => x.id === id); return a ? accountLabel(a) : ''; };

  return <div className="mod people">
    {paneOpen && <aside className="mod-pane people-pane" data-pane aria-label="Contact folders">
      <h2 className="mod-title">My contacts</h2>
      <nav aria-label="Contact folders">
        <button className="mod-nav" aria-current={account === null ? 'page' : undefined} onClick={() => people.set({ account: null })}><Icon name="people" /><span>All contacts</span><span className="mod-count">{items.length.toLocaleString()}</span></button>
        {accounts.map(a => <button key={a.id} className="mod-nav" title={accountLabel(a)} aria-current={account === a.id ? 'page' : undefined} onClick={() => people.set({ account: a.id })}><Icon name="book_contacts" /><span>{accountLabel(a)}</span><span className="mod-count">{items.filter(c => c.accountId === a.id).length.toLocaleString()}</span></button>)}
        <button className="mod-nav" aria-current={account === GROUPS ? 'page' : undefined} onClick={() => people.set({ account: GROUPS })}><Icon name="people_team" /><span>Groups</span><span className="mod-count">{items.filter(c => c.members).length.toLocaleString()}</span></button>
      </nav>
      <h2 className="mod-title">Jump to</h2>
      <div className="letters" role="group" aria-label="Jump to a letter">{LETTERS.map(l => <button key={l} disabled={!letters.has(l)} aria-label={l === '#' ? 'Numbers and symbols' : l} onClick={() => list.current?.jump(l)}>{l}</button>)}</div>
    </aside>}
    <section className="mod-card people-list" data-pane aria-label="Contacts">
      <div className="people-search"><Icon name="search" size={16} /><input type="search" aria-label="Search people" placeholder="Search people" value={search} onChange={e => people.set({ search: e.target.value })} />
        <button className="icon-btn" aria-label="New contact" title={`New contact (${shortcut('Ctrl+N')})`} onClick={() => void newContact()}><Icon name="person_add" /></button></div>
      {loading && <div className="loading-line" />}
      {error && !loaded ? <div className="mod-blank"><Icon name="error_circle" size={40} /><h2>Your contacts couldn’t be opened</h2><p>{error}</p><Button onClick={() => void contacts.reload()}>Try again</Button></div>
        : !loaded ? null
        : !all.length && !query && account === GROUPS ? <div className="mod-blank"><Icon name="people_team" size={40} /><h2>No groups yet</h2><p>A group is a list of people you write to together. Choose it in To, Cc or Bcc, and everyone in it is added.</p><Button icon="people_add" onClick={() => void newGroup()}>New group</Button></div>
        : !all.length && looking && microsoft ? <div className="mod-blank" role="status"><Icon name="search" size={40} /><p>Looking in the {GAL}…</p></div>
        : !all.length ? <div className="mod-blank"><Icon name={query ? 'search' : 'people'} size={40} /><h2>{query ? 'No one found' : 'No contacts yet'}</h2><p>{query ? `Nobody matches “${query.trim()}”${account ? ` in ${account === GROUPS ? 'your groups' : name(account)}` : ''}.` : 'People you add, and contacts from your accounts, are kept here.'}</p>{query ? <Button onClick={() => people.set({ search: '', account: null })}>Clear search</Button> : <Button icon="person_add" onClick={() => void newContact()}>New contact</Button>}</div>
        : <ContactList ref={list} contacts={all} selected={selected} place={`${account} ${query}`} />}
    </section>
    <section className="mod-card people-card" data-pane aria-label="Contact">
      {editing?.members ? <GroupForm key={editing.id ?? 'group'} initial={{ ...editing, members: editing.members }} />
        : editing ? <ContactForm key={editing.id ?? 'new'} initial={editing} />
        : current?.members ? <GroupCard group={{ ...current, members: current.members }} />
        : current ? <ContactCard contact={current} account={current.entry ? `${GAL} – ${domainOf(current.emails[0]!)}` : accounts.length > 1 ? name(current.accountId) : ''} />
        : <div className="mod-blank"><Icon name="contact_card" size={48} /><h2>{items.length ? 'Choose someone to see their details' : 'Contact details show here'}</h2></div>}
    </section>
    <EventDialog />
  </div>;
}

/** Only the rows on screen exist, so ten thousand contacts scroll as easily as ten. */
function ContactList({ contacts: all, selected, place, ref }: { contacts: Person[]; selected: number | null; place: string; ref: React.Ref<{ jump: (letter: string) => void }> }) {
  const density = useStore(s => s.settings.density), row = ROW[density];
  const box = useRef<HTMLDivElement>(null), typed = useRef({ text: '', at: 0 });
  const [view, setView] = useState({ top: 0, height: 800 });
  const { lines, height } = useMemo(() => {
    const out: Line[] = [];
    let top = 0, letter = '';
    all.forEach((contact, index) => {
      const l = contact.entry ? GAL : letterOf(contact);
      if (l !== letter) { out.push({ top, height: HEAD, letter: letter = l }); top += HEAD; }
      out.push({ top, height: row, contact, index }); top += row;
    });
    return { lines: out, height: top };
  }, [all, row]);
  useLayoutEffect(() => {
    const el = box.current!, o = new ResizeObserver(() => setView(v => ({ ...v, height: el.clientHeight })));
    o.observe(el);
    return () => o.disconnect();
  }, []);
  const reveal = (i: number, block: 'nearest' | 'start' = 'nearest') => {
    const line = lines.find(l => 'index' in l && l.index === i), el = box.current!;
    if (!line) return;
    if (block === 'start') el.scrollTop = line.top - HEAD;
    else if (line.top - HEAD < el.scrollTop) el.scrollTop = line.top - HEAD;
    else if (line.top + row > el.scrollTop + el.clientHeight) el.scrollTop = line.top + row - el.clientHeight;
  };
  useLayoutEffect(() => { if (typeof ref === 'function' || !ref) return; ref.current = { jump: l => { const i = all.findIndex(c => !c.entry && letterOf(c) === l); if (i >= 0) { reveal(i, 'start'); void select(all[i]!.id); } } }; });
  const at = all.findIndex(c => c.id === selected);
  useEffect(() => { if (at >= 0) reveal(at); }, [selected, at]);
  const go = (i: number) => { const c = all[Math.max(0, Math.min(all.length - 1, i))]; if (c) void select(c.id); };
  const menu = (c: Person, x: number, y: number) => { void select(c.id); openMenu({ x, y }, [
    { label: 'Email', icon: 'mail', disabled: !c.emails.length, run: () => email(c) }, { label: 'New meeting', icon: 'calendar_add', disabled: !c.emails.length, run: () => meet(c) }, 'separator',
    ...c.entry ? [{ label: 'Add to contacts', icon: 'person_add', run: () => void keepContact(c) }] : [{ label: 'Edit', icon: 'edit', run: () => editContact(c) }, { label: 'Delete', icon: 'delete', danger: true, run: () => void removeContact(c) }]]); };
  // Find the first line on screen by halving; the list can be long.
  let lo = 0, hi = lines.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (lines[mid]!.top + lines[mid]!.height < view.top - 200) lo = mid + 1; else hi = mid; }
  const visible: Line[] = [];
  for (let i = lo; i < lines.length && lines[i]!.top < view.top + view.height + 200; i++) visible.push(lines[i]!);
  useGlide(visible.flatMap(l => 'contact' in l ? { id: `contact-${l.contact.id}`, y: l.top } : []), `${place} ${view.top} ${view.height} ${row}`);
  return <div ref={box} className="contacts" role="listbox" aria-label="Contacts" tabIndex={0} aria-activedescendant={visible.some(l => 'contact' in l && l.contact.id === selected) ? `contact-${selected}` : undefined}
    onScroll={e => { const top = e.currentTarget.scrollTop; setView(v => ({ ...v, top })); }}
    onKeyDown={e => {
      const page = Math.max(1, Math.floor(view.height / row) - 1), to: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at < 0 ? 0 : at - 1, Home: 0, End: all.length - 1, PageDown: at + page, PageUp: at - page };
      const c = all[at];
      if (e.key in to) go(to[e.key]!);
      else if (e.key === 'Enter' && c) document.querySelector<HTMLElement>('.people-card button')?.focus();
      else if ((e.key === 'Delete' || e.key === 'Backspace') && c) void removeContact(c);
      else if ((e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) && c) { const r = box.current!.querySelector(`#contact-${c.id}`)?.getBoundingClientRect(); if (r) menu(c, r.left + 24, r.top + 24); }
      else if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        // Typing a few letters goes to the first name that starts with them.
        const t = typed.current, now = performance.now();
        t.text = now - t.at > 800 ? e.key.toLowerCase() : t.text + e.key.toLowerCase(); t.at = now;
        const i = all.findIndex(x => nameOf(x).toLowerCase().startsWith(t.text));
        if (i >= 0) go(i);
      } else return;
      e.preventDefault(); e.stopPropagation();
    }}>
    <div role="presentation" style={{ height, position: 'relative' }}>
      {visible.map(l => 'letter' in l ? <div key={'letter' + l.letter} role="presentation" className="contact-letter" style={{ top: l.top, height: l.height }}>{l.letter}</div>
        : <div key={l.contact.id} id={`contact-${l.contact.id}`} role="option" aria-selected={l.contact.id === selected} aria-setsize={all.length} aria-posinset={l.index + 1} className="contact-row" style={{ top: l.top, height: l.height }}
            onClick={() => void select(l.contact.id)} onDoubleClick={() => l.contact.entry ? email(l.contact) : editContact(l.contact)} onContextMenu={e => { e.preventDefault(); menu(l.contact, e.clientX, e.clientY); }}>
            <Avatar name={nameOf(l.contact)} address={l.contact.members ? '' : l.contact.emails[0] ?? ''} icon={l.contact.members && 'people'} size={density === 'compact' ? 32 : 36} />
            <span className="contact-text"><b><bdi>{nameOf(l.contact)}</bdi></b><span>{l.contact.members ? plural(l.contact.members.length, 'person', 'people') : [l.contact.title, l.contact.entry ? l.contact.entry.department : l.contact.name && l.contact.company].filter(Boolean).join(', ') || l.contact.emails[0]}</span></span></div>)}
    </div>
  </div>;
}

/** The ribbon while People is open. */
export function usePeopleRibbon(): RibbonTab[] {
  const selected = people.use(s => s.selected), kept = contacts.use(s => s.items.find(c => c.id === selected)), entry = people.use(s => s.entries.find(c => c.id === selected)), contact = kept ?? entry, editing = people.use(s => s.editing !== null);
  const pane = useStore(s => s.settings.folderPaneOpen);
  const none = !contact || editing;
  return [{ id: 'home', label: 'Home', groups: [
    { label: 'New', items: [{ id: 'new-contact', label: 'New Contact', icon: 'person_add', size: 'large', tone: 'blue', tip: `New contact (${shortcut('Ctrl+N')})`, run: () => void newContact() }, { id: 'new-group', label: 'New Group', icon: 'people_add', size: 'large', tone: 'blue', tip: 'New group: people you write to together', run: () => void newGroup() }] },
    { label: 'Delete', items: [{ id: 'delete', label: 'Delete', icon: 'delete', size: 'large', disabled: none || !kept, run: () => { if (kept) void removeContact(kept); } }] },
    { label: 'Communicate', items: [
      { id: 'email', label: 'Email', icon: 'mail', size: 'large', tone: 'blue', disabled: none || !contact?.emails.length, run: () => { if (contact) email(contact); } },
      { id: 'meeting', label: 'Meeting', icon: 'calendar_add', size: 'large', tone: 'blue', disabled: none || !contact?.emails.length, run: () => { if (contact) meet(contact); } },
    ] },
    { label: 'Actions', items: [{ id: 'edit', label: 'Edit', icon: 'edit', size: 'large', disabled: none || !kept, run: () => { if (kept) editContact(kept); } }] },
  ] }, { id: 'view', label: 'View', groups: [{ label: 'Layout', items: [
    { id: 'pane', label: 'Folder Pane', icon: 'panel_left', size: 'large', active: pane, run: () => void saveSettings({ folderPaneOpen: !app().settings.folderPaneOpen }) },
  ] }] }];
}
