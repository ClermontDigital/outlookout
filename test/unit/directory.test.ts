import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Directory, question } from '../../src/engine/directory.ts';
import { createEngine } from '../../src/engine/engine.ts';
import type { Secret } from '../../src/engine/store/mailstore.ts';
import { GraphHttp } from '../../src/engine/sync/graph-http.ts';
import { GRAPH_SCOPES_BEFORE, PERMISSIONS, widen } from '../../src/engine/sync/oauth.ts';
import { newest } from '../../src/renderer/lib/newest.ts';
import { enough, fits } from '../../src/shared/people.ts';
import type { Account } from '../../src/shared/types.ts';
import { GraphServer, OWN, type User } from '../support/graph-server.ts';

const who = (displayName: string, user: string, more: Partial<User> = {}): User => ({ displayName, userPrincipalName: `${user}@contoso.com`, mail: `${user}@contoso.com`, ...more });
const STAFF: User[] = [
  who('Dana Whitlock', 'dana', { jobTitle: 'Auditor', department: 'Finance', officeLocation: '12/1110', companyName: 'Contoso', businessPhones: ['+1 412 555 0109'], mobilePhone: '+1 412 555 0110' }),
  who('Adair, Jordan', 'jordan.adair', { givenName: 'Jordan', surname: 'Adair' }), who('Danae Okoro', 'danae'), who('Bob McDonald', 'robert', { givenName: 'Robert', surname: 'McDonald' }),
  who('Siobhán O\'Brien', 'so\'brien', { givenName: 'Siobhán', surname: 'O\'Brien' }), who('李四 (David Li)', 'david.li', { surname: '李' }), who('Ольга Петрова', 'olga'), who('דנה לוי', 'dana.levi'), who('Anna-Lena Groß', 'al.gross'),
  who('Room 4, Quiet', 'room4'), who('No Mailbox', 'nomailbox', { mail: null }), who('Visiting Guest', 'guest_fabrikam.com#EXT#', { mail: 'guest@fabrikam.com' }),
];
/** An organisation that doesn't let people look each other up. */
const without = () => new Set(OWN.filter(p => p !== PERMISSIONS.directory[0]));
interface Org { server: GraphServer; account: Omit<Account, 'status'>; secret: Secret }
/** Accounts, each with a Microsoft 365 of its own unless they share one. */
async function setup(t: TestContext, ...orgs: { email?: string; users?: User[]; with?: Partial<Pick<GraphServer, 'approved' | 'beyondBasic' | 'latency'>>; shares?: number; kind?: Account['kind']; config?: Account['config']; scopes?: string }[]) {
  const all: Org[] = [];
  for (const [i, o] of (orgs.length ? orgs : [{}]).entries()) {
    const server = o.shares !== undefined ? all[o.shares]!.server : await new GraphServer().start(); if (o.shares === undefined) { server.users = o.users ?? STAFF; Object.assign(server, o.with); t.after(() => server.close().catch(() => {})); }
    all.push({ server, account: { id: `a${i}`, kind: o.kind ?? 'graph', email: o.email ?? 'me@contoso.com', name: '', position: i, config: o.config ?? {} }, secret: { refreshToken: server.refresh, accessToken: server.access, expires: Date.now() + 1e10, scopes: o.scopes ?? `${GRAPH_SCOPES_BEFORE} ${PERMISSIONS.directory}` } });
  }
  const org = (id: string) => all.find(o => o.account.id === id)!, stop = new AbortController(); t.after(() => stop.abort());
  const holder = (o: Org) => ({ secret: async () => o.secret, saveSecret: async (s: Secret) => { o.secret = s; }, signal: stop.signal });
  const app = (o: Org) => ({ provider: 'microsoft' as const, clientId: 'app-1', scopes: GRAPH_SCOPES_BEFORE, endpoints: { authorize: '', token: o.server.loginUrl } }), http = new Map<string, GraphHttp>();
  const graph = (id: string) => { const o = org(id); if (!http.has(id)) http.set(id, new GraphHttp(holder(o), { clientId: 'app-1', baseUrl: o.server.url, endpoints: app(o).endpoints })); return http.get(id)!; };
  const directory = new Directory({ accounts: () => all.map(o => o.account), graph, can: async id => await widen(holder(org(id)), app(org(id)), PERMISSIONS.directory) ? 'yes' : 'ask' });
  const names = async (text: string, id?: string) => (await directory.search(text, id)).people.map(p => p.name);
  return { directory, names, all, server: all[0]!.server, asked: (i = 0) => all[i]!.server.seen(/ \/users/).length };
}
/** Move the clock without waiting. */
const later = (t: TestContext) => { t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); return (ms: number) => t.mock.timers.setTime(Date.now() + ms); };

