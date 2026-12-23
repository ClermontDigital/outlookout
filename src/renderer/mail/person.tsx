import type { Address } from '../../shared/types.ts';
import { call, command } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, get, set, toast } from '../lib/store.ts';
import { openMenu, type MenuItem } from '../lib/ui.tsx';
import { aboutOf, asContact, usePerson } from '../people/lookup.tsx';
import { leaveForm, people } from '../people/store.ts';
import { isMailbox } from './folders.ts';
import { nameOf } from './format.ts';
import { setQuery } from './list.ts';

// What can be done with someone named at the top of a message. People and searches are in the main window, which comes forward.
const isMain = (new URLSearchParams(location.search).get('view') ?? 'main') === 'main';
const inMain = (what: string) => { if (isMain) command(what); else void attempt(call('host.inMain', what)); };
/** Commands with a person in them, for the main window. */
export function personCommand(c: string): boolean {
  const [, what, about] = /^(contact|mail-from) (.+)$/.exec(c) ?? [];
  if (what === 'mail-from') { set({ module: 'mail' }); setQuery({ search: `from:${about}`, scope: 'all' }); }
  else if (what === 'contact') void leaveForm().then(ok => { if (ok) { people.set({ account: null, search: '', selected: Number(about) }); set({ module: 'people' }); } });
  return Boolean(what);
}

async function items(a: Address, accountId: string): Promise<MenuItem[]> {
  const same = (x: string) => x.toLowerCase() === a.address.toLowerCase(), have = (await call('contacts.list', a.address).catch(() => [])).find(c => c.emails.some(same));
  const add = async () => {
    const owner = get().accounts.find(x => x.id === accountId)?.config.sharedFrom ?? accountId; // a shared mailbox has no contacts
    // What the directory says about them is kept as well, if it doesn't take long to say it.
    const p = await Promise.race([call('directory.person', a.address).catch(() => null), new Promise<null>(r => setTimeout(r, 1500, null))]);
    const c = await attempt(call('contacts.save', p ? { ...asContact(p, owner), emails: [a.address] } : { accountId: owner, name: a.name || a.address, company: '', title: '', emails: [a.address], phones: [], address: '', notes: '' }));
    if (c) toast(`${nameOf(a)} is in your contacts now.`, { action: { label: 'Open', run: () => inMain(`contact ${c.id}`) }, ms: 7000 });
  };
  const mine = get().accounts.find(x => x.id === accountId && isMailbox(x));
  return [
    { label: 'New email', icon: 'mail_add', run: () => void attempt(call('host.compose', { mode: 'new', to: [a], accountId: mine?.id })) },
    have ? { label: 'Open contact', icon: 'contact_card', run: () => inMain(`contact ${have.id}`) } : { label: 'Add to contacts', icon: 'person_add', run: () => void add() },
    { label: 'Copy address', icon: 'copy', run: () => void attempt(call('host.copyText', a.address).then(() => toast('Address copied'))) },
    'separator', { label: 'Find mail from this person', icon: 'search', run: () => inMain(`mail-from ${a.address}`) },
  ];
}

/** What the organisation's directory says about them. It comes below what can be done, so that nothing moves away under the mouse when it arrives. */
function About({ address }: { address: string }) {
  const p = usePerson(address);
  return <div role="status" className="about-person">{p && (aboutOf(p) || p.office || p.phones.length > 0) && <><div className="menu-sep" />
    {p.title && <b>{p.title}</b>}{p.department && <span>{p.department}</span>}{p.office && <span><Icon name="building" size={16} /><span className="sr">Office: </span>{p.office}</span>}
    {p.phones.map((x, i) => <span key={i}><Icon name="phone" size={16} /><span className="selectable">{x.number}</span><small>{x.label}</small></span>)}</>}</div>;
}

/** A name to click. It stays text that can be selected and copied. */
export function Person({ a, accountId, children }: { a: Address; accountId: string; children?: React.ReactNode }) {
  if (!a.address) return <>{children ?? nameOf(a)}</>;
  const open = (at: Element | { x: number; y: number }) => void items(a, accountId).then(all => openMenu(at, all, <About address={a.address} />));
  return <span role="button" tabIndex={0} aria-haspopup="menu" title={a.address} className="mw-person" onClick={e => { if (getSelection()?.isCollapsed ?? true) open(e.currentTarget); }}
    onContextMenu={e => { e.preventDefault(); open({ x: e.clientX, y: e.clientY }); }} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); open(e.currentTarget); } }}>{children ?? nameOf(a)}</span>;
}
