import type { Account } from '../shared/types.ts';
import { isShared } from '../shared/accounts.ts';
import { MailError } from './provider.ts';
import { GraphError, type GraphHttp } from './sync/graph-http.ts';
import { isPersonal } from './sync/oauth.ts';

type Known = Pick<Account, 'id' | 'kind' | 'email' | 'config'>;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Only organisations have mailboxes that people share. In the sample, that is the office. */
export const opensShared = (a: Known, demo = false) => !isShared(a) && (demo ? a.email.endsWith('@harrowfinch.example') : a.kind === 'graph' && !isPersonal(a.email));
/** Throws if this mailbox can't be opened with this account's sign-in, whatever Microsoft says. */
export function mayOpen(owner: Known, email: string, all: Known[], demo = false) {
  if (isShared(owner)) throw new Error('Choose your own account to open it with.');
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) throw new Error('Enter the whole address, such as info@contoso.com.');
  if (same(owner.email, email)) throw new Error('That’s your own mailbox, and it’s open already.');
  const had = all.find(a => same(a.email, email));
  if (had) throw new Error(isShared(had) ? `${had.email} is open already.` : `${had.email} is one of your own accounts, and it’s open already.`);
  if (!opensShared(owner, demo)) throw new Error('Shared mailboxes can only be opened with a work or school account from Microsoft 365.');
}

/** What is wrong, for the person who typed the address. */
async function why(e: unknown, http: GraphHttp): Promise<Error> {
  const who = http.mailbox!; if (!(e instanceof MailError)) return e as Error;
  if (e.kind === 'retry') return new Error('Microsoft 365 is busy. Try again in a moment.');
  if (!(e instanceof GraphError) || e.kind !== 'closed') return e;
  if (/InvalidUser|ResourceNotFound|NonExistentMailbox/i.test(e.code)) return new Error(`There’s no mailbox with the address ${who} in Microsoft 365. Check the spelling.`);
  if (/MailboxNot(Enabled|Supported)/i.test(e.code)) return new Error(`${who} doesn’t have a mailbox in Microsoft 365 that Outlookout can open.`);
  if (await http.get('/me/mailFolders/inbox?$select=id').then(() => true, () => false)) return new Error(`Only some folders of ${who} are shared with you. Ask your IT admin to give you Full Access to it.`);
  return new Error(`You don’t have access to ${who}. Check the address. If it’s right, ask your IT admin to give you Full Access to it. If that was done a moment ago, try again in a few minutes.`);
}

/** Opens the mailbox to see that it can be, and finds out its name and the address it writes from. */
export async function openShared(connect: (address: string) => GraphHttp, email: string): Promise<{ email: string; name: string }> {
  const http = connect(email);
  try { await http.open(); } catch (e) { throw await why(e, http); }
  // Someone can be let into a mailbox and still not look it up. Then it goes by its address.
  const card = await http.get(`/users/${encodeURIComponent(email)}?$select=displayName,mail`, { own: true, timeout: 10_000 }).catch(() => null) as { displayName?: string; mail?: string } | null;
  // Mailboxes can be opened by another address than the one on their mail, which has to be the one that replies come from.
  const real = card?.mail && !same(card.mail, email) && await connect(card.mail).open().then(() => true, () => false) ? card.mail : email;
  return { email: real, name: card?.displayName?.trim() || real };
}
