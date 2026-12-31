import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext as T } from 'node:test';
import { randomBytes } from 'node:crypto';
import { isPersonal, opensShared, ownAccounts, withCalendar, writableCalendars } from '../../src/shared/accounts.ts';
import type { Account, CalendarEvent, Draft, Folder, MessageDetail, OutlookoutEvent } from '../../src/shared/types.ts';
import { createEngine } from '../../src/engine/engine.ts';
import { buildMail, newMessageId } from '../../src/engine/mime.ts';
import type { MailError } from '../../src/engine/provider.ts';
import { adminConsentUrl, GRAPH_SCOPES, PERMISSIONS } from '../../src/engine/sync/oauth.ts';
import { connect, GraphServer, type Msg, type Rights } from '../support/graph-server.ts';
import { INDEXES } from '../support/mailbox.ts';

const INFO = 'info@contoso.com', ANN = { name: 'Ann', address: 'ann@fabrikam.com' }, HOUR = 3_600_000, DAY = 24 * HOUR;
const until = async (done: () => unknown, what: string, ms = 12_000) => { for (const end = Date.now() + ms; !await done();) { if (Date.now() > end) assert.fail(`Waited too long for ${what}`); await new Promise(r => setTimeout(r, 25)); } };
const zone = (t: number) => ({ dateTime: new Date(t).toISOString().slice(0, 19), timeZone: 'UTC' });
const letter = (from = INFO, files: Parameters<typeof buildMail>[0]['files'] = []) => buildMail({ from: { name: 'Info', address: from }, to: [ANN], cc: [], bcc: [], subject: 'Opening hours', html: '<p>From nine</p>', importance: 1, readReceipt: false, messageId: newMessageId(from), files });
const envelope = { from: INFO, to: [ANN.address] };

