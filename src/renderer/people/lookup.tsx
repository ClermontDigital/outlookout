import { useEffect, useMemo, useRef, useState } from 'react';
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
  const [line] = useState(() => newest(([q, account]: [string, string]) => call('directory.search', q, account || undefined), ([q, place], { people }) => setGot(was => {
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
const rowOf = (a: Found) => a.members ? `group ${a.name}` : a.address;
/**
 * The list below a box where people are typed: one's own people as `own` finds them, then the directory. What is highlighted is a person and not a row, so
 * it stays with them when others come and go. sure: the list answers what is in the box now. Until it does, whoever is highlighted belongs to an earlier text.
 */
export function useSuggestions(text: string, here: Address[], most: (own: number) => number, own: (q: string) => Promise<Found[]>, wait: number) {
  const q = text.trim(), ask = useRef(own); ask.current = own;
  const [near, setNear] = useState({ q: '', rows: [] as Found[] }), [mark, setMark] = useState(''), [closed, setClosed] = useState(false), chosen = useRef(false);
  useEffect(() => {
    chosen.current = false; setClosed(false);
    if (!q || q.includes('<')) { setNear({ q: '', rows: [] }); setMark(''); return; }
    let live = true;
    const timer = setTimeout(() => void ask.current(q).catch(() => []).then(rows => { if (!live) return; setNear({ q, rows }); if (!chosen.current) setMark(rows[0] ? rowOf(rows[0]) : ''); }), wait);
    return () => { live = false; clearTimeout(timer); };
  }, [q, wait]);
  const rows = near.rows.filter(a => a.members || !here.some(b => same(a, b))), more = useColleagues(closed || q.includes('<') ? '' : text, [...rows, ...here], most(rows.length));
  // One's own come first and at once, so the directory waits for them. Nobody in there is highlighted until somebody goes to them.
  const found = closed || !q || !near.q ? [] : [...rows, ...more], sure = near.q === q, i = found.findIndex(a => rowOf(a) === mark), at = i >= 0 && (sure || chosen.current || fits(found[i]!, q) !== null) ? i : -1;
  return { found, own: closed ? 0 : rows.length, at, sure, chosen, /** With the arrow keys. */ go: (n: number) => { chosen.current = true; setMark(rowOf(found[n]!)); }, over: (a: Found) => setMark(rowOf(a)), close: () => setClosed(true) };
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
export const track = <T,>(job: Promise<T>): Promise<T> => { underway.add(job); void job.finally(() => underway.delete(job)).catch(() => {}); return job; };

/** A name written out in full, to compare with another. "Brown, Dan" is Dan Brown. */
const inFull = (name: string) => { const n = readable(name).normalize('NFC').toLowerCase().replace(/\s+/g, ' '), m = /^([^,]+), ?([^,]+)$/.exec(n); return m ? `${m[2]} ${m[1]}`.trim() : n; };
/** who: everybody it can be. sure: the first of them is meant, as the name was typed in full ('full') or fits nobody else ('part'). null: somebody has to choose, or there is nobody. */
export interface Checked { who: Found[]; sure: 'full' | 'part' | null }
const FULL_LIST = 12;
/**
 * Outlook's Check Names: who is meant by a name without an address. The contacts and recent addresses come first, and only someone in there with exactly
 * this name keeps the directory from being asked. Before that, `more` is told who there is so far. When not everybody could be asked, nobody is sure:
 * there may be another. Nor is a name that shows a different address than its own.
 */
export async function checkName(name: string, more: (near: Found[]) => void = () => {}): Promise<Checked> {
  const typed = name.replace(/^["']+|["']+$/g, '').replace(/\s+/g, ' ').trim(), named = (a: Found) => inFull(a.name) === inFull(typed);
  const pick = (all: Found[], complete: boolean): Checked => {
    const exact = all.filter(named), who = [...exact, ...all.filter(a => !exact.includes(a))], one = exact.length === 1 || all.length === 1;
    return { who, sure: complete && one && !misleads(who[0]!) ? exact.length ? 'full' : 'part' : null };
  };
  const near: Found[] = await call('contacts.suggest', typed), mine = pick(near, near.length < FULL_LIST);
  if (mine.sure === 'full') return mine;
  more(near);
  const { people, complete } = enough(typed) ? await call('directory.search', typed).catch(() => ({ people: NOBODY, complete: false })) : { people: NOBODY, complete: true };
  return pick([...near, ...absent(people.map(found), near)], complete && near.length < FULL_LIST);
}

export interface Guess { typed: string; at: number }
/** Somebody who was only filled in as the message went off, or a moment before, hasn't been seen by whoever is sending it. */
const SEEN = 1500;
export const unseen = (g: Guess | undefined, since: number) => !!g && g.at > since - SEEN;
interface Open { /** Names several people have. */ several: string[]; /** Names with one person who fits, which isn't enough. */ unclear: string[]; /** What nobody was found for. */ unknown: string[]; guessed: (Address & { guess?: Guess })[] }
/** What has to be put right about the people before something can go to them, in words. '' when it can go. */
export function openQuestions(o: Open, then: string, address = 'complete email address'): string {
  const names = (all: string[]) => `${all.slice(0, 3).map(n => `“${readable(n)}”`).join(', ')}${all.length > 3 ? ` and ${all.length - 3} more` : ''}`, many = (n: number, one: string, more: string) => n > 1 ? more : one;
  const all = [
    o.unknown.length && `${names(o.unknown)} ${many(o.unknown.length, `isn’t ${/^[aeiou]/.test(address) ? 'an' : 'a'} ${address}`, `aren’t ${address}es`)}. Fix or remove ${many(o.unknown.length, 'it', 'them')}`,
    o.several.length && `Several people match ${names(o.several)}. Click the name to choose who you mean`,
    o.unclear.length && `It isn’t certain who ${names(o.unclear)} ${many(o.unclear.length, 'is', 'are')}. Click the name to choose who you mean`,
    o.guessed.length && `${o.guessed.slice(0, 3).map(a => `“${readable(a.guess!.typed)}” was filled in as ${readable(a.name) || a.address}${a.name ? ` <${a.address}>` : ''}`).join(', ')}${o.guessed.length > 3 ? ` and ${o.guessed.length - 3} more were filled in` : ''}. Check that this is who you mean`,
  ].filter(Boolean);
  return all.length ? `${all.join('. ')}, ${then}` : '';
}
/** What a name says about itself that isn't settled yet. */
export const doubt = (typed: string, choices: number) => choices > 1 ? `Several people match “${typed}”. Click to choose who you mean.` : `It isn’t certain who “${typed}” is. Click to choose who you mean.`;
/** Who it could be, to choose from. */
export const choices = (several: Found[], choose: (a: Found) => void, search?: () => void): MenuItem[] => [
  ...several.slice(0, 12).map(a => ({ label: readable(a.name) || a.address, icon: 'person', note: <Who a={a} />, run: () => choose(a) })),
  ...search ? ['separator' as const, { label: 'Search the address book…', icon: 'book_contacts', run: search }] : [],
];

/** Second line of a suggestion. A long title gives way to the address, which says who it really is. */
export const Who = ({ a }: { a: Found }) => <span className="who-line">{a.about && <><span>{a.about}</span><i>·</i></>}<span>{a.address}</span></span>;
/** What to keep of someone from the directory. Contacts have no place of their own for a department and an office. */
export const asContact = (p: DirectoryPerson, accountId = p.accountId): ContactInput => ({ accountId, name: p.name, company: p.company, title: p.title, emails: [p.address], phones: p.phones, address: '', notes: [p.department && `Department: ${p.department}`, p.office && `Office: ${p.office}`].filter(Boolean).join('\n') });
