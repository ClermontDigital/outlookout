import type { Account } from './types.ts';

/**
 * A mailbox opened with somebody's own sign-in, such as info@contoso.com. Other people work in it too, so it waits until it is
 * looked at: it isn't in All Inboxes or in the number of unread messages, new mail in it isn't announced, its flags aren't on
 * anybody's to-do list, its events remind nobody, and the rules on this computer leave it alone. A reminder that somebody sets
 * here on a message in it is theirs, and does come. Whatever treats it differently asks here, or uses OWN in db.ts.
 */
export const isShared = (a: Pick<Account, 'config'> | undefined): boolean => Boolean(a?.config.sharedFrom);
/** The person's own. Contacts and tasks can only be kept in these: Microsoft 365 gives out those of a shared mailbox to nobody. */
export const ownAccounts = <A extends Pick<Account, 'config'>>(accounts: A[]): A[] => accounts.filter(a => !isShared(a));
/** Whose calendar there is to see, and to write in. */
export const withCalendar = (accounts: Account[]) => accounts.filter(a => a.calendar !== 'none');
export const writableCalendars = (accounts: Account[]) => accounts.filter(a => !a.calendar);

const PERSONAL = /@(outlook|hotmail|live|msn|passport)\.[a-z]{2,3}(\.[a-z]{2})?$/i;
/** An address of Microsoft's own mail service for private people: no organisation, no shared mailboxes. */
export const isPersonal = (email: string) => PERSONAL.test(email);
/** Whether this account's sign-in can open shared mailboxes: only organisations have those. In the sample, that's the office. */
export const opensShared = (a: Pick<Account, 'kind' | 'email' | 'config'>): boolean => !isShared(a) && (a.kind === 'graph' ? !isPersonal(a.email) : a.kind === 'local' && a.email.endsWith('@harrowfinch.example'));
/** What an account goes by in lists: its address, as two of them can share a person's name. A shared mailbox has a name of its own. */
export const accountName = (a: Pick<Account, 'name' | 'email' | 'config'>) => isShared(a) ? a.name : a.email || a.name;
/** The name on mail that goes out. */
export const senderName = (a: Pick<Account, 'name' | 'config'>) => a.config.sharedName || a.name;
