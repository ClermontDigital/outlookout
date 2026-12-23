import { useEffect, useMemo, useState } from 'react';
import type { Address, ContactInput, DirectoryPerson } from '../../shared/types.ts';
import { enough, fits } from '../../shared/people.ts';
import { misleads, readable, same } from '../compose/addresses.ts';
import { call } from '../lib/api.ts';
import { newest } from '../lib/newest.ts';
import type { MenuItem } from '../lib/ui.tsx';

/** Someone who may be meant. members: everyone in it, for a group. about: title and department, for someone from the directory. */
export type Found = Address & { members?: Address[]; about?: string };
const PAUSE = 220, NOBODY: DirectoryPerson[] = [];
export const GAL = 'Global Address List';
export const aboutOf = (p: DirectoryPerson) => [p.title, p.department].filter(Boolean).join(', ');
const found = (p: DirectoryPerson): Found => ({ name: p.name, address: p.address, about: aboutOf(p) });
export const absent = (from: Found[], here: Address[]) => from.filter((a, i) => !here.some(b => same(a, b)) && from.findIndex(b => same(a, b)) === i);

/** People in the organisation's directory who fit what is typed. Those already there stay where they are when more come, so nothing moves under the mouse. */
export function useDirectory(typed: string, accountId?: string): { people: DirectoryPerson[]; /** The answer to what is typed now isn't there yet. */ looking: boolean } {
  const q = typed.trim().replace(/\s+/g, ' '), place = accountId ?? '';
  const [got, setGot] = useState({ q: '', place: '', people: NOBODY });
  const [line] = useState(() => newest(([q, account]: [string, string]) => call('directory.search', q, account || undefined), ([q, place], people) => setGot(was => {
    const stay = was.place === place && was.q && q.startsWith(was.q) ? was.people.filter(p => fits(p, q) !== null) : [];
    return { q, place, people: [...stay, ...people.filter(p => !stay.some(s => same(s, p)))] };
  }), ([q, place]) => setGot(was => ({ q, place, people: was.place === place && was.q && q.startsWith(was.q) ? was.people.filter(p => fits(p, q) !== null) : NOBODY }))));
  useEffect(() => {
    if (!enough(q)) { line.stop(); return; }
    const timer = setTimeout(() => line.ask([q, place]), PAUSE); return () => clearTimeout(timer);
  }, [q, place, line]);
  useEffect(() => () => line.stop(), [line]);
  const people = useMemo(() => !enough(q) || got.place !== place || !got.q ? NOBODY : got.q === q ? got.people : q.startsWith(got.q) ? got.people.filter(p => fits(p, q) !== null) : NOBODY, [q, place, got]);
  return { people, looking: enough(q) && (got.q !== q || got.place !== place) };
}
/** The same as suggestions, without those who are there already. */
export function useColleagues(typed: string, here: Address[], most: number): Found[] {
  const { people } = useDirectory(typed); return people.length ? absent(people.map(found), here).slice(0, most) : [];
}
/** What the directory says about someone, once it has. null: nothing. */
export function usePerson(address: string): DirectoryPerson | null {
  const [got, setGot] = useState<{ address: string; person: DirectoryPerson | null }>({ address: '', person: null });
  useEffect(() => { let live = true; if (address) void call('directory.person', address).then(person => { if (live) setGot({ address, person }); }, () => {}); return () => { live = false; }; }, [address]);
  return got.address === address ? got.person : null;
}

/** Look-ups of names that are still on their way in this window. */
const underway = new Set<Promise<unknown>>();
export const lookingUp = () => underway.size ? Promise.allSettled([...underway]) : null;
/**
 * Outlook's Check Names: who is meant by a name without an address. The contacts and recent addresses come first, and the directory is only
 * asked when they don't have exactly one, which `more` is told, with those there are so far.
 */
export function checkName(name: string, more: (near: Found[]) => void = () => {}): Promise<Found[]> {
  const typed = name.replace(/^["']+|["']+$/g, ''), job = (async () => {
    const near = await call('contacts.suggest', typed); if (near.length === 1) return near;
    more(near);
    const people = enough(typed) ? await call('directory.search', typed).catch(() => NOBODY) : NOBODY;
    return [...near, ...absent(people.map(found), near)];
  })();
  underway.add(job); void job.finally(() => underway.delete(job)).catch(() => {});
  return job;
}
/** One is who was meant; with several, somebody has to choose. A name that shows another address than its own is never taken without asking. */
export const isSure = (found: Found[]) => found.length === 1 && !misleads(found[0]!);
/** Who it could be, to choose from. */
export const choices = (several: Found[], choose: (a: Found) => void, search?: () => void): MenuItem[] => [
  ...several.slice(0, 12).map(a => ({ label: readable(a.name) || a.address, icon: 'person', note: <Who a={a} />, run: () => choose(a) })),
  ...search ? ['separator' as const, { label: 'Search the address book…', icon: 'book_contacts', run: search }] : [],
];

/** Second line of a suggestion. A long title gives way to the address, which says who it really is. */
export const Who = ({ a }: { a: Found }) => <span className="who-line">{a.about && <><span>{a.about}</span><i>·</i></>}<span>{a.address}</span></span>;
/** What to keep of someone from the directory. Contacts have no place of their own for a department and an office. */
export const asContact = (p: DirectoryPerson, accountId = p.accountId): ContactInput => ({ accountId, name: p.name, company: p.company, title: p.title, emails: [p.address], phones: p.phones, address: '', notes: [p.department && `Department: ${p.department}`, p.office && `Office: ${p.office}`].filter(Boolean).join('\n') });
