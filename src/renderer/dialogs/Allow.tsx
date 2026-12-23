import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Permission } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { Button } from '../lib/ui.tsx';

/** For something Microsoft 365 offers that somebody has to allow first: why, a button that opens the browser to ask, and the wait meanwhile. */
export function Allow({ accountId, what, icon, title, children, onAllowed }: { accountId: string; what: Permission; icon: string; title: string; children: ReactNode; onAllowed: () => void }) {
  const [waiting, setWaiting] = useState(false), [error, setError] = useState('');
  const turn = useRef(0), asking = useRef(false), box = useRef<HTMLDivElement>(null);
  // Finishing in the browser later must not surprise somebody who has gone on to something else.
  const giveUp = () => { turn.current++; if (asking.current) void call('accounts.cancelSignIn').catch(() => {}); asking.current = false; };
  useEffect(() => giveUp, []);
  // The button that was pressed is gone, so the keyboard goes on with the one that took its place.
  useEffect(() => { if (document.activeElement === document.body) box.current?.querySelector('button')?.focus(); }, [waiting]);
  const start = () => {
    const mine = ++turn.current; setWaiting(true); setError(''); asking.current = true;
    const done = (then: () => void) => { if (turn.current === mine) { asking.current = false; setWaiting(false); then(); } };
    call('accounts.allow', accountId, what).then(() => done(onAllowed), e => done(() => setError((e as Error).message)));
  };
  return <div ref={box} className="allow"><Icon name={icon} size={36} /><b>{title}</b>{!waiting && children}
    {waiting ? <div className="wait" role="status"><span className="spinner" /><div><b>Carry on in your browser</b><p>Microsoft has opened there. This window goes on by itself once you’re done.</p></div><Button onClick={() => { giveUp(); setWaiting(false); }}>Cancel</Button></div>
      : <Button primary icon="key" onClick={start}>Ask for permission</Button>}
    {error && <p className="field-error" role="alert">{error}</p>}</div>;
}
