import { useState } from 'react';
import { accountName, isShared } from '../../shared/accounts.ts';
import type { Account } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, get, openDialog, toast, useStore } from '../lib/store.ts';
import { Button } from '../lib/ui.tsx';
import { plural } from '../mail/format.ts';
import { ask } from './ask.tsx';
import { ago } from './Health.tsx';

/** Mail kept only here has no address of its own. Sample accounts do, so they read like real ones. */
export const onlyHere = (a: Account) => a.kind === 'local' && !a.email;
export const accountLabel = (a: Account) => onlyHere(a) ? 'On this computer' : accountName(a);
const KIND = { graph: 'Microsoft 365', imap: 'IMAP', local: '' };
function statusText(a: Account) {
  const s = a.status;
  if (onlyHere(a)) return 'Imported mail and anything kept only here';
  if (s.message) return s.message;
  return { idle: s.lastSync ? `Up to date, checked ${ago(s.lastSync)}` : 'Connected', syncing: s.progress ? `Downloading mail: ${s.progress.done.toLocaleString()} of ${s.progress.total.toLocaleString()}` : 'Checking for new mail…', offline: 'Not connected. It will try again by itself.', auth: 'Needs you to sign in again', error: 'Something went wrong. It will try again by itself.' }[s.state];
}

/** Asks first, and says what goes and what doesn't. Resolves to true once it is gone. */
export async function removeAccount(a: Account, begin = () => {}): Promise<boolean> {
  const shared = isShared(a), along = get().accounts.filter(x => x.config.sharedFrom === a.id), what = accountLabel(a), names = along.map(x => x.name);
  const { mail, kept, changes } = await call('accounts.unsaved', a.id).catch(() => ({ mail: 0, kept: 0, changes: 0 }));
  const parts = [mail && `${plural(mail, 'message')} that ${mail > 1 ? 'haven’t' : 'hasn’t'} been sent yet`, kept && `${plural(kept, 'draft or message', 'drafts or messages')} kept only on this computer`, changes && `${plural(changes, 'change')} that ${changes > 1 ? 'haven’t' : 'hasn’t'} reached the server yet`].filter(Boolean), lost = parts.length > 2 ? `${parts[0]}, ${parts[1]} and ${parts[2]}` : parts.join(' and ');
  const text = onlyHere(a) ? 'Mail kept only on this computer will be deleted, including anything you imported. Export it first if you want to keep it.'
    : shared ? `${a.email} is only closed on this computer. The mailbox and everything in it stay where they are, for you and for everyone else who uses it.`
    : `Its mail, calendar and contacts will be removed from this computer. Everything on the mail server stays there, so you can add the account again later.${names.length ? ` ${names.length > 1 ? `The shared mailboxes ${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : `The shared mailbox ${names[0]}`} can’t be opened without it, so ${names.length > 1 ? 'they close' : 'it closes'} too.` : ''}`;
  if (await ask({ title: `${shared ? 'Close' : 'Remove'} ${what}?`, text: lost ? `${text} You would lose ${lost}.` : text, buttons: [{ id: 'no', label: 'Cancel' }, { id: 'yes', label: shared ? 'Close mailbox' : 'Remove', danger: true }] }) !== 'yes') return false;
  begin();
  if (!await attempt(call('accounts.remove', a.id).then(() => true))) return false;
  toast(shared ? `${what} is closed.` : `${what} was removed from this computer.`); return true;
}

/** Accounts with their state, and everything you can do to them. */
export function AccountList({ highlight }: { highlight?: string }) {
  const accounts = useStore(s => s.accounts), folders = useStore(s => s.folders);
  const [editing, setEditing] = useState<string | null>(null), [name, setName] = useState(''), [removing, setRemoving] = useState<string | null>(null);
  const sorted = [...accounts].sort((a, b) => a.position - b.position);
  const rename = async (a: Account) => { setEditing(null); if (name.trim() && name.trim() !== a.name) await attempt(call('accounts.update', a.id, { name: name.trim() })); };
  const remove = async (a: Account) => { await removeAccount(a, () => setRemoving(a.id)); setRemoving(null); };
  /** Under the name: whose it is, what kind, and how much is in it. */
  const about = (a: Account) => [...onlyHere(a) ? [] : isShared(a) ? [a.email, `Shared mailbox, opened as ${accounts.find(x => x.id === a.config.sharedFrom)?.email ?? 'you'}`] : [a.name, a.kind === 'local' ? 'Sample account' : KIND[a.kind]]];
  const move = async (i: number, d: number) => { const next = [...sorted], [a] = next.splice(i, 1); next.splice(i + d, 0, a!); await attempt(Promise.all(next.map((x, n) => x.position === n ? null : call('accounts.update', x.id, { position: n })))); };
  return <><ul className="accounts">{sorted.map((a, i) => {
    const total = folders.filter(f => f.accountId === a.id).reduce((n, f) => n + f.total, 0), bad = a.status.state === 'auth' || a.status.state === 'error';
    return <li key={a.id} className={a.id === highlight ? 'lit' : ''}><Icon name={onlyHere(a) ? 'database' : isShared(a) ? 'people_team' : 'mail'} size={28} />
      <div className="acc-text"><b className="selectable">{accountLabel(a)}</b>
        {editing === a.id ? <form onSubmit={e => { e.preventDefault(); void rename(a); }}><input autoFocus value={name} aria-label={isShared(a) ? 'Name of the mailbox' : 'Your name'} onChange={e => setName(e.target.value)} onBlur={() => void rename(a)} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); setEditing(null); } }} /></form>
          : <span>{[...about(a), plural(total, 'message')].join(' · ')}</span>}
        <span className={bad ? 'poor' : 'muted'}>{bad && <Icon name="warning" size={14} />} {statusText(a)}</span></div>
      <span className="acts">
        {a.status.state === 'auth' && <Button primary onClick={() => openDialog('reauth', { accountId: a.id })}>Sign in again</Button>}
        {!onlyHere(a) && <button type="button" className="icon-btn" title={isShared(a) ? 'Rename' : 'Change your name'} aria-label={isShared(a) ? `Rename ${a.name}` : `Change your name on ${a.email}`} onClick={() => { setName(a.name); setEditing(a.id); }}><Icon name="edit" size={18} /></button>}
        <button type="button" className="icon-btn" title="Move up" aria-label={`Move ${accountName(a)} up`} disabled={!i} onClick={() => void move(i, -1)}><Icon name="chevron_up" size={18} /></button>
        <button type="button" className="icon-btn" title="Move down" aria-label={`Move ${accountName(a)} down`} disabled={i === sorted.length - 1} onClick={() => void move(i, 1)}><Icon name="chevron_down" size={18} /></button>
        {(!onlyHere(a) || total > 0) && <button type="button" className="icon-btn" title={isShared(a) ? 'Close' : 'Remove'} aria-label={`${isShared(a) ? 'Close' : 'Remove'} ${accountName(a)}`} disabled={removing === a.id} onClick={() => void remove(a)}><Icon name="delete" size={18} /></button>}
      </span></li>;
  })}</ul>
  <div className="bar"><Button icon="add" onClick={() => openDialog('add-account')}>Add account</Button><Button icon="people_team" onClick={() => openDialog('shared-mailbox')}>Open shared mailbox…</Button></div></>;
}
