import { isShared } from '../../shared/accounts.ts';
import { switchedOn } from '../../shared/replies.ts';
import type { Account, AutomaticReplies } from '../../shared/types.ts';
import { call, on } from '../lib/api.ts';
import { createStore } from '../lib/rows.ts';
import { attempt, get, openDialog, toast } from '../lib/store.ts';
import { isMailbox } from './folders.ts';
import { fullTime } from './format.ts';

/** on: the accounts automatic replies go out for at this moment. known: what was last heard of each account, null if nothing yet. */
const store = createStore<{ on: string[]; known: Record<string, AutomaticReplies | null> }>({ on: [], known: {} });
export const useReplies = store.use;

/** Accounts whose automatic replies can be set from here. Microsoft leaves a shared mailbox to an administrator, and other kinds of account have nothing for it. */
export const canReply = (a: Account) => !isShared(a) && (a.kind === 'graph' || a.kind === 'local' && isMailbox(a));

let ticket = 0;
/** Asks the engine what it knows. Nothing here goes to the internet. */
export async function refreshReplies() {
  const mine = ++ticket, ids = get().accounts.filter(canReply).map(a => a.id);
  try {
    const [on, known] = await Promise.all([call('replies.on'), Promise.all(ids.map(id => call('replies.known', id)))]);
    if (mine === ticket) store.set({ on, known: Object.fromEntries(ids.map((id, i) => [id, known[i]!])) });
  } catch { /* the engine is starting again, and says when it is there */ }
}
on('replies', () => void refreshReplies());
on('engine', e => { if (e.state === 'ready') void refreshReplies(); });

/** To follow "Automatic replies are": "off", "on", "on until …", "on from … to …". */
export function repliesText(r: AutomaticReplies | null | undefined, now = Date.now()) {
  if (!switchedOn(r, now)) return 'off';
  return r!.status === 'on' ? 'on' : r!.start !== null && r!.start > now ? `on from ${fullTime(r!.start)} to ${fullTime(r!.end!)}` : `on until ${fullTime(r!.end!)}`;
}
export const saidReplies = (a: Account, r: AutomaticReplies) => toast(`Automatic replies${get().accounts.filter(isMailbox).length > 1 ? ` for ${a.email}` : ''} are ${repliesText(r)}.`);
export const openReplies = (a: Account) => openDialog('replies', { accountId: a.id });

export async function turnOff(a: Account) {
  await attempt((async () => {
    // Without permission, or without knowing what there is, the dialog is the place to go.
    const [can, r] = await Promise.all([call('accounts.can', a.id, 'replies'), call('replies.known', a.id)]);
    if (can !== 'yes' || !r) openReplies(a); else saidReplies(a, await call('replies.set', a.id, { ...r, status: 'off' }));
  })());
}
