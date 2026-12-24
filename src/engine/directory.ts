import { isShared } from '../shared/accounts.ts';
import { bestFirst, domainOf, enough, fits, wordsOf } from '../shared/people.ts';
import type { Account, DirectoryPerson } from '../shared/types.ts';
import { MailError } from './provider.ts';
import { GraphError, type GraphHttp } from './sync/graph-http.ts';

const FRESH = 10 * 60_000, SHORTLY = 15_000, PATIENCE = 8000, MOST = 100, EVERYONE = 300, KEPT = 100;
const BASIC = ['id', 'displayName', 'mail', 'userPrincipalName'], MORE = ['jobTitle', 'department', 'officeLocation', 'companyName', 'businessPhones', 'mobilePhone'];

/** Signs nobody sees, or that turn the text after them around. Two that join letters in Persian and Hindi, and those that pick the shape of a character, belong in names. */
const HIDDEN = /[\p{DI}--[\u200C\u200D\uFE00-\uFE0F\u{E0100}-\u{E01EF}]]/gv;
/** The directory is other people's text: one line of it, without anything that turns it around or hides in it, and not endless. */
const tidy = (v: unknown, most = 200) => { if (typeof v !== 'string') return ''; const s = v.replace(/[\p{Cc}\p{Zl}\p{Zp}\u2800]/gu, ' ').replace(HIDDEN, '').replace(/\s+/g, ' ').trim(); return s.length > most ? [...s].slice(0, most).join('').trim() : s; };
/** In an address nothing may be hidden at all, nor stand for another sign. */
const isAddress = (s: string) => /^[^\s@<>(),;:"[\]\\]{1,64}@[^\s@<>(),;:"[\]\\]{1,255}$/u.test(s) && tidy(s, 400) === s && !/\p{DI}/u.test(s) && s.normalize('NFKC') === s;
/** Only A to Z are the same as a to z. Some other signs turn into them too, and would make one address pass for another. */
const low = (s: string) => s.replace(/[A-Z]/g, c => c.toLowerCase()), same = (a: string, b: string) => low(a) === low(b);
const inTime = <T>(job: Promise<T>): Promise<T> => { let t!: NodeJS.Timeout; return Promise.race([job, new Promise<never>((_, no) => { t = setTimeout(() => no(new MailError('retry', 'Microsoft 365 is taking too long to answer. Try again in a moment.')), PATIENCE); })]).finally(() => clearTimeout(t)); };

/**
 * What to ask for. Names are matched word by word, so that any part of a name in any order finds someone. What is typed is cut into plain
 * words here, so none of it can be taken for part of the question. null: there is nothing in it to look for.
 * https://learn.microsoft.com/graph/search-query-parameter
 */
