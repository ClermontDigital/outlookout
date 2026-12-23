import { useEffect } from 'react';
import { APP_NAME } from '../../shared/brand.ts';
import { isShared } from '../../shared/accounts.ts';
import { switchedOn } from '../../shared/replies.ts';
import type { Account } from '../../shared/types.ts';
import { Icon } from '../lib/icons.tsx';
import { useStore } from '../lib/store.ts';
import { isMailbox } from '../mail/folders.ts';
import { canReply, openReplies, refreshReplies, repliesText, useReplies } from '../mail/replies.ts';

/** Why automatic replies can't be set here for this account, and where they can. */
export function elsewhere(a: Account): string {
  const at = a.email.split('@')[1]?.toLowerCase() ?? '';
  if (isShared(a)) return 'This is a shared mailbox, and only an administrator can set its automatic replies: in the Microsoft 365 admin centre, under Teams & groups > Shared mailboxes. There, choose the mailbox, then Automatic replies.';
  if (a.config.auth === 'google' || /^(gmail|googlemail)\./.test(at)) return `${APP_NAME} can’t set automatic replies for Gmail. Open Gmail in your browser and choose Settings > See all settings > General > Vacation responder.`;
  if (a.config.auth === 'microsoft' || /^(outlook|hotmail|live|msn)\./.test(at)) return `${APP_NAME} can’t set automatic replies for an account that is connected with IMAP. Open Outlook in your browser and choose Settings > Account > Automatic replies.`;
  return `${APP_NAME} can’t set automatic replies for this account, because your email provider sends them. Sign in on your provider’s website and look in its settings for “automatic replies”, “out of office” or “vacation”.`;
}

/** Outlook's Automatic Replies tile, once for each account. */
export function RepliesTiles() {
  const accounts = useStore(s => s.accounts).filter(isMailbox).sort((a, b) => a.position - b.position), known = useReplies(s => s.known), now = Date.now();
  useReplies(s => s.on); // drawn again when they start or stop
  useEffect(() => { void refreshReplies(); }, []);
  if (!accounts.length) return <p>Add an account first.</p>;
  return <div className="tiles">{accounts.map(a => {
    const can = canReply(a), r = known[a.id], on = switchedOn(r, now), state = repliesText(r, now);
    const inside = <><Icon name="mail_arrow_double_back" size={32} /><span><b>Automatic Replies{accounts.length > 1 && <> <span className="for">{a.email}</span></>}</b>
      <small>{!can ? elsewhere(a) : r?.status === 'on' ? 'On until you turn them off.' : on ? `${state[0]!.toUpperCase()}${state.slice(1)}.` : `${r ? 'Off. ' : ''}Let people know when you’re away or can’t answer.`}</small></span></>;
    return can ? <button key={a.id} type="button" className={`tile${on ? ' lit' : ''}`} onClick={() => openReplies(a)}>{inside}</button> : <div key={a.id} className="tile still">{inside}</div>;
  })}</div>;
}
