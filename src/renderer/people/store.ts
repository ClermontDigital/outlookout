import type { Contact, ContactInput } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { attempt, get as app, toast } from '../lib/store.ts';
import { createRows, createStore } from '../lib/rows.ts';
import { newEvent } from '../calendar/store.ts';

interface PeopleState {
  /** An account id, or null for everyone. */
  account: string | null;
  search: string; selected: number | null;
  /** The form being filled in, in place of the card. */
  editing: ContactInput | null;
}
export const people = createStore<PeopleState>({ account: null, search: '', selected: null, editing: null });
export const contacts = createRows<Contact>(() => call('contacts.list'));

export const nameOf = (c: Pick<Contact, 'name' | 'company' | 'emails'>) => c.name || c.company || c.emails[0] || 'No name';
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
export const byName = (a: Contact, b: Contact) => collator.compare(nameOf(a), nameOf(b)) || a.id - b.id;
export const LETTERS = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
/** The heading a contact is filed under: its first letter without accents, or # for anything else. */
export const letterOf = (c: Contact) => { const l = nameOf(c).normalize('NFD')[0]!.toUpperCase(); return /[A-Z]/.test(l) ? l : '#'; };
export function matches(c: Contact, words: string[]) {
  const text = [c.name, c.company, c.title, ...c.emails, ...c.phones.map(p => `${p.number} ${p.number.replace(/\D/g, '')}`)].join(' ').toLowerCase();
  return words.every(w => text.includes(w));
}

/** Leaving a half-filled form asks first. */
export async function leaveForm(): Promise<boolean> {
  const { editing } = people.get();
  if (!editing) return true;
  const original = editing.id ? contacts.get().items.find(c => c.id === editing.id) : null;
  const changed = form.dirty;
  if (changed && !await attempt(call('host.confirm', { message: 'Discard your changes?', detail: `The changes to ${original ? nameOf(original) : 'this new contact'} haven’t been saved.`, ok: 'Discard', cancel: 'Keep editing', danger: true }))) return false;
  form.dirty = false;
  people.set({ editing: null });
  return true;
}
/** Set by the form while it holds changes nobody has saved. */
export const form = { dirty: false };

export async function select(id: number | null) { if (id !== people.get().selected && await leaveForm()) people.set({ selected: id }); }
export async function newContact() {
  const account = app().accounts.find(a => a.id === people.get().account) ?? app().accounts[0];
  if (!account) { toast('Add an account first, so there is somewhere to keep the contact.', { error: true }); return; }
  if (await leaveForm()) people.set({ editing: { accountId: account.id, name: '', company: '', title: '', emails: [''], phones: [{ label: 'Mobile', number: '' }], address: '', notes: '' } });
}
export const editContact = (c: Contact) => people.set({ selected: c.id, editing: { ...c, emails: c.emails.length ? c.emails : [''], phones: c.phones.length ? c.phones : [{ label: 'Mobile', number: '' }] } });
export async function removeContact(c: Contact) {
  if (!await contacts.remove(c.id, () => call('contacts.delete', c.id))) return;
  if (people.get().selected === c.id) people.set({ selected: null, editing: null });
  const { id: _, ...input } = c;
  toast(`Deleted ${nameOf(c)}`, { action: { label: 'Undo', run: () => void contacts.save({ ...c, id: 0 }, () => call('contacts.save', input)).then(saved => { if (saved) people.set({ selected: saved.id }); }) } });
}
export const email = (c: Contact, address = c.emails[0]) => { if (address) void attempt(call('host.compose', { mode: 'new', to: [{ name: c.name, address }] })); };
export const meet = (c: Contact) => { if (c.emails[0]) newEvent({ attendees: [{ name: c.name, address: c.emails[0], response: 'none' }] }); };