export function question(typed: string): string | null {
  const clause = (field: string, text: string) => `"${field}:${text.replace(/["\\]/g, '\\$&')}"`;
  // Addresses there have no accents in them. A "&" makes a search fail at Microsoft, even when it's written as it should be, and "#" is said to.
  const address = /^[!"$%'-~]{1,120}$/.test(typed) ? `${clause('mail', typed)} OR ${clause('userPrincipalName', typed)}` : null;
  if (typed.includes('@')) return address;
  let name = '';
  for (const w of wordsOf(typed).map(w => [...w].slice(0, 30).join(''))) {
    const next = `${name && `${name} AND `}(${['displayName', 'givenName', 'surname'].map(f => clause(f, w)).join(' OR ')})`;
    if (encodeURIComponent(next).length > 1200) break; // an address of more than 2,048 letters is refused
    name = next;
  }
  return !name ? null : address ? `(${name}) OR ${address}` : name;
}

/** The organisation doesn't let anybody look people up here. */
class Refused extends MailError { constructor() { super('rejected', 'Your organisation doesn\'t let Outlookout look people up. Ask your IT admin.'); } }
const rejected = (e: unknown, ...status: number[]) => e instanceof GraphError && e.kind === 'rejected' && status.includes(e.status);

interface Options {
  accounts: () => Omit<Account, 'status'>[];
  /** Whether the person, or their administrator, has allowed it. */
  can: (accountId: string) => Promise<'yes' | 'ask' | 'no'>;
  graph: (accountId: string) => GraphHttp;
}
/** away: it can't be reached just now, so whoever is in there isn't known. */
type State = 'yes' | 'no' | 'away';
/** complete: false when there may be more people than these, because there are too many or somebody couldn't be asked. */
export interface Answer { people: DirectoryPerson[]; complete: boolean }
interface Entries extends Array<Entry> { more?: boolean }
interface Entry { person: DirectoryPerson; /** What they sign in with, which is often another address of theirs. */ login: string }

/** Everyone in the organisation, as Microsoft 365 knows them. Kept in memory for a few minutes and never on disk. */
export class Directory {
  private o: Options;
  private answers = new Map<string, { until: number; entries: Promise<Entries> }>();
  /** Whether to ask an account's directory at all, and until when that holds. again: from when on somebody who chose it is worth another try. */
  private open = new Map<string, { until: number; again: number; state: Promise<State>; is?: State; why: MailError }>();
  /** Accounts whose sign-in is only told names and addresses. */
  private basic = new Set<string>();
  private invented: { domain: string; people: Omit<DirectoryPerson, 'accountId'>[] } | null = null;
  constructor(o: Options) { this.o = o; }

  /** For the sample mailbox, which has no server. */
  invent(domain: string, people: Omit<DirectoryPerson, 'accountId'>[]) { this.invented = { domain, people }; }
  isInvented(id: string) { const a = this.o.accounts().find(a => a.id === id); return a?.kind === 'local' && !isShared(a) && a.email !== '' && domainOf(a.email) === this.invented?.domain; }
  /** It turned out to be allowed by now. */
  allowed(id: string) { const o = this.open.get(id); if (o?.is === 'no' && !(o.why instanceof Refused)) this.open.delete(id); }
  /** Somebody signed in again, allowed more, or removed the account. */
  forget(id: string) { this.open.delete(id); this.basic.delete(id); for (const k of this.answers.keys()) if (k.startsWith(`${id} `)) this.answers.delete(k); }

  /** With an account, it says why when it can't. Without, whoever is typing isn't bothered with that. */
  async search(text: string, accountId?: string): Promise<Answer> {
    const typed = text.normalize('NFC').trim().replace(/\s+/g, ' ');
    if (accountId === undefined) { if (!enough(typed)) return { people: [], complete: true }; const r = await this.quietly(id => this.find(id, typed)); return { people: this.once(r.entries, typed), complete: r.complete }; }
    if (!this.has(accountId)) throw new MailError('rejected', 'This account has no address list to search.');
    if (await this.state(accountId) === 'no') { const o = this.open.get(accountId)!; if (o.again > Date.now()) throw o.why; }
    const entries = await this.find(accountId, enough(typed) ? typed : '').catch(e => { if (e instanceof Refused) this.rest(accountId, e); throw e; }), found = this.once(entries, typed);
    this.set(accountId, FRESH, 'yes');
    return { people: enough(typed) || !typed ? found : found.filter(p => fits(p, typed) !== null), complete: !entries.more && (enough(typed) || !typed) };
  }
  async person(address: string): Promise<DirectoryPerson | null> {
    const a = low(address.trim()); if (!isAddress(a) || !/^[!-~]+$/.test(a)) return null;
    const { entries } = await this.quietly(id => this.at(id, a));
    // Microsoft's idea of the same address is looser than ours, so it is looked at again here.
    return (entries.find(e => same(e.person.address, a)) ?? entries.find(e => same(e.login, a)))?.person ?? null;
  }

  private has(id: string) { const a = this.o.accounts().find(a => a.id === id); return !!a && (this.isInvented(id) || a.kind === 'graph' && !isShared(a)); }
  private once(entries: Entry[], typed: string) { const people = [...new Map(entries.map(e => [low(e.person.address), e.person])).values()]; return typed ? bestFirst(people, typed) : people; }

  /** Asks every organisation there is an account for, each once. One that can't be reached or isn't allowed is left alone for a while, without a word; only that the first may know more people is told. */
  private async quietly(ask: (id: string) => Promise<Entries>): Promise<{ entries: Entry[]; complete: boolean }> {
    const all = this.o.accounts().filter(a => this.has(a.id)), states = await Promise.all(all.map(a => this.state(a.id))), by = Map.groupBy(all.map((a, i) => ({ id: a.id, domain: domainOf(a.email), state: states[i]! })), a => a.domain);
    let complete = true;
    const answers = await Promise.all([...by.values()].map(async same => {
      const able = same.find(a => a.state === 'yes');
      if (!able) { if (same.some(a => a.state === 'away')) complete = false; return []; }
      try { const r = await ask(able.id); if (r.more) complete = false; return r; }
      catch (e) { if (!(e instanceof Refused)) complete = false; this.rest(able.id, e); return []; }
    }));
    return { entries: answers.flat(), complete };
  }
  private set(id: string, ms: number, state: State | Promise<State>, why = new Refused(), again = ms) { const now = Date.now(), next = { until: now + ms, again: now + again, state: Promise.resolve(state), why } as { until: number; again: number; state: Promise<State>; is?: State; why: MailError }; void next.state.then(is => { next.is = is; }); this.open.set(id, next); return next; }
  private state(id: string): Promise<State> {
    const now = this.open.get(id); if (now && now.until > Date.now()) return now.state;
    if (this.isInvented(id)) return this.set(id, FRESH, 'yes').state;
    const next = this.set(id, FRESH, inTime(this.o.can(id)).then((r): State => r === 'yes' ? 'yes' : 'no', () => { next.until = Date.now() + SHORTLY; return 'away'; }), new MailError('rejected', 'Looking people up has to be allowed first. Open the Address Book to do that.'));
    return next.state;
  }
  /** A question Microsoft didn't understand says nothing about the next one. */
  private rest(id: string, e: unknown) { if (e instanceof Refused) this.set(id, FRESH, 'no', e, SHORTLY); else if (!rejected(e, 400)) this.set(id, e instanceof MailError && (e.kind === 'offline' || e.kind === 'retry') ? SHORTLY : FRESH, 'away'); }

  /** Nothing typed: the first of everyone, by name. */
  private find(id: string, typed: string): Promise<Entries> {
    if (this.isInvented(id)) return Promise.resolve(this.samples(id).filter(e => !typed || fits(e.person, typed) !== null));
    const q = typed && question(typed); if (q === null) return Promise.resolve([]);
    return this.ask(id, `/users?${q && `$search=${encodeURIComponent(q)}&`}$orderby=displayName&$top=${q ? MOST : EVERYONE}&$count=true`);
  }
  private at(id: string, address: string): Promise<Entries> {
    if (this.isInvented(id)) return Promise.resolve(this.samples(id));
    const a = `'${address.replace(/'/g, "''")}'`;
    return this.ask(id, `/users?$filter=${encodeURIComponent(`mail eq ${a} or userPrincipalName eq ${a}`)}&$top=5&$count=true`);
  }
  private samples(accountId: string): Entry[] { return this.invented!.people.map(p => ({ person: { ...p, accountId }, login: p.address })).sort((a, b) => a.person.name.localeCompare(b.person.name)); }

  /** The same question is asked once, however many windows want to know. */
  private ask(id: string, url: string): Promise<Entries> {
    const key = `${id} ${url}`, had = this.answers.get(key); if (had && had.until > Date.now()) return had.entries;
    const mine = { until: Date.now() + FRESH, entries: inTime(this.fetch(id, url)) };
    this.answers.delete(key); this.answers.set(key, mine);
    if (this.answers.size > KEPT) this.answers.delete(this.answers.keys().next().value!);
    mine.entries.catch(() => { if (this.answers.get(key) === mine) this.answers.delete(key); });
    return mine.entries;
  }
  private async fetch(id: string, url: string): Promise<Entries> {
    const http = this.o.graph(id), get = (fields: string[]) => http.get<{ value?: unknown[]; '@odata.nextLink'?: string }>(`${url}&$select=${fields.join(',')}`, { headers: { ConsistencyLevel: 'eventual' }, timeout: PATIENCE });
    const ask = (fields: string[]) => get(fields).catch(e => { throw rejected(e, 403) ? new Refused() : e; });
    let r: { value?: unknown[]; '@odata.nextLink'?: string };
    // This permission is for a "basic profile", which has no titles or phone numbers in it. Whether asking for them leaves them out or is refused isn't documented.
    if (this.basic.has(id)) r = await ask(BASIC);
    else try { r = await get([...BASIC, ...MORE]); } catch (e) { if (!rejected(e, 400, 403)) throw e; r = await ask(BASIC); this.basic.add(id); }
    const all = Array.isArray(r?.value) ? r.value : [];
    return Object.assign(all.flatMap(u => entry(id, u as Record<string, unknown>)), { more: !!r?.['@odata.nextLink'] || all.length >= (url.includes('$search') ? MOST : EVERYONE) });
  }
}

/** Leaves out whoever can't be written to, and guests from elsewhere, whom Outlook doesn't list either. */
function entry(accountId: string, u: Record<string, unknown>): Entry[] {
  const address = typeof u?.mail === 'string' ? u.mail.trim() : '', login = tidy(u?.userPrincipalName, 400);
  if (!isAddress(address) || /#EXT#/i.test(login)) return [];
  const phones = [...(Array.isArray(u.businessPhones) ? u.businessPhones : []).map(n => ({ label: 'Work', number: tidy(n, 60) })), { label: 'Mobile', number: tidy(u.mobilePhone, 60) }].filter(p => p.number).slice(0, 6);
  return [{ login, person: { accountId, id: tidy(u.id), name: tidy(u.displayName) || address, address, title: tidy(u.jobTitle), department: tidy(u.department), office: tidy(u.officeLocation), company: tidy(u.companyName), phones } }];
}