test('people are found by the start of any part of their name, in any order, and by address', async t => {
  const { names, directory } = await setup(t);
  assert.deepEqual(await names('dan'), ['Dana Whitlock', 'Danae Okoro', 'דנה לוי'], 'names that start with it come first, then addresses');
  assert.deepEqual(await names('whit'), ['Dana Whitlock']); assert.deepEqual(await names('whitlock da'), ['Dana Whitlock']); assert.deepEqual(await names('  Dana   WHIT '), ['Dana Whitlock']);
  assert.deepEqual(await names('jordan a'), ['Adair, Jordan']); assert.deepEqual(await names('Adair, J'), ['Adair, Jordan']);
  assert.deepEqual(await names('robert'), ['Bob McDonald'], 'by a first name that isn\'t shown'); assert.deepEqual(await names('mcdon'), ['Bob McDonald']);
  assert.deepEqual(await names('jordan.ad'), ['Adair, Jordan']); assert.deepEqual(await names('dana@con'), ['Dana Whitlock']); assert.deepEqual(await names('david.li@contoso.com'), ['李四 (David Li)']);
  assert.deepEqual(await names('nobody'), []); assert.deepEqual(await names('hitlock'), [], 'not from the middle of a word');
  assert.deepEqual((await directory.search('whitlock')).people[0], { accountId: 'a0', id: 'id-dana@contoso.com', name: 'Dana Whitlock', address: 'dana@contoso.com', title: 'Auditor', department: 'Finance', office: '12/1110', company: 'Contoso', phones: [{ label: 'Work', number: '+1 412 555 0109' }, { label: 'Mobile', number: '+1 412 555 0110' }] });
});

test('names in any script, with accents, hyphens and apostrophes', async t => {
  const { names, asked } = await setup(t);
  for (const [typed, found] of [['李', '李四 (David Li)'], ['李四', '李四 (David Li)'], ['li david', '李四 (David Li)'], ['Оль', 'Ольга Петрова'], ['петрова', 'Ольга Петрова'], ['דנה', 'דנה לוי'], ['לוי', 'דנה לוי'], ['O\'Br', 'Siobhán O\'Brien'], ['obrien', 'Siobhán O\'Brien'], ['siobha\u0301n', 'Siobhán O\'Brien'], ['anna-l', 'Anna-Lena Groß'], ['lena gr', 'Anna-Lena Groß']] as const) assert.deepEqual(await names(typed), [found], typed);
  const n = asked(); for (const one of ['d', ' D ', 'é', 'П', 'ד', '.', '"', '', '   ', '@', 'a@']) assert.deepEqual(await names(one), [], one);
  assert.equal(asked(), n, 'one letter asks nothing');
  assert.ok(enough('김') && enough('あ') && !enough('🙂') && enough('ab') && enough('a b'));
});

