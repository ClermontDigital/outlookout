import { useEffect, useState } from 'react';
import { APP_NAME } from '../../shared/brand.ts';
import type { KeyStatus } from '../../shared/types.ts';
import { call, on } from '../lib/api.ts';
import { attempt, openDialog, toast } from '../lib/store.ts';
import { Button } from '../lib/ui.tsx';
import { fullTime, plural } from '../mail/format.ts';
import { Dialog } from './Frame.tsx';

/** How the mail is protected, kept up to date. Null until that is known. */
export function useKey(): KeyStatus | null {
  const [k, setK] = useState<KeyStatus | null>(null);
  useEffect(() => {
    let live = true; const load = () => void call('key.status').then(s => { if (live) setK(s); }, () => {});
    load(); const offs = [on('health', load), on('job', e => { if (e.job.state !== 'running') load(); }), on('engine', e => { if (e.state === 'ready') load(); })];
    return () => { live = false; for (const off of offs) off(); };
  }, []);
  return k;
}
export function said(k: KeyStatus): string {
  switch (k.state) {
    case 'on': return `All the mail that ${APP_NAME} keeps on this computer is encrypted. It opens by itself when you’re signed in to this computer, and for nobody else.`;
    case 'going': return `Your mail is being encrypted, with ${plural(k.left, 'file')} to go. You can carry on meanwhile.`;
    case 'next': return `Your mail will be encrypted the next time you open ${APP_NAME}.${k.why ? ` ${k.why}` : ''}`;
    case 'off': return `Your mail isn’t encrypted on this computer. ${k.why ?? ''}`.trim();
  }
}

/** The page in Options. */
export function Security() {
  const k = useKey(); if (!k) return null;
  return <><h3>Encryption</h3><p role="status">{said(k)}</p>
    {k.state !== 'off' && <><h3>Recovery key</h3>
      <p>If your computer is set up again, your password is reset, or you move your mail to another computer, only this key opens it. Mail on your mail server can always be downloaded again. Mail that is only on this computer can’t.</p>
      <p className="muted">{k.kept ? `Last saved ${fullTime(new Date(k.kept).getTime())}.` : 'You haven’t saved it yet.'}</p>
      <div className="bar"><Button icon="key" onClick={() => openDialog('recovery-key')}>Show recovery key…</Button></div></>}</>;
}

export function RecoveryKey({ onClose }: { onClose: () => void }) {
  const [key, setKey] = useState(''), [error, setError] = useState('');
  useEffect(() => { void call('key.show').then(setKey, e => setError((e as Error).message)); }, []);
  const kept = () => void call('key.kept').catch(() => {});
  const copy = async () => { await call('host.copyText', key); kept(); toast('Recovery key copied. Paste it somewhere safe.'); };
  const save = async () => {
    const { dataDir } = await call('host.info'), at = await call('host.saveText', `${APP_NAME} recovery key.txt`, [`${APP_NAME} recovery key`, '', key, '', 'It opens the mail in this folder if the computer itself can’t any more:', dataDir, '', `Keep it somewhere other than on that computer. Anyone who has this key and a copy of the folder can read the mail.`, ''].join('\r\n'));
    if (at) { kept(); toast('Recovery key saved. Don’t leave it only on this computer.'); }
  };
  return <Dialog title="Recovery key" width={560} className="recovery" onClose={onClose} footer={<><Button icon="copy" disabled={!key} onClick={() => void attempt(copy())}>Copy</Button><Button icon="save" disabled={!key} onClick={() => void attempt(save())}>Save to a file…</Button><Button primary onClick={onClose}>Done</Button></>}>
    {error ? <p className="field-error" role="alert">{error}</p> : <>
      <p>This key opens your mail if this computer can’t do it by itself any more. Keep it somewhere else, such as in a password manager or on paper.</p>
      <p className="recovery-key selectable" aria-label="Your recovery key">{key.split('-').map((g, i) => <span key={i}>{i ? '-' : ''}{g}</span>)}</p>
      <p className="muted">Anyone who has this key and a copy of your mail folder can read your mail. If you lose the key, nobody can make another one for you once this computer can’t open your mail.</p></>}
  </Dialog>;
}
