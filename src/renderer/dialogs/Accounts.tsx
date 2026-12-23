import { useState } from 'react';
import type { Account } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, openDialog, toast, useStore } from '../lib/store.ts';
import { Button } from '../lib/ui.tsx';
import { plural } from '../mail/format.ts';
import { ask } from './ask.tsx';
import { ago } from './Health.tsx';

/** Mail kept only here has no address of its own. Sample accounts do, so they read like real ones. */
export const onlyHere = (a: Account) => a.kind === 'local' && !a.email;
export const accountLabel = (a: Account) => a.email || 'On this computer';
const KIND = { graph: 'Microsoft 365', imap: 'IMAP', local: '' };
function statusText(a: Account) {
  const s = a.status;
  if (onlyHere(a)) return 'Imported mail and anything kept only here';
  if (s.message) return s.message;
  return { idle: s.lastSync ? `Up to date, checked ${ago(s.lastSync)}` : 'Connected', syncing: s.progress ? `Downloading mail: ${s.progress.done.toLocaleString()} of ${s.progress.total.toLocaleString()}` : 'Checking for new mail…', offline: 'Not connected. It will try again by itself.', auth: 'Needs you to sign in again', error: 'Something went wrong. It will try again by itself.' }[s.state];
}

/** Accounts with their state, and everything you can do to them. */
export function AccountList({ highlight }: { highlight?: string }) {
  const accounts = useStore(s => s.accounts), folders = useStore(s => s.folders);
  const [editing, setEditing] = useState<string | null>(null), [name, setName] = useState(''), [removing, setRemoving] = useState<string | null>(null);
  const sorted = [...accounts].sort((a, b) => a.position - b.position);
  const rename = async (a: Account) => { setEditing(null); if (name.trim() && name.trim() !== a.name) await attempt(call('accounts.update', a.id, { name: name.trim() })); };
  const remove = async (a: Account) => {
    const sure = await ask({ title: `Remove ${a.email || a.name}?`, text: onlyHere(a) ? 'Mail kept only on this computer will be deleted, including anything you imported. Export it first if you want to keep it.' : 'Its mail, calendar and contacts will be removed from this computer. Everything on the mail server stays there, so you can add the account again later.', buttons: [{ id: 'no', label: 'Cancel' }, { id: 'yes', label: 'Remove', danger: true }] });
    if (sure !== 'yes') return;
    setRemoving(a.id);
    if (await attempt(call('accounts.remove', a.id).then(() => true))) toast(`${a.email || a.name} was removed from this computer.`);
    setRemoving(null);
  };
  const move = async (i: number, d: number) => { const next = [...sorted], [a] = next.splice(i, 1); next.splice(i + d, 0, a!); await attempt(Promise.all(next.map((x, n) => x.position === n ? null : call('accounts.update', x.id, { position: n })))); };
  return <><ul className="accounts">{sorted.map((a, i) => {
    const total = folders.filter(f => f.accountId === a.id).reduce((n, f) => n + f.total, 0), bad = a.status.state === 'auth' || a.status.state === 'error';
    return <li key={a.id} className={a.id === highlight ? 'lit' : ''}><Icon name={onlyHere(a) ? 'database' : 'mail'} size={28} />
      <div className="acc-text"><b className="selectable">{accountLabel(a)}</b>
        {editing === a.id ? <form onSubmit={e => { e.preventDefault(); void rename(a); }}><input autoFocus value={name} aria-label="Your name" onChange={e => setName(e.target.value)} onBlur={() => void rename(a)} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); setEditing(null); } }} /></form>
          : <span>{onlyHere(a) ? '' : `${a.name} · `}{onlyHere(a) ? '' : `${a.kind === 'local' ? 'Sample account' : KIND[a.kind]} · `}{plural(total, 'message')}</span>}
        <span className={bad ? 'poor' : 'muted'}>{bad && <Icon name="warning" size={14} />} {statusText(a)}</span></div>
      <span className="acts">
        {a.status.state === 'auth' && <Button primary onClick={() => openDialog('reauth', { accountId: a.id })}>Sign in again</Button>}
        {!onlyHere(a) && <button type="button" className="icon-btn" title="Change your name" aria-label={`Change your name on ${a.email}`} onClick={() => { setName(a.name); setEditing(a.id); }}><Icon name="edit" size={18} /></button>}
        <button type="button" className="icon-btn" title="Move up" aria-label={`Move ${a.email || a.name} up`} disabled={!i} onClick={() => void move(i, -1)}><Icon name="chevron_up" size={18} /></button>
        <button type="button" className="icon-btn" title="Move down" aria-label={`Move ${a.email || a.name} down`} disabled={i === sorted.length - 1} onClick={() => void move(i, 1)}><Icon name="chevron_down" size={18} /></button>
        {(!onlyHere(a) || total > 0) && <button type="button" className="icon-btn" title="Remove" aria-label={`Remove ${a.email || a.name}`} disabled={removing === a.id} onClick={() => void remove(a)}><Icon name="delete" size={18} /></button>}
      </span></li>;
  })}</ul>
  <Button icon="add" onClick={() => openDialog('add-account')}>Add account</Button></>;
}
