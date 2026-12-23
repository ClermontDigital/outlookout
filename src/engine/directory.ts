import { isShared } from '../shared/accounts.ts';
import { bestFirst, domainOf, enough, fits, wordsOf } from '../shared/people.ts';
import type { Account, DirectoryPerson } from '../shared/types.ts';
import { MailError } from './provider.ts';
import { GraphError, type GraphHttp } from './sync/graph-http.ts';

const FRESH = 10 * 60_000, SHORTLY = 15_000, PATIENCE = 8000, MOST = 100, EVERYONE = 300, KEPT = 100;
const BASIC = ['id', 'displayName', 'mail', 'userPrincipalName'], MORE = ['jobTitle', 'department', 'officeLocation', 'companyName', 'businessPhones', 'mobilePhone'];

/** The directory is other people's text: one line of it, without anything that turns it around or hides in it, and not endless. */
const tidy = (v: unknown, most = 200) => { if (typeof v !== 'string') return ''; const s = v.replace(/[\p{Cc}\p{Zl}\p{Zp}\u200B\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/gu, ' ').replace(/\s+/g, ' ').trim(); return s.length > most ? [...s].slice(0, most).join('').trim() : s; };
const isAddress = (s: string) => /^[^\s@<>(),;:"[\]\\]{1,64}@[^\s@<>(),;:"[\]\\]{1,255}$/u.test(s) && tidy(s, 400) === s;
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
  // Addresses there have no accents in them. A "&" makes a search fail at Microsoft, even when it's written as it should be.
  const address = /^[!-%'-~]{1,120}$/.test(typed) ? `${clause('mail', typed)} OR ${clause('userPrincipalName', typed)}` : null;
  if (typed.includes('@')) return address;
  let name = '';
  for (const w of wordsOf(typed).map(w => [...w].slice(0, 30).join(''))) {
    const next = `${name && `${name} AND `}(${['displayName', 'givenName', 'surname'].map(f => clause(f, w)).join(' OR ')})`;
    if (encodeURIComponent(next).length > 1200) break; // an address of more than 2,048 letters is refused
    name = next;
  }
  return !name ? null : address ? `(${name}) OR ${address}` : name;
}

const refused = (e: unknown) => e instanceof GraphError && e.kind === 'rejected' && (e.status === 400 || e.status === 403);

interface Options {
  accounts: () => Omit<Account, 'status'>[];
  /** Whether the person, or their administrator, has allowed it. */
  can: (accountId: string) => Promise<'yes' | 'ask' | 'no'>;
  graph: (accountId: string) => GraphHttp;
}
interface Entry { person: DirectoryPerson; /** What they sign in with, which is often another address of theirs. */ login: string }

/** Everyone in the organisation, as Microsoft 365 knows them. Kept in memory for a few minutes and never on disk. */
export class Directory {
  private o: Options;
  private answers = new Map<string, { until: number; entries: Promise<Entry[]> }>();
  /** Whether to ask an account's directory at all, and until when that holds. */
  private open = new Map<string, { until: number; yes: Promise<boolean> }>();
  /** Accounts whose sign-in is only told names and addresses. */
  private basic = new Set<string>();
  private invented: { domain: string; people: Omit<DirectoryPerson, 'accountId'>[] } | null = null;
  constructor(o: Options) { this.o = o; }

  /** For the sample mailbox, which has no server. */
  invent(domain: string, people: Omit<DirectoryPerson, 'accountId'>[]) { this.invented = { domain, people }; }
  isInvented(id: string) { const a = this.o.accounts().find(a => a.id === id); return a?.kind === 'local' && !isShared(a) && a.email !== '' && domainOf(a.email) === this.invented?.domain; }
  /** Somebody signed in again, allowed more, or removed the account. */
  forget(id: string) { this.open.delete(id); this.basic.delete(id); for (const k of this.answers.keys()) if (k.startsWith(`${id} `)) this.answers.delete(k); }

  /** With an account, it says why when it can't. Without, whoever is typing isn't bothered with that. */
  async search(text: string, accountId?: string): Promise<DirectoryPerson[]> {
    const typed = text.normalize('NFC').trim().replace(/\s+/g, ' ');
    if (accountId === undefined) return enough(typed) ? this.once(await this.quietly(id => this.find(id, typed)), typed) : [];
    if (!this.has(accountId)) throw new MailError('rejected', 'This account has no address list to search.');
    const found = this.once(await this.find(accountId, enough(typed) ? typed : ''), typed);
    this.open.set(accountId, { until: Date.now() + FRESH, yes: Promise.resolve(true) });
    return enough(typed) || !typed ? found : found.filter(p => fits(p, typed) !== null);
  }
  async person(address: string): Promise<DirectoryPerson | null> {
    const a = low(address.trim()); if (!isAddress(a) || !/^[!-~]+$/.test(a)) return null;
    const entries = await this.quietly(id => this.at(id, a));
    // Microsoft's idea of the same address is looser than ours, so it is looked at again here.
    return (entries.find(e => same(e.person.address, a)) ?? entries.find(e => same(e.login, a)))?.person ?? null;
  }

  private has(id: string) { const a = this.o.accounts().find(a => a.id === id); return !!a && (this.isInvented(id) || a.kind === 'graph' && !isShared(a)); }
  private once(entries: Entry[], typed: string) { const people = [...new Map(entries.map(e => [e.person.address.toLowerCase(), e.person])).values()]; return typed ? bestFirst(people, typed) : people; }

  /** Asks every organisation there is an account for, each once. One that can't be reached or isn't allowed is left alone for a while, without a word. */
  private async quietly(ask: (id: string) => Promise<Entry[]>): Promise<Entry[]> {
    const all = this.o.accounts().filter(a => this.has(a.id)), able = await Promise.all(all.map(a => this.isOpen(a.id))), seen = new Set<string>();
    const ids = all.filter((a, i) => { const d = domainOf(a.email); return able[i] && !seen.has(d) && seen.add(d); }).map(a => a.id);
    return (await Promise.all(ids.map(id => ask(id).catch(e => { this.rest(id, e); return []; })))).flat();
  }
  private isOpen(id: string): Promise<boolean> {
    const now = this.open.get(id); if (now && now.until > Date.now()) return now.yes;
    const next = { until: Date.now() + FRESH, yes: this.isInvented(id) ? Promise.resolve(true) : inTime(this.o.can(id)).then(r => r === 'yes', () => { next.until = Date.now() + SHORTLY; return false; }) };
    this.open.set(id, next);
    return next.yes;
  }
  private rest(id: string, e: unknown) { this.open.set(id, { until: Date.now() + (e instanceof MailError && (e.kind === 'offline' || e.kind === 'retry') ? SHORTLY : FRESH), yes: Promise.resolve(false) }); }

  /** Nothing typed: the first of everyone, by name. */
  private find(id: string, typed: string): Promise<Entry[]> {
    if (this.isInvented(id)) return Promise.resolve(this.samples(id).filter(e => !typed || fits(e.person, typed) !== null));
    const q = typed && question(typed); if (q === null) return Promise.resolve([]);
    return this.ask(id, `/users?${q && `$search=${encodeURIComponent(q)}&`}$orderby=displayName&$top=${q ? MOST : EVERYONE}&$count=true`);
  }
  private at(id: string, address: string): Promise<Entry[]> {
    if (this.isInvented(id)) return Promise.resolve(this.samples(id));
    const a = `'${address.replace(/'/g, "''")}'`;
    return this.ask(id, `/users?$filter=${encodeURIComponent(`mail eq ${a} or userPrincipalName eq ${a}`)}&$top=5&$count=true`);
  }
  private samples(accountId: string): Entry[] { return this.invented!.people.map(p => ({ person: { ...p, accountId }, login: p.address })).sort((a, b) => a.person.name.localeCompare(b.person.name)); }

  /** The same question is asked once, however many windows want to know. */
  private ask(id: string, url: string): Promise<Entry[]> {
    const key = `${id} ${url}`, had = this.answers.get(key); if (had && had.until > Date.now()) return had.entries;
    const mine = { until: Date.now() + FRESH, entries: inTime(this.fetch(id, url)) };
    this.answers.delete(key); this.answers.set(key, mine);
    if (this.answers.size > KEPT) this.answers.delete(this.answers.keys().next().value!);
    mine.entries.catch(() => { if (this.answers.get(key) === mine) this.answers.delete(key); });
    return mine.entries;
  }
  private async fetch(id: string, url: string): Promise<Entry[]> {
    const http = this.o.graph(id), get = (fields: string[]) => http.get<{ value?: unknown[] }>(`${url}&$select=${fields.join(',')}`, { headers: { ConsistencyLevel: 'eventual' }, timeout: PATIENCE });
    let r: { value?: unknown[] };
    // This permission is for a "basic profile", which has no titles or phone numbers in it. Whether asking for them leaves them out or is refused isn't documented.
    try { r = await get(this.basic.has(id) ? BASIC : [...BASIC, ...MORE]); }
    catch (e) {
      if (this.basic.has(id) || !refused(e)) throw e;
      try { r = await get(BASIC); } catch (e) { throw refused(e) ? new MailError('rejected', 'Your organisation doesn\'t let Outlookout look people up. Ask your IT admin.') : e; }
      this.basic.add(id);
    }
    return (Array.isArray(r?.value) ? r.value : []).flatMap(u => entry(id, u as Record<string, unknown>));
  }
}

/** Leaves out whoever can't be written to, and guests from elsewhere, whom Outlook doesn't list either. */
function entry(accountId: string, u: Record<string, unknown>): Entry[] {
  const address = typeof u?.mail === 'string' ? u.mail.trim() : '', login = tidy(u?.userPrincipalName, 400);
  if (!isAddress(address) || /#EXT#/i.test(login)) return [];
  const phones = [...(Array.isArray(u.businessPhones) ? u.businessPhones : []).map(n => ({ label: 'Work', number: tidy(n, 60) })), { label: 'Mobile', number: tidy(u.mobilePhone, 60) }].filter(p => p.number).slice(0, 6);
  return [{ login, person: { accountId, id: tidy(u.id), name: tidy(u.displayName) || address, address, title: tidy(u.jobTitle), department: tidy(u.department), office: tidy(u.officeLocation), company: tidy(u.companyName), phones } }];
}
