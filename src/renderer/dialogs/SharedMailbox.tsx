import { useEffect, useRef, useState } from 'react';
import { opensShared } from '../../shared/accounts.ts';
import { APP_NAME } from '../../shared/brand.ts';
import { isValid } from '../compose/addresses.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { closeDialog, openDialog, set, toast, useStore } from '../lib/store.ts';
import { Button, Field, focusAfter } from '../lib/ui.tsx';
import { openFolder } from '../mail/list.ts';
import { setUi } from '../mail/ui-state.ts';
import { BrowserSignIn } from './AddAccount.tsx';
import { Dialog } from './Frame.tsx';

/** Go to a mailbox that has just been opened, once this window knows its folders. */
async function show(accountId: string) {
  const folders = await call('folders.list').catch(() => null), inbox = folders?.find(f => f.accountId === accountId && f.role === 'inbox');
  if (inbox) { closeDialog(); setUi({ backstage: false }); set({ folders: folders! }); openFolder(inbox.id); }
}

/** Open a mailbox somebody has been let into, such as info@, next to their own. */
export function SharedMailbox({ accountId, onClose }: { accountId?: string; onClose: () => void }) {
  const able = useStore(s => s.accounts).filter(opensShared);
  const [chosen, setChosen] = useState(accountId), owner = able.find(a => a.id === chosen) ?? able[0];
  const [email, setEmail] = useState(''), [error, setError] = useState(''), [step, setStep] = useState<'address' | 'opening' | 'permission'>('address');
  const turn = useRef(0), waiting = useRef(false), field = useRef<HTMLInputElement>(null);
  // Closing this while it is still opening means never mind.
  const giveUp = () => { turn.current++; if (waiting.current) void call('accounts.cancelSignIn').catch(() => {}); waiting.current = false; };
  useEffect(() => giveUp, []);
  const again = (message: string) => { focusAfter(() => { setStep('address'); setError(message); }, () => field.current); field.current?.select(); };

  const open = async () => {
    const address = email.trim(); if (!owner) return;
    if (!isValid(address)) { again('Enter the whole address, such as info@contoso.com.'); return; }
    const mine = ++turn.current; setStep('opening'); setError(''); waiting.current = true;
    try {
      const may = await call('accounts.can', owner.id, 'shared'); if (turn.current !== mine) return;
      if (may === 'ask') { waiting.current = false; setStep('permission'); return; }
      const a = await call('accounts.addShared', owner.id, address); if (turn.current !== mine) return;
      waiting.current = false; onClose();
      toast(`${a.name} is open. You’ll find it in the folder pane, below your own mail.`, { action: { label: 'Go to it', run: () => void show(a.id) }, ms: 8000 });
    } catch (e) { if (turn.current === mine) { waiting.current = false; again((e as Error).message); } }
  };

  if (!owner) return <Dialog title="Open a shared mailbox" width={480} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button primary autoFocus onClick={() => openDialog('add-account')}>Add account</Button></>}>
    <p className="lead">A shared mailbox is opened with your own work or school account from Microsoft 365, and there isn’t one here yet.</p><p>Add that account first. Then come back here.</p></Dialog>;
  if (step === 'permission') return <Dialog title="One more permission" width={480} onClose={onClose} footer={<Button onClick={() => again('')}>Back</Button>}>
    <p className="who"><Icon name="people_team" />{email.trim()}</p>
    <p className="lead">So far, you have let {APP_NAME} open your own mailbox. To open one that is shared with you, Microsoft asks for your permission once more, in your browser. It covers only mailboxes that your organisation has given you access to.</p>
    <BrowserSignIn who="microsoft" run={() => call('accounts.allow', owner.id, 'shared')} onDone={() => void open()} />
  </Dialog>;
  const busy = step === 'opening';
  return <Dialog title="Open a shared mailbox" width={480} onClose={onClose} footer={<><Button onClick={() => { if (busy) { giveUp(); again(''); } else onClose(); }}>Cancel</Button><Button primary type="submit" form="shared" disabled={busy}>{busy ? 'Opening…' : 'Open'}</Button></>}>
    <p className="lead">A mailbox that you and others work in, such as info@ or sales@. It opens next to your own, and you can answer from its address.</p>
    <form id="shared" noValidate onSubmit={e => { e.preventDefault(); if (!busy) void open(); }}>
      {able.length > 1 && <Field label="Your account that has access to it"><select value={owner.id} disabled={busy} onChange={e => { setChosen(e.target.value); setError(''); }}>{able.map(a => <option key={a.id} value={a.id}>{a.email}</option>)}</select></Field>}
      <Field label="Address of the shared mailbox" hint="Someone who looks after your organisation’s mail has to give you access first." error={error}><input ref={field} type="email" autoFocus value={email} readOnly={busy} onChange={e => { setEmail(e.target.value); setError(''); }} placeholder="info@contoso.com" spellCheck={false} autoComplete="off" aria-invalid={!!error} /></Field>
    </form>
    <p className="sr" role="status">{busy ? `Opening ${email.trim()}…` : ''}</p>
  </Dialog>;
}
