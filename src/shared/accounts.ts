import type { Account } from './types.ts';

/**
 * A mailbox opened with somebody's own sign-in, such as info@contoso.com. Other people work in it too, so it waits until it is
 * looked at: it isn't in All Inboxes or in the number of unread messages, new mail in it isn't announced, its flags and events
 * remind nobody, and the rules on this computer leave it alone. Whatever treats it differently asks here, or uses OWN in db.ts.
 */
export const isShared = (a: Pick<Account, 'config'> | undefined): boolean => Boolean(a?.config.sharedFrom);
/** Where contacts and tasks can be kept. Microsoft 365 gives out those of a shared mailbox to nobody. */
export const keepsPeople = <A extends Pick<Account, 'config'>>(accounts: A[]): A[] => accounts.filter(a => !isShared(a));
/** Whose calendar there is to see, and to write in. */
export const withCalendar = (accounts: Account[]) => accounts.filter(a => a.calendar !== 'none');
export const writableCalendars = (accounts: Account[]) => accounts.filter(a => !a.calendar);
