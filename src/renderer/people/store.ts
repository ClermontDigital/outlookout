import { ownAccounts } from '../../shared/accounts.ts';
import type { Address, Contact, ContactGroup, ContactInput } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { attempt, get as app, toast } from '../lib/store.ts';
import { createRows, createStore } from '../lib/rows.ts';
import { newEvent } from '../calendar/store.ts';

/** A row in the list. Groups are among the people; what a group has instead of an account is GROUPS. */
export type Person = Contact & { members?: Address[] };
export type Group = Person & { members: Address[] };
export const GROUPS = 'groups';
/** Its number is below zero, to keep it apart from the contacts. */
export const asPerson = (g: ContactGroup): Group => ({ id: -g.id, accountId: GROUPS, name: g.name, company: '', title: '', emails: g.members.map(m => m.address), phones: [], address: '', notes: '', members: g.members });
interface PeopleState {
  /** An account id, GROUPS, or null for everyone. */
  account: string | null;
  search: string; selected: number | null;
  /** The form being filled in, in place of the card. */
  editing: ContactInput & { members?: Address[] } | null;
}
export const people = createStore<PeopleState>({ account: null, search: '', selected: null, editing: null });
export const contacts = createRows<Person>(async () => { const [people, groups] = await Promise.all([call('contacts.list'), call('groups.list')]); return [...people, ...groups.map(asPerson)]; },
  (from, to) => { if (people.get().selected === from) people.set({ selected: to }); });

export const nameOf = (c: Pick<Contact, 'name' | 'company' | 'emails'>) => c.name || c.company || c.emails[0] || 'No name';
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
export const byName = (a: Contact, b: Contact) => collator.compare(nameOf(a), nameOf(b)) || a.id - b.id;
export const LETTERS = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
/** The heading a contact is filed under: its first letter without accents, or # for anything else. */
export const letterOf = (c: Contact) => { const l = nameOf(c).normalize('NFD')[0]!.toUpperCase(); return /[A-Z]/.test(l) ? l : '#'; };
export function matches(c: Person, words: string[]) {
  const text = [c.name, ...c.members?.map(m => m.name) ?? [], c.company, c.title, ...c.emails, ...c.phones.map(p => `${p.number} ${p.number.replace(/\D/g, '')}`)].join(' ').toLowerCase();
  return words.every(w => text.includes(w));
}

/** Leaving a half-filled form asks first. */
export async function leaveForm(): Promise<boolean> {
  const { editing } = people.get();
  if (!editing) return true;
  const original = editing.id ? contacts.get().items.find(c => c.id === editing.id) : null;
  const changed = form.dirty;
  if (changed && !await attempt(call('host.confirm', { message: 'Discard your changes?', detail: `The changes to ${original ? nameOf(original) : editing.members ? 'this new group' : 'this new contact'} haven’t been saved.`, ok: 'Discard', cancel: 'Keep editing', danger: true }))) return false;
  form.dirty = false;
  people.set({ editing: null });
  return true;
}
/** Set by the form while it holds changes nobody has saved. */
export const form = { dirty: false };

export async function select(id: number | null) { if (id !== people.get().selected && await leaveForm()) people.set({ selected: id }); }
export async function newContact() {
  const all = ownAccounts(app().accounts), account = all.find(a => a.id === people.get().account) ?? all[0];
  if (!account) { toast('Add an account first, so there is somewhere to keep the contact.', { error: true }); return; }
  if (await leaveForm()) people.set({ editing: { accountId: account.id, name: '', company: '', title: '', emails: [''], phones: [{ label: 'Mobile', number: '' }], address: '', notes: '' } });
}
export async function newGroup(members: Address[] = []) { if (await leaveForm()) people.set({ editing: { accountId: GROUPS, name: '', company: '', title: '', emails: [], phones: [], address: '', notes: '', members } }); }
export async function editContact(asked: Person) {
  const before = people.get().editing, c = await contacts.known(asked); if (!c || people.get().editing !== before) return;
  people.set({ selected: c.id, editing: { ...c, emails: c.emails.length ? c.emails : [''], phones: c.phones.length ? c.phones : [{ label: 'Mobile', number: '' }] } });
}
export async function removeContact(c: Person) {
  let gone = c.id;
  if (!await contacts.remove(c.id, id => { gone = id; return c.members ? call('groups.delete', -id) : call('contacts.delete', id); })) return;
  // A form that was opened meanwhile, for someone else, stays.
  const { selected, editing } = people.get();
  if (selected === gone) people.set({ selected: null, editing: editing?.id === gone ? null : editing });
  const { id: _, ...input } = c;
  toast(`Deleted ${nameOf(c)}`, { action: { label: 'Undo', run: () => {
    const was = people.get().selected;
    void contacts.save({ ...c, id: 0 }, () => c.members ? call('groups.save', { id: -gone, name: c.name, members: c.members }).then(asPerson) : call('contacts.save', input)).then(saved => { if (saved && people.get().selected === was) people.set({ selected: saved.id }); });
  } } });
}
export const email = (c: Person, address = c.emails[0]) => { if (address) void attempt(call('host.compose', { mode: 'new', to: c.members ?? [{ name: c.name, address }] })); };
export const meet = (c: Person) => { if (c.emails[0]) newEvent({ attendees: (c.members ?? [{ name: c.name, address: c.emails[0] }]).map(m => ({ ...m, response: 'none' })) }); };