test('whatever is typed is only ever something to look for', async t => {
  const { directory, asked } = await setup(t);
  const nasty = ['da" OR "displayName:no', 'dana\\', '\\"dana', 'dana&$top=1', 'R&D dana', 'dana%22', 'dana+whit', 'dana)', '(dana', 'dana#', 'dana?x=1', 'dana@x" OR "mail:', 'dana@c\\', 'dana@&b', '"" ""', '$search=x', 'dana\nwhit', 'dana\u0000w', '\uD83Dda', 'displayName:dana', 'AND OR', 'e\u0301e\u0301', `${'ab '.repeat(300)}`, '漢字'.repeat(400), 'x'.repeat(5000), `${'y'.repeat(3000)}@contoso.com`];
  for (const text of nasty) { const r = (await directory.search(text, 'a0')).people; assert.ok(r.length < 5, `${text.slice(0, 40)} finds everyone`); }
  assert.ok(asked() > 15);
  assert.equal(question('da" OR "mail:x'), '(("displayName:da" OR "givenName:da" OR "surname:da") AND ("displayName:OR" OR "givenName:OR" OR "surname:OR") AND ("displayName:mail" OR "givenName:mail" OR "surname:mail") AND ("displayName:x" OR "givenName:x" OR "surname:x"))'.slice(1, -1));
  assert.equal(question('a"b\\c@d'), '"mail:a\\"b\\\\c@d" OR "userPrincipalName:a\\"b\\\\c@d"'); assert.equal(question('&&'), null); assert.equal(question('jörg@contoso.com'), null);
  for (const text of nasty) assert.ok(encodeURIComponent(question(text) ?? '').length < 1700, 'an address can only be so long');
});

test('rooms are among them; whoever has no address, and guests from elsewhere, are not', async t => {
  const { names, directory, server } = await setup(t);
  assert.deepEqual(await names('room'), ['Room 4, Quiet']); assert.deepEqual(await names('mailbox'), []); assert.deepEqual(await names('visiting'), []); assert.equal(await directory.person('guest@fabrikam.com'), null);
  const all = await names('', 'a0'); assert.equal(all.length, STAFF.length - 2); assert.equal(all[0], 'Adair, Jordan'); assert.deepEqual(await names('d', 'a0'), ['Dana Whitlock', 'Danae Okoro', 'Bob McDonald', '李四 (David Li)', 'דנה לוי'], 'one letter picks from those already there');
  assert.equal(server.seen(/orderby=displayName&\$top=300/).length, 1);
});

test('what others wrote about themselves is shown as one plain line', async t => {
  const { directory } = await setup(t, { users: [who('Dana\u202Emoc.live@\u2066 \n\u0000Smith', 'dana', { jobTitle: 'Very '.repeat(200), department: '\u200B', businessPhones: ['12\r\n34', '', 7 as never] }), who('Bad One', 'x', { mail: 'a b@contoso.com' }), who('Bad Two', 'y', { mail: 'dana@contoso.com>, <x@evil.example' }), who('Bad Three', 'z', { mail: 'z@contoso.com\u202E' }), who('', 'nameless')] });
  const [p, ...rest] = (await directory.search('dana', 'a0')).people; assert.deepEqual(rest, []);
  assert.equal(p!.name, 'Danamoc.live@ Smith'); assert.equal(p!.title.length, 199); assert.equal(p!.department, ''); assert.deepEqual(p!.phones, [{ label: 'Work', number: '12 34' }]);
  assert.deepEqual(await directory.search('bad', 'a0'), { people: [], complete: true }); assert.equal((await directory.search('nameless', 'a0')).people[0]!.name, 'nameless@contoso.com');
});

test('titles and phone numbers show if Microsoft tells them, and names all the same if it does not', async t => {
  const refused = await setup(t, { with: { beyondBasic: 'refused' } });
  const [p] = (await refused.directory.search('dana')).people; assert.deepEqual([p!.name, p!.title, p!.phones], ['Dana Whitlock', '', []]); assert.equal(refused.asked(), 2);
  assert.equal((await refused.directory.person('danae@contoso.com'))!.name, 'Danae Okoro'); assert.equal(refused.asked(), 3, 'asked for the whole of it only once');
  const empty = await setup(t, { with: { beyondBasic: 'empty' } }); assert.deepEqual((await empty.directory.search('dana')).people.map(p => [p.title, p.phones.length])[0], ['', 0]); assert.equal(empty.asked(), 1);
});