/** The whole engine with somebody signed in, and Microsoft's side of it. */
async function start(t: T, o: { approved?: boolean; dir?: string; server?: GraphServer; local?: boolean } = {}) {
  const server = o.server ?? await new GraphServer().start(), dir = o.dir ?? mkdtempSync(path.join(tmpdir(), 'outlookout-shared-')), said: OutlookoutEvent[] = [], opened: string[] = [];
  if (o.approved !== false) for (const s of PERMISSIONS.shared) server.approved.add(s);
  const e = createEngine({ dataDir: dir, emit: x => said.push(x), encrypt: async x => x, decrypt: async x => x, openUrl: async u => { opened.push(u); }, onFatal: x => { throw x; }, graph: { baseUrl: server.url, endpoints: { authorize: 'http://127.0.0.1/authorize', token: server.loginUrl } } }), s = e.store;
  const stop = async () => { await e.stop(); };
  if (!o.dir) t.after(async () => { await stop(); await server.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const call = <R = any>(m: string, ...a: unknown[]) => e.call(m, a) as Promise<R>;
  s.setSettings({ undoSendSeconds: 0, microsoftClientId: 'app-1' });
  const me = s.accounts().find(a => a.email === server.me)?.id ?? s.addAccount({ kind: 'graph', email: server.me, name: 'Me', config: {}, secret: JSON.stringify({ refreshToken: server.refresh, accessToken: server.access, expires: Date.now() + HOUR, scopes: GRAPH_SCOPES }) });
  await e.start();
  const account = async (email = INFO) => (await call<Account[]>('accounts.list')).find(a => a.email === email)!, folder = async (id: string, role: string) => (await call<Folder[]>('folders.list')).find(f => f.accountId === id && f.role === role)!;
  const subjects = (id: string, role: string) => s.db.all<{ subject: string }>('SELECT m.subject FROM messages m JOIN folders f ON f.id=m.folder_id WHERE f.account_id=? AND f.role=? ORDER BY m.received DESC', id, role).map(r => r.subject);
  /** Written, and off it goes. */
  const send = async (accountId: string, p: Partial<Draft> = {}) => { const d = await call<Draft>('compose.create', { mode: 'new', accountId, to: [ANN] }); await call('compose.save', { ...d, subject: 'Opening hours', html: '<p>From nine</p>', ...p }); await call('compose.send', d.id); return d.id; };
  const outbox = () => s.db.all<{ state: string; error: string | null }>('SELECT state, error FROM outbox').map(r => [r.state, r.error]);
  return { e, s, server, dir, call, me, said, opened, account, folder, subjects, send, outbox, stop };
}
const refusal = (re: RegExp) => (e: Error) => re.test(e.message) || assert.fail(`not what it should say: ${e.message}`);

// ---- opening one -------------------------------------------------------------------------------------------
test('a shared mailbox opens next to your own, by its name, and brings its mail and calendar but nobody’s contacts, tasks or settings', async t => {
  const c = await start(t), { box } = c.server.share(INFO, { name: 'Info Desk' }); box.add('inbox', { subject: 'Do you open on Sundays?' }); c.server.add('inbox', { subject: 'Just for me' }); box.addEvent({ subject: 'Phone rota', start: zone(Date.now() + HOUR), end: zone(Date.now() + 2 * HOUR) });
  assert.equal(await c.call('accounts.can', c.me, 'shared'), 'yes');
  const a = await c.call<Account>('accounts.addShared', c.me, ' info@contoso.com '); assert.deepEqual([a.email, a.name, a.kind, a.config.sharedFrom], [INFO, 'Info Desk', 'graph', c.me]);
  await until(() => c.subjects(a.id, 'inbox').length, 'its mail'); await until(async () => (await c.account()).calendar === undefined && (await c.call<CalendarEvent[]>('events.range', Date.now(), Date.now() + DAY)).length === 1, 'its calendar');
  assert.deepEqual(c.subjects(a.id, 'inbox'), ['Do you open on Sundays?']);
  assert.equal(c.s.encryptedSecret(a.id), null, 'it has no sign-in of its own');
  await until(() => c.s.accounts().every(x => c.server.seen(x.id === a.id ? /users\/info%40contoso\.com\/calendarView/ : /\/me\/todo/).length), 'both to have gone through everything');
  const asked = c.server.seen(/users\/info/).map(r => r.path); assert.ok(asked.length > 5); assert.deepEqual(asked.filter(p => /contact|todo|mailboxSettings/i.test(p)), []);
  assert.deepEqual(c.server.requests.filter(r => /ErrorInvalidUser/.test(JSON.stringify(r.body ?? ''))), []);
});

for (const [name, rights, text] of [
  ['an address nobody has', null, /There’s no mailbox with the address info@contoso\.com in Microsoft 365\. Check the spelling\./],
  ['no access', { open: 'none' }, /You don’t have access to info@contoso\.com\..*ask your IT admin to give you Full Access to it/],
  ['only one folder shared', { open: 'some' }, /Only some folders of info@contoso\.com are shared with you\. Ask your IT admin to give you Full Access/],
] as [string, Partial<Rights> | null, RegExp][]) test(`${name}: says what is wrong, and nothing is added`, async t => {
  const c = await start(t); if (rights) c.server.share(INFO, rights);
  await assert.rejects(c.call('accounts.addShared', c.me, INFO), refusal(text)); assert.equal(c.s.accounts().length, 2, 'the person’s and this computer’s');
});

test('what can’t be right is said at once, without asking Microsoft', async t => {
  const c = await start(t); await until(() => c.server.seen(/todo/).length, 'the first round'); c.server.share(INFO); const own = await c.call<Account>('accounts.addShared', c.me, INFO);
  const imap = c.s.addAccount({ kind: 'imap', email: 'me@example.org', name: 'Me', config: {} }), home = c.s.addAccount({ kind: 'graph', email: 'robin@outlook.com', name: 'Robin', config: {} });
  for (const [id, email, text] of [[c.me, 'info', /whole address/], [c.me, '', /whole address/], [c.me, 'ME@contoso.com', /your own mailbox/], [c.me, 'INFO@contoso.com', /info@contoso\.com is open already/], [c.me, 'me@example.org', /one of your own accounts/], [own.id, 'sales@contoso.com', /your own account/], [imap, 'sales@contoso.com', /work or school account/], [home, 'sales@contoso.com', /work or school account/]] as [string, string, RegExp][]) await assert.rejects(c.call('accounts.addShared', id, email), refusal(text));
  assert.equal(await c.call('accounts.can', own.id, 'shared'), 'no'); assert.equal(await c.call('accounts.can', home, 'shared'), 'no'); assert.equal(await c.call('accounts.can', imap, 'shared'), 'no');
  c.server.fail(/sales@contoso/, 'drop', 9); await assert.rejects(c.call('accounts.addShared', c.me, 'sales@contoso.com'), refusal(/Can't reach Microsoft 365\. Check your internet connection/));
});

test('only addresses of Microsoft’s own for private people count as personal, not organisations whose name looks like one', () => {
  for (const at of ['outlook.com', 'Outlook.com', 'hotmail.co.uk', 'live.com.au', 'hotmail.fr', 'outlook.co.th', 'live.ca', 'msn.com', 'hotmail.com.br']) assert.ok(isPersonal(`dana@${at}`), at);
  for (const at of ['live.abc.ca', 'outlook.edu', 'live.org', 'live.net', 'outlook.gov.au', 'live.ac.uk', 'live.info', 'contoso.com', 'mail.live.example', 'outlook.com.example.org', 'mylive.com']) {
    assert.ok(!isPersonal(`dana@${at}`), at); assert.ok(opensShared({ kind: 'graph', email: `dana@${at}`, config: {} }), at);
  }
});

test('without permission it asks for it in the browser, and that can be cancelled', async t => {
  const c = await start(t, { approved: false }); c.server.share(INFO);
  assert.equal(await c.call('accounts.can', c.me, 'shared'), 'ask'); await assert.rejects(c.call('accounts.addShared', c.me, INFO), refusal(/needs your permission first/));
  const asked = c.call('accounts.allow', c.me, 'shared'); asked.catch(() => {}); await until(() => c.opened.length, 'the browser'); const url = new URL(c.opened[0]!), scopes = url.searchParams.get('scope')!.split(' ');
  for (const p of [...GRAPH_SCOPES.split(' '), ...PERMISSIONS.shared]) assert.ok(scopes.includes(p), p); assert.equal(url.searchParams.get('login_hint'), 'me@contoso.com');
  await c.call('accounts.cancelSignIn'); await assert.rejects(asked, refusal(/cancelled/)); assert.equal(c.s.accounts().length, 2);
  // Opening takes a moment too, and somebody can change their mind.
  for (const s of PERMISSIONS.shared) c.server.approved.add(s); c.server.latency = 400; const adding = c.call('accounts.addShared', c.me, INFO); adding.catch(() => {}); await until(() => c.server.seen(/users\/info/).length, 'the question'); await c.call('accounts.cancelSignIn');
  await assert.rejects(adding, refusal(/cancelled/)); assert.equal(c.s.accounts().length, 2);
});

test('opened by another of its addresses, it goes by the one on its mail', async t => {
  const c = await start(t); c.server.share('hello@contoso.com', { mail: INFO, name: 'Info' });
  assert.equal((await c.call<Account>('accounts.addShared', c.me, 'hello@contoso.com')).email, INFO); await assert.rejects(c.call('accounts.addShared', c.me, 'hello@contoso.com'), refusal(/info@contoso\.com is open already/));
});

test('two asked for at once are added once', async t => {
  const c = await start(t); c.server.share(INFO); const r = await Promise.allSettled([1, 2].map(() => c.call('accounts.addShared', c.me, INFO)));
  assert.equal(r.filter(x => x.status === 'fulfilled').length, 1); assert.equal(c.s.accounts().filter(a => a.email === INFO).length, 1);
});

// ---- other people work in it too ---------------------------------------------------------------------------
test('it stays out of All Inboxes, notifications, reminders, the to-do list and your own rules', async t => {
  const c = await start(t), { box } = c.server.share(INFO), a = await c.call<Account>('accounts.addShared', c.me, INFO), inbox = await c.folder(a.id, 'inbox');
  const rule = await c.call<{ id: number }>('rules.save', { name: 'Bin it', enabled: true, stop: false, conditions: { subject: 'Sale' }, actions: { delete: true } }); await until(() => c.server.seen(/users\/info.*delta/).length && c.server.seen(/me\/mailFolders.*delta/).length && c.s.folder(inbox.id).total === 0, 'the first round');
  await until(async () => (await c.account()).status.state === 'idle' && (await c.account('me@contoso.com')).status.state === 'idle', 'both to be done'); c.said.length = 0;
  box.add('inbox', { subject: 'Sale on ladders' }); c.server.add('inbox', { subject: 'Hello you' }); await c.call('sync.now');
  await until(() => c.subjects(a.id, 'inbox').length && c.subjects(c.me, 'inbox').length, 'both to arrive'); await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(c.subjects(a.id, 'inbox'), ['Sale on ladders'], 'my rule leaves it alone'); await assert.rejects(c.call('rules.run', rule.id, inbox.id), refusal(/Other people work in this mailbox too/));
  const told = c.said.filter(x => x.type === 'new-mail'); assert.ok(told.length); assert.ok(!JSON.stringify(told).includes('ladders'));
  assert.deepEqual((await c.call<{ subject: string }[]>('messages.page', { folder: 'inboxes', filter: 'all', sort: 'date', desc: true }, 0, 50)).map(m => m.subject), ['Hello you']);
  const m = c.s.page({ folder: inbox.id, filter: 'all', sort: 'date', desc: true }, 0, 1)[0]!; await c.call('messages.setFlag', [m.id], 1);
  assert.equal(c.s.message(m.id)!.flag, 1); assert.deepEqual(await c.call('tasks.list'), []); assert.deepEqual(await c.call('reminders.list'), []);
  await c.call('messages.setFlag', [m.id], 1, { remindAt: Date.now() - 1000 }); assert.deepEqual((await c.call<{ subject: string }[]>('reminders.list')).map(r => r.subject), ['Sale on ladders'], 'but a reminder somebody sets here is theirs');
});

test('with conversations: an answer from it joins the question, also once the server has its own copy, and closing it takes all of that away', async t => {
  const c = await start(t), { box } = c.server.share(INFO); await c.call('settings.set', { conversations: true }); const a = await c.call<Account>('accounts.addShared', c.me, INFO), inbox = await c.folder(a.id, 'inbox');
  const list = (folder: number | 'inboxes') => c.s.page({ folder, filter: 'all', sort: 'date', desc: true, conversations: true, others: true }, 0, 9).map(m => [m.subject, m.conversation?.ids.length ?? 1, m.conversation?.others ?? 0, m.conversation?.unread ?? Number(!m.isRead)]);
  for (const s of [box, c.server]) { s.add('inbox', { subject: 'Hours?', conversationId: 'conv-1', internetMessageId: '<q1@fabrikam.com>' }); s.add('inbox', { subject: 'RE: Hours?', conversationId: 'conv-1', internetMessageId: '<q2@fabrikam.com>', receivedDateTime: new Date(Date.now() + 1000).toISOString() }); }
  await c.call('sync.now'); await until(() => c.s.grouping.ready && c.subjects(a.id, 'inbox').length === 2 && c.subjects(c.me, 'inbox').length === 2, 'both'); assert.deepEqual([list(inbox.id), list('inboxes')], [[['RE: Hours?', 2, 0, 2]], [['RE: Hours?', 2, 0, 2]]]);
  const q = c.s.page({ folder: inbox.id, filter: 'all', sort: 'date', desc: true }, 0, 1)[0]!; await until(() => c.s.message(q.id)!.content, 'the question itself'); const d = await c.call<Draft>('compose.create', { mode: 'reply', sourceId: q.id }); await c.call('compose.save', { ...d, html: '<p>From nine</p>' }); await c.call('compose.send', d.id); await until(() => box.in('sentitems').length === 1 && c.subjects(a.id, 'sent').length === 1 && !c.s.pendingOps(a.id), 'the answer');
  await c.call('sync.now'); await until(async () => (await c.account()).status.state === 'idle', 'another round'); assert.deepEqual([list(inbox.id), list('inboxes')], [[['RE: Hours?', 2, 1, 2]], [['RE: Hours?', 2, 0, 2]]]);
  await c.call('messages.setRead', c.s.ids({ folder: inbox.id, filter: 'all', sort: 'date', desc: true, conversations: true }, 0, 9), true); await until(() => box.in('inbox').every(m => m.props.isRead), 'the marks'); assert.deepEqual([(await c.folder(a.id, 'inbox')).unread, (await c.folder(c.me, 'inbox')).unread], [0, 2]); assert.ok(c.server.in('inbox').every(m => !m.props.isRead));
  await c.call('accounts.remove', a.id); assert.deepEqual([list(inbox.id), list('inboxes')], [[], [['RE: Hours?', 2, 0, 2]]]); assert.equal(c.s.db.get<{ n: number }>('SELECT COUNT(*) n FROM grouped WHERE id NOT IN (SELECT id FROM messages)')!.n, 0);
});

test('contacts and tasks can’t be kept in it', async t => {
  const c = await start(t); c.server.share(INFO); const a = await c.call<Account>('accounts.addShared', c.me, INFO);
  assert.deepEqual(ownAccounts(await c.call<Account[]>('accounts.list')).filter(x => x.kind === 'graph').map(x => x.id), [c.me]);
  await assert.rejects(c.call('tasks.save', { accountId: a.id, subject: 'Call back', notes: '', done: false, importance: 1, due: null }), refusal(/can’t be kept in a shared mailbox/));
  await assert.rejects(c.call('contacts.save', { accountId: a.id, name: 'Ann', company: '', title: '', emails: [], phones: [], address: '', notes: '' }), refusal(/can’t be kept in a shared mailbox/));
});

// ---- writing from it ---------------------------------------------------------------------------------------
test('a reply comes from the shared address, and Reply All leaves that one out and nobody else', async t => {
  const c = await start(t), { box } = c.server.share(INFO), to = (...a: string[]) => a.map(address => ({ emailAddress: { name: '', address } }));
  const a = await c.call<Account>('accounts.addShared', c.me, INFO); box.add('inbox', { subject: 'Sundays?', toRecipients: to('Info@contoso.com', 'me@contoso.com'), ccRecipients: to('bo@fabrikam.com') }); c.server.add('inbox', { subject: 'Both of us', toRecipients: to('me@contoso.com', INFO) }); await c.call('sync.now');
  await until(() => c.subjects(a.id, 'inbox').length && c.subjects(c.me, 'inbox').length, 'the mail'); const id = (s: string) => c.s.db.get<{ id: number }>('SELECT id FROM messages WHERE subject=?', s)!.id, at = (d: Draft) => [d.accountId, [...d.to, ...d.cc].map(x => x.address)];
  await until(() => c.s.raw(id('Sundays?')) && c.s.raw(id('Both of us')), 'what they say');
  assert.deepEqual(at(await c.call('compose.create', { mode: 'replyAll', sourceId: id('Sundays?') })), [a.id, ['ann@fabrikam.com', 'me@contoso.com', 'bo@fabrikam.com']]);
  assert.deepEqual(at(await c.call('compose.create', { mode: 'reply', sourceId: id('Sundays?') })), [a.id, ['ann@fabrikam.com']]);
  assert.deepEqual(at(await c.call('compose.create', { mode: 'replyAll', sourceId: id('Both of us') })), [c.me, ['ann@fabrikam.com', INFO]]);
  assert.equal((await c.call<Draft>('compose.create', { mode: 'new' })).accountId, c.me, 'nothing goes out in the name of everyone without being asked to');
});

test('what is sent from it goes once, from its address, and is filed there', async t => {
  const c = await start(t), { box } = c.server.share(INFO), a = await c.call<Account>('accounts.addShared', c.me, INFO); await c.send(a.id);
  await until(() => !c.outbox().length && c.subjects(a.id, 'sent').length, 'the copy');
  assert.deepEqual(c.server.delivered.map(d => [/^From: (.*)$/m.exec(d.raw.toString())![1]!.includes(INFO), d.to]), [[true, [ANN.address]]]); assert.deepEqual([c.subjects(a.id, 'sent'), c.subjects(c.me, 'sent'), box.in('sentitems').length], [['Opening hours'], [], 1]);
  assert.equal(c.server.seen(/POST \/me\/sendMail/).length, 0);
});

for (const [copy, theirs, mine] of [['both', 1, 1], ['own', 0, 1], ['none', 1, 0]] as const) test(`where an organisation files copies in its own way (${copy}), there is still one and it isn’t sent again`, async t => {
  const c = await start(t), { box } = c.server.share(INFO, { copy }), a = await c.call<Account>('accounts.addShared', c.me, INFO); await c.send(a.id);
  await until(() => !c.outbox().length && box.in('sentitems').length === theirs, 'it to go'); await c.call('sync.now'); await until(() => c.subjects(a.id, 'sent').length === theirs && c.subjects(c.me, 'sent').length === mine && !c.s.nextOp(a.id), 'the copies'); await new Promise(r => setTimeout(r, 400));
  assert.deepEqual([c.subjects(a.id, 'sent').length, box.in('sentitems').length, c.server.in('sentitems').length, c.server.delivered.length], [theirs, theirs, mine, 1]);
});

test('not allowed to send: says who can change that, and the message waits in the Outbox', async t => {
  const c = await start(t), { rights } = c.server.share(INFO, { send: false }), a = await c.call<Account>('accounts.addShared', c.me, INFO), id = await c.send(a.id);
  await until(() => c.outbox()[0]?.[0] === 'failed', 'the refusal'); assert.match(c.outbox()[0]![1]!, /You can open info@contoso\.com, but you aren't allowed to send from it\. Ask your IT admin to give you Send As or Send on Behalf permission/);
  assert.match(c.s.raw(id)!.toString(), /From nine/); assert.equal(c.server.delivered.length, 0); assert.equal((await c.account()).status.state === 'error', false, 'the mailbox itself is fine');
  rights.send = true; await c.call('compose.retry', id); await until(() => !c.outbox().length, 'another go'); assert.equal(c.server.delivered.length, 1);
});

for (const [size, bytes] of [['small', 1000], ['large', 5 * 2 ** 20]] as const) for (const copy of ['theirs', 'own'] as const) test(`a ${size} message whose answer is lost (copy: ${copy}) isn’t sent twice`, async t => {
  const c = await connect(t), s = c.shared(INFO, { copy }); t.after(() => s.provider.close()); await s.sync();
  const raw = await letter(INFO, [{ name: 'f.bin', mime: 'application/octet-stream', data: randomBytes(bytes) }]); c.server.fail(size === 'large' ? /POST \/me\/.*\/send$/ : /POST \/users\/.*\/sendMail/, 'lose');
  assert.deepEqual(await s.provider.send(raw, envelope), { savedToSent: false, look: true }); assert.equal(c.server.delivered.length, 1);
  // Until it has left the Outbox, asking again changes nothing, also after a restart.
  s.reopen(); assert.deepEqual(await s.provider.send(raw, envelope), { savedToSent: false, look: true }); assert.equal(c.server.delivered.length, 1);
});

test('no answer, and an organisation that files no copies: nobody can tell whether it went, so only the person decides, and it says why', async t => {
  const c = await start(t), { box } = c.server.share(INFO, { copy: 'none' }), a = await c.call<Account>('accounts.addShared', c.me, INFO); await until(async () => (await c.account()).status.state === 'idle', 'the mailbox');
  c.server.fail(/sendMail/, 'lose'); const id = await c.send(a.id), out = async () => (await c.call<MessageDetail | null>('messages.get', id))?.outbox; await until(() => c.outbox()[0]?.[0] === 'uncertain', 'the lost answer'); assert.equal((await out())!.unclear, false);
  for (let i = 0; i < 2; i++) {
    await c.call('compose.retry', id); await until(() => c.outbox()[0]?.[0] === 'uncertain' && /no copy of this message/.test(c.outbox()[0]![1]!), 'the search for it'); assert.equal((await out())!.unclear, true); assert.equal(c.server.delivered.length, 1, 'not without asking');
    // The answer is a decision about this one time only: after another try that nobody heard of, it looks again first.
    if (!i) { c.server.fail(/sendMail/, 'drop'); await c.call('compose.retry', id); await until(() => c.outbox()[0]?.[0] === 'uncertain' && /connection dropped/.test(c.outbox()[0]![1]!), 'the next lost answer'); assert.equal((await out())!.unclear, false); }
  }
  await c.call('compose.retry', id); await until(() => !c.outbox().length && box.in('sentitems').length === 1, 'it to go because the person says so'); assert.equal(c.server.delivered.length, 2);
});

test('Outlookout stopped just after a message has gone: it is filed and nothing else, whatever anybody presses', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-shared-')), later = `${dir}-later`, server = await new GraphServer().start(), c = await start(t, { dir, server }), open = [c]; t.after(async () => { for (const x of open) await x.stop(); await server.close(); for (const d of [dir, later]) rmSync(d, { recursive: true, force: true, maxRetries: 5 }); });
  const { box } = server.share(INFO, { copy: 'none' }), a = await c.call<Account>('accounts.addShared', c.me, INFO); await until(async () => (await c.account()).status.state === 'idle', 'the mailbox'); await c.send(a.id);
  await until(() => server.seen(/GET \/users\/info.*\$filter=internetMessageId/).length, 'the search for a copy'); cpSync(dir, later, { recursive: true }); await open.pop()!.stop(); assert.equal(server.delivered.length, 1); for (const m of box.in('sentitems')) box.remove(m.key);
  const b = await start(t, { dir: later, server }); open.push(b); assert.deepEqual([b.outbox(), b.subjects(a.id, 'sent')], [[], ['Opening hours']]); for (const { id } of b.s.db.all<{ id: number }>('SELECT message_id id FROM outbox')) await b.call('compose.retry', id);
  await until(() => box.in('sentitems').length === 1 && !b.s.nextOp(a.id), 'the copy'); await new Promise(r => setTimeout(r, 1200)); assert.equal(server.delivered.length, 1);
});

test('with yourself in Cc and the shared address in To, Sent Items still gets its copy', async t => {
  const c = await start(t), { box } = c.server.share(INFO, { copy: 'none' }), a = await c.call<Account>('accounts.addShared', c.me, INFO); await until(async () => (await c.account()).status.state === 'idle', 'the mailbox');
  c.server.fail(/sendMail/, r => { const internetMessageId = /^Message-ID: *(.+)$/im.exec(c.server.delivered[0]!.raw.toString())![1]!.trim(); for (const s of [c.server, box]) s.add('inbox', { subject: 'Opening hours', internetMessageId }); return r; });
  await c.send(a.id, { to: [ANN, { name: '', address: INFO }], cc: [{ name: '', address: 'me@contoso.com' }] }); await until(() => box.in('sentitems').length === 1 && c.subjects(a.id, 'sent').length === 1 && !c.s.nextOp(a.id), 'the copy'); assert.equal(c.server.delivered.length, 1);
});

for (const [when, copyAfter] of [['a moment', 1500], ['long', 7000]] as const) test(`the server’s copy that comes ${when} after a message has gone is the only one there is`, async t => {
  const c = await start(t), { box } = c.server.share(INFO, { copyAfter }), a = await c.call<Account>('accounts.addShared', c.me, INFO); await until(async () => (await c.account()).status.state === 'idle', 'the mailbox'); await c.send(a.id);
  await until(() => c.server.delivered.length, 'it to go'); await new Promise(r => setTimeout(r, copyAfter + 500)); await c.call('sync.now'); await until(() => !c.s.nextOp(a.id) && box.in('sentitems').length === 1 && c.subjects(a.id, 'sent').length === 1, 'one copy', 25_000);
  await c.call('sync.now'); await new Promise(r => setTimeout(r, 400)); assert.deepEqual([box.in('sentitems').length, c.subjects(a.id, 'sent').length, box.in('deleteditems').length, c.server.delivered.length], [1, 1, 0, 1]);
});

test('nothing went, and it says so: refused large ones leave no half message behind', async t => {
  const c = await connect(t), s = c.shared(INFO, { send: false }); t.after(() => s.provider.close()); await s.sync();
  await assert.rejects(s.provider.send(await letter(INFO, [{ name: 'f.bin', mime: 'application/octet-stream', data: randomBytes(5 * 2 ** 20) }]), envelope), (e: MailError) => e.kind === 'rejected' && /aren't allowed to send from it/.test(e.message));
  assert.deepEqual([s.box.in('drafts').length, c.server.in('drafts').length, c.server.delivered.length], [0, 0, 0]);
});

/** The files of a message on the server, wherever the stand-in keeps them. */
const filesOf = (m: Msg | undefined) => m ? [...m.inside, ...m.files].map(f => f.name).sort() : [];
const BIG = { name: 'Plans.pdf', mime: 'application/pdf', data: randomBytes(5 * 2 ** 20) };
for (const [copy, theirs, mine] of [['theirs', ['map.txt'], 1], ['both', ['Plans.pdf', 'map.txt'], 1], ['none', ['map.txt'], 0]] as const) test(`files of 3 MB and more go out from the shared address too, and there is one copy in its Sent Items (copy: ${copy})`, async t => {
  const c = await start(t), { box } = c.server.share(INFO, { copy }), a = await c.call<Account>('accounts.addShared', c.me, INFO), d = await c.call<Draft>('compose.create', { mode: 'new', accountId: a.id, to: [ANN] });
  await c.call('compose.attach', d.id, [BIG, { name: 'map.txt', mime: 'text/plain', data: Buffer.from('left, then right') }]); await c.call('compose.save', { ...d, subject: 'Opening hours', html: '<p>From nine</p>' }); await c.call('compose.send', d.id);
  await until(() => c.server.delivered.length === 1 && box.in('sentitems').length === 1 && !c.s.nextOp(a.id), 'it to go and be filed', 20_000); const [went] = c.server.delivered, [there] = box.in('sentitems');
  assert.equal(went!.from, INFO); assert.ok(went!.files.find(f => f.name === BIG.name)!.data.equals(BIG.data)); assert.deepEqual(filesOf(there), theirs); assert.equal(there!.props.isDraft, false); assert.equal(c.server.in('sentitems').length, mine);
  if (theirs.length === 1) assert.match(there!.props.body.content, /These files were sent with this message, but [^]*: Plans\.pdf \(5\.0 MB\)\.[^]*From nine/);
  assert.equal(c.server.in('drafts').length, 0); assert.equal(c.server.seen(/POST \/users\/.*createUploadSession/).length, 0, 'Microsoft refuses that');
  await c.call('sync.now'); await until(() => c.subjects(a.id, 'sent').length === 1 && c.subjects(c.me, 'sent').length === mine, 'both lists'); const kept = c.s.db.get<{ id: number }>("SELECT m.id FROM messages m JOIN folders f ON f.id=m.folder_id WHERE m.account_id=? AND f.role='sent'", a.id)!.id;
  assert.ok((await c.call<MessageDetail>('messages.get', kept)).attachments.some(x => x.name === BIG.name && x.size === BIG.data.length), 'here it is whole');
});

for (const from of ['set', 'never'] as const) test(`a large message whose sender Microsoft ${from === 'set' ? 'only takes when it is told again goes out from the shared address' : 'won’t take doesn’t go out under another name'}`, async t => {
  const c = await connect(t), s = c.shared(INFO, { from }); t.after(() => s.provider.close()); await s.sync(); const raw = await letter(INFO, [BIG]);
  if (from === 'set') { await s.provider.send(raw, envelope); assert.deepEqual(c.server.delivered.map(d => d.from), [INFO]); }
  else { await assert.rejects(s.provider.send(raw, envelope), (e: MailError) => e.kind === 'rejected' && /didn’t take info@contoso\.com as the sender/.test(e.message)); assert.equal(c.server.delivered.length, 0); }
  assert.equal(c.server.in('drafts').length, 0);
});

test('a large message cut off half way is nobody’s draft, goes on from there, and goes away if it is called off', async t => {
  const c = await connect(t), s = c.shared(INFO); t.after(() => s.provider.close()); await c.sync(); await s.sync(); const raw = await letter(INFO, [BIG]);
  const id = s.store.insert(s.account, s.store.role(s.account, 'outbox').id, { subject: 'Opening hours', from: { name: 'Info', address: INFO }, to: [], received: Date.now(), size: raw.length, isRead: true, flag: 0, hasAttachments: true }); s.store.saveBodies([{ id, raw }]); s.store.db.run("INSERT INTO outbox(message_id,account_id,state,send_after,envelope) VALUES(?,?,'queued',0,'{}')", id, s.account);
  const cut = async () => { c.server.fail(/PUT \/upload/, 'drop', Infinity); c.server.fail(/DELETE/, 'drop', Infinity); await assert.rejects(s.provider.send(raw, envelope), (e: MailError & { uncertain?: boolean }) => e.kind === 'offline' && !e.uncertain); c.server.faults = []; };
  await cut(); assert.equal(c.server.in('drafts').length, 1); c.reopen(); s.reopen(); await c.sync(); await c.sync(true); assert.equal(c.in('drafts').length, 0); assert.equal(c.server.in('drafts').length, 1);
  await s.provider.send(raw, envelope); assert.deepEqual([c.server.delivered.length, c.server.in('drafts').length, c.server.seen(/POST \/me\/messages$/).length], [1, 0, 1]);
  c.server.delivered.length = 0; c.store.setKv(`graph:${c.account}:sending:${c.store.message(id)!.content!.hash.slice(0, 32)}`, null); await cut(); s.store.db.run('DELETE FROM outbox'); await c.sync(); assert.deepEqual([c.server.in('drafts').length, c.server.delivered.length], [0, 0]);
});

test('a mailbox somebody can look at but add nothing to: a large message of small files says that, and not that they may not send', async t => {
  const c = await connect(t), s = c.shared(INFO); t.after(() => s.provider.close()); await s.sync(); c.server.fail(/POST \/users\/.*\/messages$/, { status: 403, body: { error: { code: 'ErrorAccessDenied' } } });
  await assert.rejects(s.provider.send(await letter(INFO, [1, 2].map(n => ({ name: `${n}.bin`, mime: 'application/octet-stream', data: randomBytes(2 * 2 ** 20) }))), envelope), (e: MailError) => e.kind === 'rejected' && /not add anything to it.*Full Access/.test(e.message)); assert.equal(c.server.delivered.length, 0);
});

// ---- losing access, and what Microsoft doesn't promise ------------------------------------------------------
test('access taken away: the mail and the changes stay, it says so, and it all goes on when access is back', async t => {
  const c = await start(t), { box, rights } = c.server.share(INFO), keys = [1, 2, 3].map(n => box.add('inbox', { subject: `Question ${n}` })), a = await c.call<Account>('accounts.addShared', c.me, INFO); c.server.add('inbox', { subject: 'Mine' });
  await until(() => c.subjects(a.id, 'inbox').length === 3, 'its mail'); await until(async () => (await c.account()).status.state === 'idle', 'it to be done'); const inbox = await c.folder(a.id, 'inbox');
  rights.open = 'none'; rights.calendar = 'none'; const rows = c.s.page({ folder: inbox.id, filter: 'all', sort: 'date', desc: true }, 0, 9); await c.call('messages.setRead', [rows[0]!.id], true); await c.call('messages.delete', [rows[1]!.id]); const sent = await c.send(a.id);
  await until(async () => (await c.account()).status.state === 'error', 'it to be noticed'); assert.match((await c.account()).status.message!, /no longer have access to info@contoso\.com\. Ask your IT admin to give you Full Access.*so do your changes/);
  await until(() => /no longer have access/.test(c.outbox()[0]?.[1] ?? ''), 'the message'); assert.equal(c.outbox()[0]![0], 'queued', 'it waits like everything else'); assert.ok(c.s.raw(sent));
  const set = await c.call<Draft>('compose.create', { mode: 'new', accountId: a.id, to: [ANN] }); await c.call('compose.save', { ...set, subject: 'At noon', html: '<p>x</p>' }); await c.call('compose.send', set.id, Date.now() + 300); await until(() => c.outbox().every(([state, why]) => state === 'queued' && why), 'the one for a chosen time to be due');
  assert.equal(c.subjects(a.id, 'inbox').length, 2); assert.equal(c.subjects(a.id, 'trash').length, 1); assert.deepEqual(c.s.db.all<{ kind: string }>('SELECT kind FROM ops WHERE account_id=? ORDER BY id', a.id).map(o => o.kind).slice(0, 2), ['read', 'move']);
  assert.equal((await c.account('me@contoso.com')).status.state, 'idle', 'my own goes on as ever');
  for (const id of [a.id, c.me]) { const lost = await c.call<{ mail: number; changes: number }>('accounts.unsaved', id); assert.equal(lost.mail, 2); assert.ok(lost.changes >= 2, 'closing it now would lose these'); }
  rights.open = 'full'; rights.calendar = 'write'; await c.call('sync.now'); await until(async () => (await c.account()).status.state === 'idle' && !c.s.nextOp(a.id), 'it to be back');
  assert.equal(box.in('deleteditems').length, 1); assert.equal(keys.filter(k => box.messages.get(k)!.props.isRead).length, 1); await until(() => c.server.delivered.length === 2 && !c.outbox().length, 'both messages, by themselves');
});

test('only whole answers count: access that ends in the middle of a round deletes nothing here', async t => {
  const c = await connect(t), s = c.shared(INFO); t.after(() => s.provider.close()); for (let n = 0; n < 60; n++) s.box.add(n % 2 ? 'inbox' : 'archive', { subject: `M${n}` }); s.box.addFolder('Orders'); s.box.add('Orders'); await s.sync();
  const before = c.store.stats().messages; assert.equal(before, 61);
  for (const open of ['none', 'some'] as const) { s.rights.open = open; await assert.rejects(s.sync(), (e: MailError) => e.kind === 'closed'); assert.equal(c.store.stats().messages, before); assert.ok(s.folder('Orders')); }
  // One refusal that means nothing, as during changes at Microsoft's end.
  s.rights.open = 'full'; c.server.fail(/users\/.*\/mailFolders\/.*delta/, { status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'x' } } }); await s.sync(); assert.equal(c.store.stats().messages, before);
});

test('the permission taken away by an administrator isn’t taken for lost access', async t => {
  const c = await connect(t), s = c.shared(INFO); t.after(() => s.provider.close()); s.box.add('inbox'); await s.sync(); for (const p of PERMISSIONS.shared) c.server.held.delete(p); c.secret = { ...c.secret, scopes: [...c.server.held].join(' ') }; for (const p of PERMISSIONS.shared) c.server.approved.delete(p);
  await assert.rejects(s.sync(), (e: MailError) => e.kind === 'auth' && /needs your permission again to open info@contoso\.com/.test(e.message)); assert.equal(c.store.stats().messages, 1);
  for (const p of PERMISSIONS.shared) c.server.approved.add(p); await s.sync(); // given back, and nobody has to do anything
});

for (const refuses of [['mail delta'], ['permanentDelete'], ['mail delta', 'permanentDelete', 'calendar delta']] as Rights['refuses'][]) test(`works all the same where Microsoft refuses ${refuses.join(' and ')}`, async t => {
  const c = await connect(t), s = c.shared(INFO, { refuses }), { box } = s; t.after(() => s.provider.close()); const keys = Array.from({ length: 130 }, (_, n) => box.add('inbox', { subject: `M${n}`, receivedDateTime: new Date(Date.now() - n * 60_000).toISOString() })); await s.sync(); await s.sync();
  assert.equal(s.in('inbox').length, 130); box.remove(keys[5]!); box.change(keys[0]!, { isRead: true }); const fresh = box.add('inbox', { subject: 'New' }); await s.sync(); await s.sync();
  assert.equal(s.in('inbox').length, 130); assert.equal(s.msg(keys[5]!), null); assert.equal(s.msg(keys[0]!)!.isRead, true); assert.equal(s.msg(fresh)!.subject, 'New');
  // Deleted for good, one by one and a whole folder. It is gone here and from where it was, and asking doesn't go on for ever.
  const id = (n: number) => s.msg(keys[n]!)!.id; c.store.remove([id(7)], true); c.store.remove([id(8), id(9), id(10)]); await s.sync(); assert.equal(s.in('trash').length, 3 + (box.in('deleteditems').some(m => m.key === keys[7]) ? 1 : 0));
  c.store.emptyFolder(s.folder('trash').id); await s.sync(); await s.sync(); assert.deepEqual([s.in('trash').length, box.in('deleteditems').length, s.in('inbox').length, box.in('inbox').length, c.store.nextOp(s.account) ?? null, s.refused], [0, 0, 126, 126, null, []]);
});

test('its calendar: read, added to and changed, or only read, or left out without a word', async t => {
  const c = await connect(t), s = c.shared(INFO), { box, rights } = s, { Pim } = await import('../../src/engine/store/pim.ts'), pim = new Pim(c.store), day = Math.floor(Date.now() / DAY) * DAY + DAY; t.after(() => s.provider.close());
  const range = () => pim.events(day - 40 * DAY, day + 40 * DAY).map(e => e.subject).sort(), account = () => ({ ...c.store.account(s.account), calendar: c.store.calendarOf(c.store.account(s.account)) }) as Account;
  const key = box.addEvent({ subject: 'Phone rota', start: zone(day), end: zone(day + HOUR) }); await s.sync(); assert.deepEqual(range(), ['Phone rota']); assert.deepEqual([withCalendar([account()]).length, writableCalendars([account()]).length], [1, 1]);
  const made = (subject: string) => ({ accountId: s.account, subject, location: '', notes: '', start: day + 2 * HOUR, end: day + 3 * HOUR, allDay: false, showAs: 'busy' as const, category: '', reminderMinutes: null, attendees: [] });
  pim.saveEvent(made('Open day')); await s.sync(); assert.deepEqual([...box.events.values()].map(e => e.props.subject).sort(), ['Open day', 'Phone rota']); assert.equal(c.server.events.size, 0);
  rights.calendar = 'read'; await s.sync(); assert.equal(account().calendar, 'read'); assert.deepEqual(range(), ['Open day', 'Phone rota']); assert.deepEqual([withCalendar([account()]).length, writableCalendars([account()]).length], [1, 0]);
  assert.throws(() => pim.saveEvent(made('No')), /You can look at the calendar of Info, but not change it/); assert.throws(() => pim.deleteEvent(pim.events(day - DAY, day + DAY)[0]!.id), /not change it/);
  rights.calendar = 'none'; s.statuses.length = 0; await s.sync(); assert.deepEqual(range(), ['Open day', 'Phone rota'], 'refused once can be a bad moment'); await s.sync(); assert.equal(account().calendar, 'none'); assert.deepEqual(range(), []); assert.deepEqual(s.statuses.filter(x => x.state === 'error'), []); assert.equal(withCalendar([account()]).length, 0);
  rights.calendar = 'write'; box.changeEvent(key, { subject: 'Rota' }); await s.sync(); assert.deepEqual(range(), ['Open day', 'Rota']);
});

for (const refuses of ['calendar delta', 'calendar delta later'] as const) test(`its calendar where changes can’t be asked for (${refuses})`, async t => {
  const c = await connect(t), s = c.shared(INFO, { refuses: [refuses] }), { box } = s, { Pim } = await import('../../src/engine/store/pim.ts'), pim = new Pim(c.store), day = Math.floor(Date.now() / DAY) * DAY + DAY; t.after(() => s.provider.close());
  const show = () => pim.events(day - DAY, day + 9 * DAY).map(e => `${e.subject} ${(e.start - day) / DAY}`).sort(), one = box.addEvent({ subject: 'One', start: zone(day), end: zone(day + HOUR) }), series = box.addEvent({ subject: 'Rota', start: zone(day), end: zone(day + HOUR) }, { every: 2, count: 3 });
  await s.sync(); assert.deepEqual(show(), ['One 0', 'Rota 0', 'Rota 2', 'Rota 4']); box.dropEvent(one); box.changeEvent(series, { subject: 'Phones' }); box.cancelOccurrence(series, 1); await s.sync(); assert.deepEqual(show(), ['Phones 0', 'Phones 4']); await s.sync(); assert.deepEqual(show(), ['Phones 0', 'Phones 4']);
  assert.equal(c.store.calendarOf(c.store.account(s.account)), undefined);
});

// ---- the sign-in it shares ----------------------------------------------------------------------------------
test('two mailboxes renew the one sign-in once, and signing in again brings both back', async t => {
  const c = await start(t); c.server.share(INFO).box.add('inbox'); const a = await c.call<Account>('accounts.addShared', c.me, INFO); await until(() => c.subjects(a.id, 'inbox').length, 'its mail'); await until(async () => (await c.call<Account[]>('accounts.list')).every(x => x.status.state === 'idle'), 'both to be done');
  c.server.latency = 60; c.server.expireAccess(); const n = c.server.refreshes; await c.call('sync.now'); await new Promise(r => setTimeout(r, 1200)); assert.equal(c.server.refreshes, n + 1); assert.ok((await c.call<Account[]>('accounts.list')).every(x => x.status.state !== 'auth'));
  c.server.revoked = true; c.server.expireAccess(); await c.call('sync.now'); await until(async () => (await c.call<Account[]>('accounts.list')).filter(x => x.status.state === 'auth').length === 2, 'both to ask'); assert.equal(c.subjects(a.id, 'inbox').length, 1);
  const again = c.call('accounts.allow', a.id, 'shared'); again.catch(() => {}); await until(() => c.opened.length, 'the browser'); const u = new URL(c.opened[0]!); assert.equal(u.searchParams.get('login_hint'), 'me@contoso.com'); for (const p of PERMISSIONS.shared) assert.ok(u.searchParams.get('scope')!.includes(p)); await c.call('accounts.cancelSignIn'); await assert.rejects(again);
  c.server.revoked = false; c.s.updateAccount(c.me, { secret: JSON.stringify({ refreshToken: c.server.refresh, accessToken: c.server.access, expires: Date.now() + HOUR, scopes: [GRAPH_SCOPES, ...PERMISSIONS.shared].join(' ') }) }); c.e.manager.signedIn(c.me);
  await until(async () => (await c.call<Account[]>('accounts.list')).filter(x => x.kind === 'graph').every(x => x.status.state === 'idle'), 'both to be back');
});

test('access that ends while messages are asked about together deletes none of them here', async t => {
  const c = await connect(t), s = c.shared(INFO), keys = [1, 2, 3].map(n => s.box.add('inbox', { subject: `M${n}` })); t.after(() => s.provider.close()); await s.sync(); const before = c.store.stats().messages; assert.equal(before, 3);
  // The list is read again from the top and is one short. Asked about that one, the server says it isn't there, as the mailbox has been shut at that very moment.
  c.store.setFolderState(s.folder('inbox').id, { cursor: null, modseq: null, complete: false }); c.server.fail(/users\/.*messages\/delta/, r => ({ ...r, body: { ...r.body, value: r.body.value.filter((m: { id: string }) => m.id !== s.box.id(keys[1]!)) } }));
  c.server.fail(/GET \/users\/.*\/messages\/[^/?]+\?\$select=parentFolderId$/, () => { s.rights.open = 'some'; return { status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'x' } } }; });
  await assert.rejects(s.sync(), (e: MailError) => e.kind === 'closed'); assert.equal(c.store.stats().messages, before);
});

test('the permission for shared mailboxes taken back: one’s own mailbox goes on, and signing in again doesn’t ask for it', async t => {
  const c = await start(t), { box } = c.server.share(INFO); box.add('inbox'); const a = await c.call<Account>('accounts.addShared', c.me, INFO), own = () => c.account('me@contoso.com'); await until(async () => c.subjects(a.id, 'inbox').length && (await own()).status.state === 'idle', 'both');
  for (const p of PERMISSIONS.shared) c.server.approved.delete(p); c.server.expireAccess(); c.server.add('inbox', { subject: 'Still here' }); await c.call('sync.now');
  await until(async () => (await c.account()).status.state === 'auth', 'the shared one to ask'); assert.match((await c.account()).status.message!, /needs your permission again to open info@contoso\.com/); await until(() => c.subjects(c.me, 'inbox').includes('Still here'), 'my new mail'); assert.notEqual((await own()).status.state, 'auth');
  const asks = async (id: string) => { c.opened.length = 0; const p = c.call('accounts.reauth', id); p.catch(() => {}); await until(() => c.opened.length, 'the browser'); await c.call('accounts.cancelSignIn'); await assert.rejects(p); return new URL(c.opened[0]!).searchParams.get('scope')!.split(' '); };
  const mine = await asks(c.me), shared = await asks(a.id); for (const p of GRAPH_SCOPES.split(' ')) assert.ok(mine.includes(p) && shared.includes(p), p); for (const p of PERMISSIONS.shared) assert.deepEqual([mine.includes(p), shared.includes(p)], [false, true], p);
  for (const p of PERMISSIONS.shared) c.server.approved.add(p); await c.call('sync.now'); await until(async () => (await c.account()).status.state === 'idle', 'it to come back by itself');
});

test('a rule that files into it takes the whole message there, or leaves it as it was and says so', async t => {
  const c = await start(t), { box } = c.server.share(INFO), a = await c.call<Account>('accounts.addShared', c.me, INFO), to = await c.folder(a.id, 'inbox'); await until(async () => (await c.call<Account[]>('accounts.list')).every(x => x.status.state === 'idle') && c.s.role(c.me, 'inbox').remoteId, 'both');
  const rule = await c.call<{ id: number }>('rules.save', { name: 'For the desk', enabled: true, stop: true, conditions: { subject: 'Hours' }, actions: { moveTo: to.id, markRead: true, flag: true } }); await c.call('sync.now'); await until(() => c.s.role(c.me, 'inbox').complete, 'my Inbox');
  c.server.add('inbox', { subject: 'Hours on Sunday' }); await c.call('sync.now'); await until(() => box.in('inbox').length === 1 && c.server.in('deleteditems').length === 1, 'it to be there'); assert.deepEqual([c.subjects(a.id, 'inbox'), c.subjects(c.me, 'inbox'), box.in('inbox')[0]!.props.isRead], [['Hours on Sunday'], [], true]);
  c.server.fail(/\$value/, { status: 403, body: { error: { code: 'ErrorAccessDenied' } } }, Infinity); const key = c.server.add('inbox', { subject: 'Hours on Monday' }); await c.call('sync.now');
  await until(() => c.s.vault.events.some(e => /The rule “For the desk” could not do its work with “Hours on Monday”, so that is still where it was\. It hasn’t been downloaded/.test(e.text)), 'to be told'); const m = c.s.page({ folder: c.s.role(c.me, 'inbox').id, filter: 'all', sort: 'date', desc: true }, 0, 9);
  assert.deepEqual(m.map(x => [x.subject, x.isRead, x.flag]), [['Hours on Monday', false, 0]]); assert.equal(c.s.nextOp(c.me), null); assert.equal(c.server.messages.get(key)!.props.isRead, false);
  c.server.faults = []; await c.call('sync.now'); assert.equal(await c.call('rules.run', rule.id, c.s.role(c.me, 'inbox').id), 1, 'Run now downloads it first'); await until(() => box.in('inbox').length === 2, 'the second one'); assert.deepEqual(c.subjects(c.me, 'inbox'), []);
});

test('renamed here, it still writes under its own name', async t => {
  const c = await start(t); c.server.share(INFO, { name: 'Contoso Info' }); const a = await c.call<Account>('accounts.addShared', c.me, INFO); await c.call('accounts.update', a.id, { name: 'The one with all the questions' }); assert.equal((await c.account()).name, 'The one with all the questions');
  await c.send(a.id); await until(() => c.server.delivered.length, 'it to go'); assert.match(c.server.delivered[0]!.raw.toString(), /^From: "?Contoso Info"? <info@contoso\.com>/m); assert.equal(c.s.db.get<{ n: string }>('SELECT from_name n FROM messages WHERE account_id=?', a.id)!.n, 'Contoso Info');
});

test('where somebody may only read, each kind of change is noted once, however much they do', async t => {
  const c = await start(t), { box } = c.server.share(INFO); for (let n = 0; n < 3; n++) box.add('inbox', { subject: `Question ${n}` }); const a = await c.call<Account>('accounts.addShared', c.me, INFO); await until(() => c.subjects(a.id, 'inbox').length === 3, 'its mail'); c.server.fail(/(PATCH|POST) \/users\/.*messages/, { status: 403, body: { error: { code: 'ErrorAccessDenied' } } }, Infinity);
  for (const m of c.s.page({ folder: (await c.folder(a.id, 'inbox')).id, filter: 'all', sort: 'date', desc: true }, 0, 9)) { await c.call('messages.setRead', [m.id], true); await c.call('messages.setFlag', [m.id], 1); await until(() => !c.s.pendingOps(a.id), 'the refusal'); }
  assert.deepEqual(c.s.vault.events.flatMap(e => /^(.*) could not be saved to info@contoso\.com/.exec(e.text)?.[1] ?? []).sort(), ['A flag', 'Marking a message as read or unread']);
});

for (const whose of ['shared', 'own'] as const) test(`a draft the server won’t have (${whose} mailbox) stays here in its latest version, says so, counts as something to lose, and can be sent`, async t => {
  const c = await start(t), x = c.server.share(INFO), a = whose === 'own' ? await c.account('me@contoso.com') : await c.call<Account>('accounts.addShared', c.me, INFO), box = whose === 'own' ? c.server : x.box; await until(async () => (await c.account(a.email)).status.state === 'idle', 'the mailbox');
  const d = await c.call<Draft>('compose.create', { mode: 'new', accountId: a.id, to: [ANN] }), unsaved = () => c.call('accounts.unsaved', c.me), drafts = () => c.s.page({ folder: c.s.role(a.id, 'drafts').id, filter: 'all', sort: 'date', desc: true }, 0, 9);
  assert.deepEqual(await unsaved(), { mail: 0, kept: 0, changes: 0 }, 'nothing has been written yet'); await c.call('compose.save', { ...d, subject: 'First', html: '<p>one</p>' }); assert.deepEqual(await unsaved(), { mail: 0, kept: 1, changes: 0 });
  await c.call('compose.close', d.id); await until(() => box.in('drafts').length === 1 && !c.s.nextOp(a.id), 'the first version'); assert.deepEqual(await unsaved(), { mail: 0, kept: 0, changes: 0 });
  if (whose === 'own') c.server.fail(/POST \/me\/messages$/, { status: 413, body: { error: { code: 'ErrorMessageSizeExceeded' } } });
  const again = await c.call<Draft>('compose.load', d.id); await c.call('compose.attach', d.id, [BIG]); await c.call('compose.save', { ...again, subject: 'Second', html: '<p>two</p>' }); assert.deepEqual(await unsaved(), { mail: 0, kept: 1, changes: 0 }); await c.call('compose.close', d.id);
  await until(() => c.s.vault.events.some(e => /^A draft \(“Second”\) could not be saved to .*, so it is only on this computer\./.test(e.text)), 'to be told'); for (let n = 0; n < 2; n++) { const at = Date.now(); await c.call('sync.now'); await until(async () => ((await c.account(a.email)).status.lastSync ?? 0) >= at, 'another round'); }
  const detail = await c.call<MessageDetail>('messages.get', d.id); assert.match(detail.onlyHere!, whose === 'own' ? /larger than your organisation/ : /files of 3 MB or more be kept in a shared mailbox\. You can still send it\./); assert.deepEqual([detail.subject, detail.attachments.map(f => f.name)], ['Second', [BIG.name]]);
  assert.deepEqual(drafts().map(m => m.subject).sort(), ['First', 'Second'], 'what the server has is an earlier version'); assert.deepEqual(await unsaved(), { mail: 0, kept: 1, changes: 0 });
  const last = await c.call<Draft>('compose.load', d.id); assert.equal(last.subject, 'Second'); await c.call('compose.send', d.id); await until(() => c.server.delivered.length === 1 && box.in('drafts').length === 0 && drafts().length === 0, 'it to go, and the earlier version with it', 60_000); // it waits for the server's copy first, and then for the next round
});

test('removing it touches nothing else, and removing the account that opens it takes it along', async t => {
  const c = await start(t), { box } = c.server.share(INFO); box.add('inbox'); c.server.add('inbox'); let a = await c.call<Account>('accounts.addShared', c.me, INFO); await until(() => c.subjects(a.id, 'inbox').length && c.subjects(c.me, 'inbox').length, 'the mail');
  await c.call('accounts.remove', a.id); assert.equal(await c.account(), undefined); assert.equal(c.subjects(c.me, 'inbox').length, 1); assert.equal(box.messages.size, 1);
  a = await c.call<Account>('accounts.addShared', c.me, INFO); await until(() => c.subjects(a.id, 'inbox').length, 'the mail again'); await c.call('accounts.remove', c.me);
  assert.deepEqual((await c.call<Account[]>('accounts.list')).map(x => x.kind), ['local']); await until(() => c.s.stats().messages === 0, 'it to be cleared out'); assert.deepEqual([box.messages.size, c.server.messages.size], [1, 1], 'nothing happens to the mail itself');
});

for (const backup of [false, true]) test(`with the index lost ${backup ? 'and the backup older than the shared mailbox' : 'and no backup'}, it comes back as what it is, with its mail and without its owner’s`, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-shared-')), server = await new GraphServer().start(), a1 = await start(t, { dir, server }); t.after(async () => { await server.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const { box } = server.share(INFO); box.add('inbox', { subject: 'Sundays?' }); server.add('inbox', { subject: 'Mine' }); if (backup) { await until(() => a1.subjects(a1.me, 'inbox').length, 'my mail'); await a1.call('health.backup'); }
  const a = await a1.call<Account>('accounts.addShared', a1.me, INFO); await until(() => a1.subjects(a.id, 'inbox').length && a1.s.db.get('SELECT 1 FROM messages WHERE account_id=? AND content_hash IS NOT NULL', a.id), 'the mail'); await a1.stop();
  for (const f of [...INDEXES.flatMap(f => [f, `${f}-wal`, `${f}-shm`]), 'search.db', 'search.db-wal', 'search.db-shm']) rmSync(path.join(dir, f), { force: true });
  const b = await start(t, { dir, server }); await until(async () => (await b.call<Account[]>('accounts.list')).filter(x => x.kind === 'graph' && x.status.state === 'idle').length === 2 && b.subjects(a.id, 'inbox').length === 1 && b.subjects(b.me, 'inbox').length === 1, 'everything to be back');
  const back = await b.account(); assert.deepEqual([back.id, back.config.sharedFrom, b.me], [a.id, a1.me, a1.me]); assert.deepEqual([b.subjects(a.id, 'inbox'), b.subjects(b.me, 'inbox'), b.s.inboxes().includes((await b.folder(a.id, 'inbox')).id)], [['Sundays?'], ['Mine'], false]);
  assert.deepEqual([box.messages.size, server.messages.size], [1, 1], 'and nothing was put on the server twice'); await b.stop();
});

