import { useState } from 'react';
import { useKey } from '../dialogs/Security.tsx';
import { Icon } from '../lib/icons.tsx';
import { openDialog } from '../lib/store.ts';
import { focusList } from './keys.ts';
import { recall, remember } from './ui-state.ts';

const MONTH = 30 * 24 * 3_600_000;
/** Mail that no server has is gone for good if this computer forgets its key. Whoever has some is told once, and again a month after "Later". */
export function KeyBar() {
  const k = useKey(), [until, setUntil] = useState(() => recall('recovery-later', 0));
  const shown = !!k && (k.state === 'on' || k.state === 'going') && (k.changed || k.alone > 0 && !k.kept && Date.now() > until);
  return <div role="status">{shown && <div className="mw-update-bar"><Icon name="key" size={16} />
    {k.changed ? <span><b>Your recovery key has changed.</b> The one you saved before no longer opens your mail. Save the new one in its place.</span>
      : <span><b>Save your recovery key.</b> Some of your mail is only on this computer. With this key you can still open it if your computer is set up again.</span>}
    <button type="button" className="mw-link" onClick={() => openDialog('recovery-key')}>Show recovery key</button>{!k.changed && <button type="button" className="mw-link" onClick={() => { const t = Date.now() + MONTH; remember('recovery-later', t); setUntil(t); focusList(); }}>Later</button>}</div>}</div>;
}
