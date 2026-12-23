import type { Address } from '../../shared/types.ts';
import { call, command } from '../lib/api.ts';
import { attempt, get, set, toast } from '../lib/store.ts';
import { openMenu, type MenuItem } from '../lib/ui.tsx';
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
    const c = await attempt(call('contacts.save', { accountId: get().accounts.find(x => x.id === accountId)?.config.sharedFrom ?? accountId, name: a.name || a.address, company: '', title: '', emails: [a.address], phones: [], address: '', notes: '' }));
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

/** A name to click. It stays text that can be selected and copied. */
export function Person({ a, accountId, children }: { a: Address; accountId: string; children?: React.ReactNode }) {
  if (!a.address) return <>{children ?? nameOf(a)}</>;
  const open = (at: Element | { x: number; y: number }) => void items(a, accountId).then(all => openMenu(at, all));
  return <span role="button" tabIndex={0} aria-haspopup="menu" title={a.address} className="mw-person" onClick={e => { if (getSelection()?.isCollapsed ?? true) open(e.currentTarget); }}
    onContextMenu={e => { e.preventDefault(); open({ x: e.clientX, y: e.clientY }); }} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); open(e.currentTarget); } }}>{children ?? nameOf(a)}</span>;
}
