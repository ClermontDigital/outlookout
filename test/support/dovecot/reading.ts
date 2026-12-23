import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { ImapFlow } from 'imapflow';
import type { MailError } from '../../../src/engine/provider.ts';
import { app, matches, newUser, until } from './app.ts';
import { startDovecot, type Flavour, type Seed } from './server.ts';

const DAY = 86_400_000;
const many = (n: number, over: (i: number) => Seed = () => ({})) => Array.from({ length: n }, (_, i): Seed => ({ subject: `m${i + 1}`, id: `m${i + 1}`, date: Date.now() - (n - i) * 60_000, flags: i % 3 ? 'S' : '', ...over(i) }));

/** Everything another program or the network can do to the mail being read, on a given kind of server. */
export async function reading(flavour: Flavour) {
  const s = await startDovecot(flavour), skip = typeof s === 'string' ? s : false, server = s as Exclude<typeof s, string>, full = flavour === 'full', top = full ? '' : 'INBOX.';
  after(() => skip || server.stop());

  test('a wrong password is explained and not retried as a network problem', { skip }, async t => {
    const a = app(t, server, newUser()); a.secret = { password: 'wrong' };
    await assert.rejects(a.sync(), (e: MailError) => e.kind === 'auth' && /didn't accept the user name or password/.test(e.message));
  });

  test('the first download brings everything, newest first, and says how far along it is', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(3000)); await server.seed(u, 'Clients/Smith & Co', many(20)); await server.seed(u, 'Archív', many(3));
    const a = app(t, server, u); let firstPage: string[] = [];
    a.onBreathe = () => { if (!firstPage.length) firstPage = a.subjects('Inbox'); };
    await a.sync();
    assert.equal(firstPage.length, 250); assert.ok(firstPage.includes('m3000') && firstPage.includes('m2751'));
    assert.ok(a.arrived.every(x => x.first)); assert.equal(a.arrived[0]!.folder, 'Inbox'); assert.ok(a.progress.includes('3000/3023') || a.progress.includes('3000/3000'), a.progress.join());
    const f = a.folder('Smith & Co'); assert.equal(a.store.folder(f.parentId!).name, 'Clients'); assert.equal(f.complete, true);
    assert.equal(a.folder('Archív').parentId, null); if (full) { assert.equal(a.folder('Sent').role, 'sent'); assert.equal(a.folder('Trash').role, 'trash'); }
    await matches(a, await server.other(u));
  });

  test('details: date received, sender, importance, attachments, categories, replied and forwarded', { skip }, async t => {
    const u = newUser(), received = Date.now() - 3 * DAY, c = await server.other(u);
    await c.append('INBOX', 'From: =?utf-8?Q?Zo=C3=AB_K?= <zoe@example.com>\r\nTo: me@example.com\r\nReply-To: desk@example.com\r\nSubject: =?utf-8?B?8J+RiyBIaQ==?=\r\nMessage-ID: <x@example.com>\r\nDate: Mon, 6 Jan 2020 10:00:00 +0000\r\nReferences: <a@example.com>\r\n <b@example.com>\r\nImportance: high\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: application/pdf; name="plan.pdf"\r\nContent-Disposition: attachment; filename="plan.pdf"\r\n\r\nxx\r\n--b--\r\n', ['\\Seen', '\\Answered', '$Forwarded', 'Blue_20category'], new Date(received));
    const a = app(t, server, u); await a.sync();
    const m = a.find('Inbox', '👋 Hi');
    assert.deepEqual([m.from_name, m.importance, m.has_attachments, m.is_answered, m.is_forwarded, JSON.parse(m.categories)], ['Zoë K', 2, 1, 1, 1, ['Blue category']]);
    assert.equal(Math.floor(m.received / 1000), Math.floor(received / 1000));
    assert.equal(a.store.recipients(m.id).replyTo[0]!.address, 'desk@example.com');
    assert.match((await a.provider.fetchBody(a.store.message(m.id)!)).toString(), /plan\.pdf/);
  });

  test('a download cut off again and again carries on where it stopped', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(2000));
    const a = app(t, server, u); let cuts = 0;
    a.onBreathe = () => { if (cuts < 4) { cuts++; server.wire.budget = 60_000; } };
    await a.sync(); assert.equal(cuts, 4);
    assert.equal(a.arrived.reduce((n, x) => n + x.ids.length, 0), 2000, 'nothing fetched twice');
    await matches(a, await server.other(u));
  });

  test('closing the program halfway and starting it again finishes the download without doubling anything', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(1500));
    const a = app(t, server, u); let pages = 0;
    a.onBreathe = () => { if (++pages === 4) a.stop.abort(); };
    await assert.rejects(a.sync());
    const had = a.rows('Inbox').length; assert.ok(had >= 500 && had < 1500, `${had}`);
    const c = await server.other(u); await c.append('INBOX', 'Subject: meanwhile\r\nMessage-ID: <meanwhile@example.com>\r\n\r\nx'); await c.mailboxOpen('INBOX'); await c.messageDelete('1,1490', { uid: true }); await c.messageFlagsAdd('1499', ['\\Flagged'], { uid: true });
    await a.close(); a.onBreathe = () => {}; a.open(); a.arrived = [];
    await a.sync();
    assert.ok(a.subjects('Inbox').includes('meanwhile')); assert.equal(a.rows('Inbox').length, 1499);
    await matches(a, c);
  });

  test('changes made elsewhere show up: new, read, flagged, deleted, moved, categories', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(600)); await server.seed(u, 'Work', []);
    const a = app(t, server, u, { sweepMs: 0 }), c = await server.other(u); await a.sync();
    await c.mailboxOpen('INBOX');
    await c.messageFlagsAdd('1:10', ['\\Seen'], { uid: true }); await c.messageFlagsRemove('11:20', ['\\Seen'], { uid: true }); await c.messageFlagsAdd('5', ['\\Flagged', 'Red_20category'], { uid: true }); await c.messageFlagsAdd('6', ['$Complete'], { uid: true });
    await c.messageDelete('30:40', { uid: true }); await c.messageMove('50:60', `${top}Work`, { uid: true }); await c.append('INBOX', 'Subject: brand new\r\nMessage-ID: <new@example.com>\r\n\r\nx');
    const kept = a.find('Inbox', 'm50'); a.store.saveBodies([{ id: kept.id, raw: Buffer.from('Subject: m50\r\n\r\nkept') }]); a.arrived = [];
    await a.sync();
    assert.deepEqual(a.arrived.find(x => x.folder === 'Inbox'), { ids: [a.find('Inbox', 'brand new').id], folder: 'Inbox', first: false });
    assert.deepEqual(JSON.parse(a.find('Inbox', 'm5').categories), ['Red category']); assert.equal(a.find('Inbox', 'm6').flag, 2);
    await matches(a, c);
    a.arrived = []; for (let i = 0; i < 3; i++) await a.sync(i % 2 === 1); assert.deepEqual(a.arrived, []); await matches(a, c);
  });

  test('new mail is announced within a moment, and waiting stops when asked', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(5));
    const a = app(t, server, u), c = await server.other(u); await a.sync();
    const began = Date.now(), waiting = a.provider.wait(20_000, new AbortController().signal);
    setTimeout(() => void c.append('INBOX', 'Subject: ping\r\n\r\nx'), 300); // announced on a modern server, noticed by asking on an old one
    await waiting; const took = Date.now() - began; assert.ok(took > 250 && took < 3000, `${took} ms`);
    a.arrived = []; await a.sync(true); assert.equal(a.arrived.length, 1); assert.equal(a.find('Inbox', 'ping').is_read, 0);
    const calm = Date.now(); await a.provider.wait(400, new AbortController().signal); assert.ok(Date.now() - calm >= 390, 'no pointless wake-ups');
    await c.mailboxOpen('INBOX'); const read = a.provider.wait(20_000, new AbortController().signal); setTimeout(() => void c.messageFlagsAdd('1:*', ['\\Seen'], { uid: true }), 100);
    await read; await a.sync(true); await matches(a, c);
    const stop = new AbortController(), stopped = Date.now(); setTimeout(() => stop.abort(), 50); await a.provider.wait(20_000, stop.signal); assert.ok(Date.now() - stopped < 1000);
    await a.sync(true); await a.sync(); await matches(a, c);
  });

  test('mail that arrives while another folder is open is found straight after', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(5)); await server.seed(u, 'Work', many(2)); const a = app(t, server, u), c = await server.other(u); await a.sync(); await a.sync(true);
    a.store.setRead([a.find('Work', 'm1').id], false); a.store.setRead([a.find('Work', 'm2').id], false); await a.flush(); // the connection is now in Work
    await c.append('INBOX', 'Subject: quietly\r\n\r\nx'); const began = Date.now(); await a.provider.wait(10_000, new AbortController().signal); assert.ok(Date.now() - began < 1000); await a.sync(true); assert.ok(a.subjects('Inbox').includes('quietly'));
    a.store.setFlag([a.find('Work', 'm1').id], 1); await a.flush(); await c.append('INBOX', 'Subject: again\r\n\r\nx'); a.store.setFlag([a.find('Inbox', 'm1').id], 1); await a.flush(); // and now back in the Inbox, for something else
    await a.sync(true); assert.ok(a.subjects('Inbox').includes('again')); await a.sync(); await matches(a, c);
  });

  test('mail arriving in the middle of a long download of another folder is not kept waiting', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(5)); await server.seed(u, 'Big', many(1500));
    const a = app(t, server, u, { inboxMs: 0 }), c = await server.other(u); let page = 0, seenAt = 0;
    a.onBreathe = async () => { page++; if (page === 5) await c.append('INBOX', 'Subject: urgent\r\n\r\nx'); if (!seenAt && a.subjects('Inbox').includes('urgent')) seenAt = a.rows('Big').length; };
    await a.sync(); assert.ok(seenAt > 0 && seenAt < 1500, `after ${seenAt}`);
    assert.equal(a.arrived.find(x => x.ids.includes(a.find('Inbox', 'urgent').id))!.first, false);
    await matches(a, c);
  });

  test('the server renumbering a folder keeps the mail already here', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'Work', many(400));
    const a = app(t, server, u), c = await server.other(u); await a.sync();
    const m = a.find('Work', 'm7'); a.store.saveBodies([{ id: m.id, raw: Buffer.from('Subject: m7\r\n\r\nkept') }]);
    await c.mailboxDelete(`${top}Work`); await c.mailboxCreate(`${top}Work`); await server.seed(u, 'Work', many(300).reverse());
    a.arrived = []; await a.sync();
    const now = a.find('Work', 'm7'); assert.equal(now.id, m.id); assert.notEqual(now.uid, m.uid); assert.equal(a.store.raw(m.id)!.toString().includes('kept'), true);
    assert.deepEqual(a.arrived.flatMap(x => x.ids), [], 'nothing is downloaded again or called new'); assert.equal(a.rows('Work').length, 300);
    await matches(a, c);
  });

  test('folders added, renamed and removed elsewhere', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'Old', many(3));
    const a = app(t, server, u), c = await server.other(u); await a.sync();
    const deep = `${top}${['Projects', '2026', 'Plans'].join(full ? '/' : '.')}`; await c.mailboxCreate(deep); await c.append(deep, 'Subject: plan\r\n\r\nx'); await c.mailboxDelete(`${top}Old`);
    await a.sync(); assert.deepEqual(a.subjects('Plans'), ['plan']); assert.equal(a.store.folders(a.id).some(f => f.name === 'Old'), false);
    await matches(a, c);
  });

  test('mail another program has marked as deleted stays out of sight', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(10));
    const a = app(t, server, u), c = await server.other(u); await a.sync(); await c.mailboxOpen('INBOX');
    await c.messageFlagsAdd('3', ['\\Deleted'], { uid: true }); await a.sync(); assert.equal(a.rows('Inbox').length, 9); await matches(a, c);
    await a.sync(); await c.mailboxOpen('INBOX'); assert.ok(await c.messageFlagsRemove('3', ['\\Deleted'], { uid: true })); await a.sync(); assert.equal(a.rows('Inbox').length, 10); await matches(a, c);
  });

  test('many messages\' contents at once, and one that has gone', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(120, i => ({ body: `body of ${i + 1}.` })));
    const a = app(t, server, u), c = await server.other(u); await a.sync(); await c.mailboxOpen('INBOX'); await c.messageDelete('60', { uid: true });
    const list = a.rows('Inbox').map(r => a.store.message(r.id)!), got = await Promise.allSettled(list.map(m => a.provider.fetchBody(m)));
    got.forEach((g, i) => { if (list[i]!.uid === 60) assert.equal(g.status === 'rejected' && g.reason.kind, 'gone'); else assert.ok(g.status === 'fulfilled' && g.value.toString().includes(`body of ${list[i]!.uid}.`)); });
  });

  test('one message the server can\'t hand over doesn\'t hold back those asked for along with it', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(9)); const a = app(t, server, u); await a.sync();
    const c = await (a.provider as unknown as { content: { get(): Promise<ImapFlow> } }).content.get(), fetch = c.fetch.bind(c);
    c.fetch = async function* (range, ...rest) {
      if (String(range).split(',').some(r => { const [x, y = x] = r.split(':').map(Number); return x! <= 3 && y! >= 3; })) throw Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'This message is damaged' });
      yield* fetch(range, ...rest);
    };
    const list = a.rows('Inbox'), got = await Promise.allSettled(list.map(m => a.provider.fetchBody(a.store.message(m.id)!)));
    assert.deepEqual(got.map((g, i) => g.status === 'fulfilled' ? 'here' : `${list[i]!.uid} ${g.reason.kind}`), list.map(m => m.uid === 3 ? '3 rejected' : 'here'));
  });

  test('a connection that has silently died is noticed and replaced', { skip }, async t => {
    const u = newUser(); await server.seed(u, 'INBOX', many(5));
    const a = app(t, server, u), c = await server.other(u); await a.sync();
    server.wire.cut(); await c.append('INBOX', 'Subject: after\r\n\r\nx'); await a.sync(true); assert.ok(a.subjects('Inbox').includes('after'));
    const waiting = a.provider.wait(20_000, new AbortController().signal); setTimeout(() => server.wire.cut(), 100); await waiting;
    await a.sync(true); await until('the lists match', () => matches(a, c).then(() => true, () => false));
  });
}