test('removing an account closes its shared mailboxes in the same moment, so nothing in between can leave one behind', async t => {
  const c = await connect(t), s = c.shared(INFO); s.box.add('inbox'); c.server.add('inbox'); await c.sync(); await s.sync(); const going = c.store.removeAccount(c.account);
  assert.deepEqual(c.store.accounts().map(a => a.kind), ['local'], 'also if Outlookout is stopped here'); await going; assert.equal(c.store.db.get<{ n: number }>("SELECT COUNT(*) n FROM accounts WHERE kind='graph'")!.n, 0);
});

test('the instructions name every permission that is asked for, and their link asks for all of them', () => {
  const text = readFileSync(path.join(import.meta.dirname, '../../docs/MICROSOFT-365.md'), 'utf8').replaceAll('\r\n', '\n'); assert.ok(text.includes(`\n${adminConsentUrl('YOUR-CLIENT-ID')}\n`));
  for (const p of [...GRAPH_SCOPES.split(' '), ...PERMISSIONS.shared]) assert.ok(text.includes(`\`${p}\``), p);
});

// ---- the sample -----------------------------------------------------------------------------------------------
test('in the sample there is a shared mailbox to open, which isn’t there before', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-shared-')), e = createEngine({ dataDir: dir, demo: true, emit: () => {}, encrypt: async x => x, decrypt: async x => x, openUrl: async () => {}, onFatal: x => { throw x; } }), call = <R = any>(m: string, ...a: unknown[]) => e.call(m, a) as Promise<R>;
  t.after(async () => { await e.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }); await e.start(); const list = () => call<Account[]>('accounts.list'), before = await list(), work = before.find(a => a.email === 'you@harrowfinch.example')!, home = before.find(a => a.email === 'robin@finchfamily.example')!;
  assert.ok(before.every(a => !a.config.sharedFrom)); assert.deepEqual([await call('accounts.can', work.id, 'shared'), await call('accounts.can', home.id, 'shared')], ['yes', 'no']);
  await assert.rejects(call('accounts.addShared', work.id, 'sales@harrowfinch.example'), refusal(/enquiries@harrowfinch\.example/)); await assert.rejects(call('accounts.addShared', home.id, 'enquiries@harrowfinch.example')); assert.equal((await list()).length, before.length);
  const n = e.store.stats().messages, a = await call<Account>('accounts.addShared', work.id, 'Enquiries@harrowfinch.example'); assert.deepEqual([a.name, a.email, a.config.sharedFrom], ['Enquiries', 'enquiries@harrowfinch.example', work.id]);
  const inbox = e.store.role(a.id, 'inbox'); assert.ok(inbox.unread > 0 && e.store.role(a.id, 'sent').total > 0); assert.ok(e.store.page({ folder: inbox.id, filter: 'all', sort: 'date', desc: true }, 0, 50).every(m => m.received <= Date.now())); assert.ok(!e.store.inboxes().includes(inbox.id));
  await assert.rejects(call('accounts.addShared', work.id, 'enquiries@harrowfinch.example'), refusal(/open already/)); assert.ok((await call<CalendarEvent[]>('events.range', Date.now(), Date.now() + 5 * DAY)).some(x => x.accountId === a.id));
  await call('accounts.remove', a.id); await until(() => e.store.stats().messages === n, 'it to go'); assert.equal((await list()).length, before.length);
});
