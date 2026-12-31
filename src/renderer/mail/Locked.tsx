import { useState } from 'react';
import { APP_NAME } from '../../shared/brand.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { Button, Field } from '../lib/ui.tsx';
import '../styles/dialogs.css';

/** Instead of everything else, when the mail is encrypted and this computer can't open it. Nothing has been touched by then. */
export function Locked({ why }: { why?: string }) {
  const [text, setText] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false), [other, setOther] = useState(false);
  const run = async (what: () => Promise<unknown>) => { setBusy(true); setError(''); try { await what(); } catch (e) { setError((e as Error).message); setBusy(false); } };
  const over = async () => { if (await call('host.confirm', { message: 'Start with an empty mailbox?', detail: 'Your locked mail isn’t deleted. It is kept in a folder of its own, and can still be opened later with the recovery key.', ok: 'Start with an empty mailbox', danger: true })) await run(() => call('key.startOver')); };
  return <main className="lk locked" aria-labelledby="locked-title"><div>
    <Icon name="lock_closed" size={48} />
    <h1 id="locked-title">Your mail is locked</h1>
    <p role="status">{why ?? 'This computer can’t open the key to your mail.'}</p>
    <p className="muted">Your mail is still here, and nothing in it has been changed.</p>
    <div className="bar"><Button primary icon="arrow_sync" disabled={busy} onClick={() => void call('host.restart')}>Try again</Button></div>
    <form onSubmit={e => { e.preventDefault(); if (!busy) void run(() => call('key.enter', text)); }}>
      <Field label="Or enter your recovery key" error={error}><input value={text} onChange={e => setText(e.target.value)} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" spellCheck={false} autoComplete="off" autoCapitalize="characters" /></Field>
      <Button type="submit" disabled={busy || !text.trim()}>{busy ? 'Opening…' : 'Open my mail'}</Button>
    </form>
    {other ? <section><p>{APP_NAME} can start with an empty mailbox. Add your account again, and everything that is on your mail server is downloaded again. Mail that was only on this computer stays locked, in a folder of its own, until you have the recovery key.</p><Button disabled={busy} onClick={() => void over()}>Start with an empty mailbox…</Button></section>
      : <button type="button" className="link" onClick={() => setOther(true)}>I don’t have the recovery key</button>}
  </div></main>;
}