test('the same question is asked once, and again after a while', async t => {
  const { names, asked, server, directory } = await setup(t), wait = later(t); server.latency = 20;
  assert.deepEqual(await Promise.all([names('dana'), names('dana'), names(' dana ')]), Array(3).fill(['Dana Whitlock', 'Danae Okoro', 'דנה לוי'])); await names('dana'); assert.equal(asked(), 1);
  server.users = [...STAFF, who('Dana New', 'dana.new')]; wait(9 * 60_000); assert.equal((await names('dana')).length, 3); wait(2 * 60_000); assert.equal((await names('dana')).length, 4); assert.equal(asked(), 2);
  await directory.person('dana@contoso.com'); await directory.person('DANA@contoso.com'); await directory.person('dana@contoso.com'); assert.equal(asked(), 3);
});

test('typing goes on in silence when it can\'t be asked; the address book hears why', async t => {
  const wait = later(t), off = await setup(t); await off.server.close();
  assert.deepEqual(await off.names('dana'), []); assert.equal(await off.directory.person('dana@contoso.com'), null);
  await assert.rejects(off.directory.search('dana', 'a0'), /internet connection/);
  const no = await setup(t, { with: { approved: without() } }); // allowed once, and since taken away by the organisation
  assert.deepEqual(await no.names('dana'), []); const n = no.asked(); assert.deepEqual(await no.names('danae'), []); wait(60_000); await no.names('okoro'); assert.equal(no.asked(), n, 'left alone for a while');
  await assert.rejects(no.directory.search('dana', 'a0'), /Your organisation doesn't let Outlookout look people up/);
  no.server.approved = new Set(OWN); wait(20_000); assert.equal((await no.names('dana', 'a0')).length, 3); assert.equal((await no.names('dana')).length, 3, 'and open again once it works');
  const once = await setup(t); once.server.fail(/users/, { status: 500 }, 9); assert.deepEqual(await once.names('dana'), []); const m = once.asked(); assert.deepEqual(await once.names('dana'), []); assert.equal(once.asked(), m); once.server.faults = []; wait(20_000); assert.equal((await once.names('dana')).length, 3, 'a hiccup is over soon');
});

test('an answer that takes for ever is not waited for', { timeout: 20_000 }, async t => {
  const { names, directory, server } = await setup(t); server.throttle(/users/, 50); const t0 = Date.now();
  assert.deepEqual(await names('dana'), []); assert.ok(Date.now() - t0 < 10_000); void directory;
});

test('a sign-in from version 0.1 is not asked about at every letter, and works once it is allowed', async t => {
  const { names, all, server, asked, directory } = await setup(t, { with: { approved: without() }, scopes: GRAPH_SCOPES_BEFORE });
  for (const text of ['da', 'dan', 'dana']) assert.deepEqual(await names(text), []);
  assert.equal(asked(), 0); assert.equal(server.refreshes, 1);
  server.approved = new Set(OWN); all[0]!.secret.scopes += ` ${PERMISSIONS.directory}`; directory.forget('a0'); assert.equal((await names('dana')).length, 3);
});

test('several accounts: each organisation is asked once, each person shows once, and shared mailboxes have none', async t => {
  const { names, directory, asked } = await setup(t, {}, { shares: 0, email: 'other@Contoso.com' }, { email: 'me@fabrikam.com', users: [who('Dana Fabre', 'dana', { mail: 'dana.fabre@fabrikam.com', userPrincipalName: 'dana@fabrikam.com' }), who('Dana Whitlock (Contoso)', 'x', { mail: 'DANA@contoso.com' })] }, { shares: 0, email: 'info@example.org', config: { sharedFrom: 'a0' } }, { kind: 'imap', email: 'me@example.net' });
  const found = (await directory.search('dana')).people; assert.deepEqual(found.map(p => p.address.toLowerCase()), ['dana.fabre@fabrikam.com', 'dana@contoso.com', 'danae@contoso.com', 'dana.levi@contoso.com']);
  assert.deepEqual([asked(0), asked(2)], [1, 1]); assert.equal(found.find(p => p.name === 'Dana Fabre')!.accountId, 'a2');
  assert.deepEqual(await names('dana', 'a2'), ['Dana Fabre', 'Dana Whitlock (Contoso)']);
  await assert.rejects(names('dana', 'a3'), /no address list/); await assert.rejects(names('dana', 'a4'), /no address list/); await assert.rejects(names('dana', 'gone'), /no address list/);
});

test('one organisation that can\'t be reached doesn\'t hide the others, but nobody passes for the only one there is', async t => {
  const wait = later(t), two = (): Parameters<typeof setup>[1][] => [{ users: [who('Dana Whitlock', 'dana')] }, { email: 'me@fabrikam.com', users: [who('Dana Whitlock', 'dw', { mail: 'dana.w@fabrikam.com' })] }];
  const both = await setup(t, ...two()), r = await both.directory.search('dana whitlock'); assert.deepEqual([r.people.length, r.complete], [2, true]);
  const { directory, all, asked } = await setup(t, ...two()); await all[0]!.server.close();
  for (let i = 0; i < 2; i++) { const { people, complete } = await directory.search('dana whitlock'); assert.deepEqual([people.map(p => p.address), complete], [['dana.w@fabrikam.com'], false], i ? 'also while it is left alone' : ''); }
  assert.equal(asked(1), 1); wait(20_000); assert.equal((await directory.search('dana whitlock')).complete, false);
  // Two accounts of one organisation: the other one can be asked in its place.
  const pair = await setup(t, {}, { shares: 0 }); pair.server.fail(/users/, { status: 500 }, 9); assert.equal((await pair.directory.search('whitlock')).complete, false); pair.server.faults = []; assert.deepEqual(await pair.directory.search('whitlock').then(a => [a.people.length, a.complete]), [1, true]);
  // One that isn't allowed is no secret, and stays so. More people than are shown at once are.
  const no = await setup(t, {}, { email: 'me@fabrikam.com', with: { approved: without() }, scopes: GRAPH_SCOPES_BEFORE }); assert.deepEqual(await no.directory.search('whitlock').then(a => [a.people.length, a.complete]), [1, true]);
  const many = await setup(t, { users: Array.from({ length: 120 }, (_, i) => who(`Dana ${i}`, `d${i}`)) }); assert.equal((await many.directory.search('dana')).complete, false); assert.equal((await many.directory.search('dana 11')).complete, true);
});

test('a question Microsoft doesn\'t understand is no refusal', async t => {
  const odd = { status: 400, body: { error: { code: 'Request_UnsupportedQuery', message: 'x' } } }, s = await setup(t); s.server.fail(/users/, odd, 2);
  assert.deepEqual(await s.directory.search('kit-4'), { people: [], complete: false }); assert.deepEqual(await s.names('whit'), ['Dana Whitlock'], 'the next one is asked as usual');
  s.server.fail(/users/, odd, 2); await assert.rejects(s.directory.search('kit-5', 'a0'), e => !/organisation|admin/.test((e as Error).message) && /Microsoft 365/.test((e as Error).message));
  assert.ok(!question('kit#4')!.includes('#')); assert.equal(question('kit#4@contoso.com'), null);
});

test('with an account chosen, one that isn\'t allowed is asked once in a while, not at every letter', async t => {
  const ask = await setup(t, { with: { approved: without() }, scopes: GRAPH_SCOPES_BEFORE }); for (const x of ['da', 'dan', 'dana']) await assert.rejects(ask.directory.search(x, 'a0'), /has to be allowed first/); assert.deepEqual([ask.asked(), ask.server.refreshes], [0, 1]);
  const wait = later(t), no = await setup(t, { with: { approved: without() } }); for (const x of ['da', 'dan', 'dana']) await assert.rejects(no.directory.search(x, 'a0'), /doesn't let Outlookout/); assert.equal(no.asked(), 2);
  wait(20_000); await assert.rejects(no.directory.search('dana', 'a0')); assert.equal(no.asked(), 4);
});

test('nothing hides in a name or an address, and an address that only looks like another is left out', async t => {
  const odd = { soft: '\u00AD', lrm: '\u200E', rlm: '\u200F', alm: '\u061C', cgj: '\u034F', filler: '\u3164', tag: '\u{E0041}', times: '\u2062', mvs: '\u180E' }, all = Object.entries(odd);
  const s = await setup(t, { users: [...all.map(([k, c]) => who(`Da${c}na ${k}`, k)), ...all.map(([k, c]) => who(`Hidden ${k}`, k, { mail: `da${c}na.${k}@contoso.com` })), who('Joined', 'zwj', { mail: 'da\u200Dna@contoso.com' }), who('Kelvin Spoof', 'x', { mail: 'dana@\u212Aontoso.com' }), who('می\u200Cخواهم', 'persian')] });
  const { people } = await s.directory.search('', 'a0'); assert.deepEqual(people.map(p => p.name).sort(), [...all.map(([k]) => `Dana ${k}`), 'می\u200Cخواهم'].sort());
});

test('an address belongs to exactly one person, however alike another looks', async t => {
  const { directory, asked } = await setup(t, { users: [...STAFF, who('Alias User', 'alias', { userPrincipalName: 'signin@contoso.com' })] }), name = async (a: string) => (await directory.person(a))?.name ?? null;
  assert.equal(await name('dana@contoso.com'), 'Dana Whitlock'); assert.equal(await name(' Dana@CONTOSO.com '), 'Dana Whitlock'); assert.equal(await name('so\'brien@contoso.com'), 'Siobhán O\'Brien'); assert.equal(await name('signin@contoso.com'), 'Alias User');
  const n = asked(); for (const a of ['dána@contoso.com', 'dana@\u212Aontoso.com', 'dana@contoso.com, x@evil.example', 'dana@contoso.com>', 'Dana', '', 'dana@contoso.com\u202E']) assert.equal(await name(a), null, a);
  assert.equal(asked(), n); assert.equal(await name('dana@contoso.co'), null); assert.equal(await name('x\' or mail eq \'dana@contoso.com'), null); assert.equal(await name('x\'or\'dana@contoso.com'), null);
});

test('in the app: allowed when asked for, found, and never written to disk', async t => {
  const server = await new GraphServer().start(), dir = mkdtempSync(path.join(tmpdir(), 'outlookout-directory-')), real = globalThis.fetch; server.users = [who('Zebedee Quartermain', 'zebedee', { jobTitle: 'Beekeeper' })];
  globalThis.fetch = ((url: string, o: RequestInit) => real(String(url).replace('https://graph.microsoft.com/v1.0', server.url).replace('https://login.microsoftonline.com/common/oauth2/v2.0/token', server.loginUrl), o)) as typeof fetch;
  const e = createEngine({ dataDir: dir, emit: () => {}, encrypt: async s => s, decrypt: async s => s, openUrl: async () => {}, onFatal: x => { throw x; } });
  t.after(async () => { globalThis.fetch = real; await e.stop(); await server.close(); rmSync(dir, { recursive: true, force: true }); });
  e.store.setSettings({ microsoftClientId: 'app-1' });
  const id = e.store.addAccount({ kind: 'graph', email: 'me@contoso.com', name: 'Me', config: {}, secret: JSON.stringify({ refreshToken: server.refresh, accessToken: server.access, expires: Date.now() + 3e6 }) }), call = <T,>(m: string, ...a: unknown[]) => e.call(m, a) as Promise<T>;
  server.approved = without(); assert.equal(await call('accounts.can', id, 'directory'), 'ask'); assert.deepEqual(await call('directory.search', 'zebe'), { people: [], complete: true });
  server.approved = new Set(OWN); assert.equal(await call('accounts.can', id, 'directory'), 'yes'); assert.equal((await call<{ people: { title: string }[] }>('directory.search', 'zebe', id)).people[0]!.title, 'Beekeeper'); assert.equal((await call<{ people: unknown[] }>('directory.search', 'quarter')).people.length, 1); assert.equal((await call<{ name: string }>('directory.person', 'zebedee@contoso.com')).name, 'Zebedee Quartermain');
  await call('health.backup');
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()); assert.ok(files.length > 2);
  for (const f of files) assert.ok(!/zebedee|quartermain|beekeeper/i.test(readFileSync(path.join(f.parentPath, f.name)).toString('latin1')), f.name);
});

test('the sample mailbox has a directory to try', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-directory-')), e = createEngine({ dataDir: dir, demo: true, emit: () => {}, encrypt: async s => s, decrypt: async s => s, openUrl: async () => {}, onFatal: x => { throw x; } }); t.after(async () => { await e.stop(); rmSync(dir, { recursive: true, force: true }); });
  await e.start(); const [work, home] = e.store.accounts(), find = async (text: string, id?: string) => (await e.call('directory.search', id ? [text, id] : [text]) as { people: { name: string }[] }).people.map(p => p.name);
  assert.equal(await e.call('accounts.can', [work!.id, 'directory']), 'yes'); assert.equal(await e.call('accounts.can', [home!.id, 'directory']), 'no');
  assert.deepEqual(await find('lamb'), ['Kit Lambourne', 'Kit Lambourne']); assert.deepEqual(await find('منصور'), ['ليلى منصور (Layla Mansour)']); assert.ok((await find('', work!.id)).length > 12); await assert.rejects(find('kit', home!.id));
  assert.equal((await e.call('directory.person', ['marguerite@harrowfinch.example']) as { name: string; title: string }).name, 'Marguerite Harrow'); assert.equal(await e.call('directory.person', ['ines@callowayrural.example']), null);
});

