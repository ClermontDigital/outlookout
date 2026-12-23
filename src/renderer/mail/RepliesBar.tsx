import { useEffect, useRef, useState } from 'react';
import type { Account } from '../../shared/types.ts';
import { Icon } from '../lib/icons.tsx';
import { useStore } from '../lib/store.ts';
import { isMailbox } from './folders.ts';
import { focusList } from './keys.ts';
import { canReply, refreshReplies, turnOff, useReplies } from './replies.ts';

/** Outlook's yellow bar: as long as automatic replies go out, it says so. */
export function RepliesBar() {
  const accounts = useStore(s => s.accounts), on = useReplies(s => s.on), able = accounts.filter(canReply).map(a => a.id).join(' ');
  const [busy, setBusy] = useState<string[]>([]), pressed = useRef(false), rows = accounts.filter(a => on.includes(a.id)).sort((a, b) => a.position - b.position), several = accounts.filter(isMailbox).length > 1;
  useEffect(() => { void refreshReplies(); }, [able]);
  // The button goes away together with the bar, and the keyboard has to go on somewhere.
  useEffect(() => { if (pressed.current) { pressed.current = false; focusList(); } }, [rows.length]);
  const off = async (a: Account) => { if (busy.includes(a.id)) return; pressed.current = true; setBusy(b => [...b, a.id]); await turnOff(a); setBusy(b => b.filter(x => x !== a.id)); };
  return <div role="status">{rows.map(a => <div key={a.id} className="mw-replies-bar"><Icon name="mail_arrow_double_back" size={16} /><span>Automatic replies are being sent for {several ? <b>{a.email}</b> : 'this account'}.</span>
    <button type="button" className="mw-link" aria-disabled={busy.includes(a.id) || undefined} aria-label={several ? `Turn off automatic replies for ${a.email}` : undefined} onClick={() => void off(a)}>{busy.includes(a.id) ? 'Turning off…' : 'Turn off'}</button></div>)}</div>;
}