test('while someone types, one question is on its way, and only the newest answer counts', async () => {
  const asked: string[] = [], told: string[] = [], failed: string[] = [], open: { yes: (s: string) => void; no: (e: Error) => void }[] = [], tick = () => new Promise(r => setImmediate(r));
  const line = newest((q: string) => { asked.push(q); return new Promise<string>((yes, no) => open.push({ yes, no })); }, (q, a) => told.push(`${q}=${a}`), (q, e) => failed.push(`${q}: ${e.message}`));
  line.ask('da'); line.ask('dan'); line.ask('dana'); assert.deepEqual(asked, ['da']);
  open[0]!.yes('1'); await tick(); assert.deepEqual([asked, told], [['da', 'dana'], []]); open[1]!.yes('2'); await tick(); assert.deepEqual(told, ['dana=2']);
  line.ask('x'); line.stop(); open[2]!.yes('3'); await tick(); assert.deepEqual(told, ['dana=2'], 'the field was left'); assert.equal(asked.length, 3);
  line.ask('y'); line.stop(); line.ask('z'); open[3]!.no(new Error('off')); await tick(); assert.equal(asked.at(-1), 'z'); assert.deepEqual(failed, []); open[4]!.no(new Error('off')); await tick(); assert.deepEqual(failed, ['z: off']);
});

test('who still fits while the next answer is on its way', () => {
  const p = (name: string, address = 'x@contoso.com') => ({ name, address });
  assert.deepEqual(['dana', 'whit da', 'x@con', 'hit', ''].map(q => fits(p('Dana Whitlock'), q)), [0, 1, 2, null, null]); assert.equal(fits(p('Zoltán Kerekes'), 'zoltan'), 0); assert.equal(fits(p('Bob McDonald'), 'donald'), 1); assert.equal(fits(p('Siobhán O\'Brien'), 'obri'), 1);
});
