import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Composer } from '../../src/engine/compose.ts';
import { Manager } from '../../src/engine/manager.ts';
import { buildMail, newMessageId, parseMail } from '../../src/engine/mime.ts';
import { MailError } from '../../src/engine/provider.ts';
import { sha256 } from '../../src/engine/store/content.ts';
import type { OutlookoutEvent } from '../../src/shared/types.ts';
import { GraphProvider } from '../../src/engine/sync/graph.ts';
import { connect, type Connected } from '../support/graph-server.ts';

const me = { name: 'Me', address: 'me@contoso.com' }, MB = 2 ** 20;
type Files = Parameters<typeof buildMail>[0]['files'];
const mail = (files: Files = [], p: Partial<Parameters<typeof buildMail>[0]> = {}) => buildMail({ from: me, to: [{ name: 'Ann', address: 'ann@fabrikam.com' }], cc: [], bcc: [{ name: '', address: 'quiet@fabrikam.com' }], subject: 'Plans', html: '<p>Hello</p>', importance: 2, readReceipt: true, messageId: newMessageId(me.address), inReplyTo: '<first@fabrikam.com>', references: ['<first@fabrikam.com>'], files, ...p });
const envelope = { from: me.address, to: ['ann@fabrikam.com', 'quiet@fabrikam.com'] };
const uncertain = (e: any) => e instanceof MailError && e.kind === 'offline' && (e as any).uncertain === true;
/** It has looked, and there is nothing to go by. */
const unclear = (e: any) => uncertain(e) && e.unclear === true;
const noted = (c: Connected, raw: Buffer) => `graph:${c.account}:sending:${sha256(raw).slice(0, 32)}`;
/** As if the last try had been that long ago. */
const later = (c: Connected, raw: Buffer, minutes: number) => { const [how, at] = c.store.kv(noted(c, raw))!.split(' '); assert.equal(how, 'direct'); c.store.setKv(noted(c, raw), `direct ${Number(at) - minutes * 60_000}`); };
const until = async (done: () => unknown, what: string, ms = 15_000) => { for (const end = Date.now() + ms; !done();) { if (Date.now() > end) assert.fail(`Waited too long for ${what}`); await new Promise(r => setTimeout(r, 20)); } };
const draftIn = (c: Connected, raw: Buffer) => { const f = c.store.role(c.account, 'drafts'); const id = c.store.insert(c.account, f.id, { subject: 'Plans', from: me, to: [], received: Date.now(), size: raw.length, isRead: true, flag: 0, isDraft: true, hasAttachments: false }); c.store.saveBodies([{ id, raw }]); return id; };

test('sends a message exactly as written, hidden recipients included, and finds it in Sent Items', async t => {
  const c = await connect(t), { server } = c; await c.sync();
  const raw = await mail([{ name: 'a.txt', mime: 'text/plain', data: Buffer.from('attached') }]);
  assert.deepEqual(await c.provider.send(raw, envelope), { savedToSent: true });
  assert.deepEqual(server.delivered.map(d => [d.to, d.raw.equals(raw)]), [[envelope.to, true]]);
  await c.sync(true);
  const [m] = c.in('sent'); assert.equal(m!.subject, 'Plans'); assert.equal(m!.isRead, true); assert.equal(c.in('drafts').length, 0);
  assert.equal(c.store.stats().messages, 1);
});

test('large attachments go up in pieces and arrive whole, with the message otherwise untouched', async t => {
  const c = await connect(t), { server } = c; await c.sync();
  const big = randomBytes(9 * MB), middling = randomBytes(2.5 * MB), small = Buffer.from('small'), picture = randomBytes(2000);
  const raw = await mail([{ name: 'Réport Q1.pdf', mime: 'application/pdf', data: big }, { name: 'photo.jpg', mime: 'image/jpeg', data: middling }, { name: 'note.txt', mime: 'text/plain', data: small }, { name: 'logo.png', mime: 'image/png', cid: 'logo@x', data: picture }]);
  server.requests = [];
  assert.deepEqual(await c.provider.send(raw, envelope), { savedToSent: true });
  const [d] = server.delivered, p = await parseMail(d!.raw), arrived = new Map([...p.parts, ...d!.files].map(f => [f.name, f.data]));
  assert.equal(server.delivered.length, 1); assert.deepEqual(d!.to, envelope.to);
  assert.deepEqual([...arrived.keys()].sort(), ['Réport Q1.pdf', 'logo.png', 'note.txt', 'photo.jpg']);
  assert.ok(arrived.get('Réport Q1.pdf')!.equals(big) && arrived.get('photo.jpg')!.equals(middling) && arrived.get('note.txt')!.equals(small) && arrived.get('logo.png')!.equals(picture));
  assert.deepEqual([p.subject, p.importance, p.inReplyTo, p.references, p.messageId, p.header('disposition-notification-to')], ['Plans', 2, '<first@fabrikam.com>', ['<first@fabrikam.com>'], (await parseMail(raw)).messageId, me.address]);
  await c.sync(); assert.equal(c.in('drafts').length, 0); assert.equal(c.in('sent').length, 1);
});

test('too large for Microsoft 365: says so plainly and leaves nothing behind', async t => {
  const c = await connect(t), { server } = c; await c.sync();
  const signed = Buffer.from(`From: me@contoso.com\r\nTo: ann@fabrikam.com\r\nContent-Type: multipart/signed; boundary=b; protocol="application/pkcs7-signature"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\n${'x'.repeat(76)}\r\n${`${'y'.repeat(76)}\r\n`.repeat(60_000)}\r\n--b--\r\n`);
  await assert.rejects(c.provider.send(signed, envelope), (e: MailError) => e.kind === 'rejected' && /3 MB/.test(e.message));
  server.fail(/createUploadSession/, { status: 413, body: { error: { code: 'ErrorMessageSizeExceeded' } } });
  await assert.rejects(c.provider.send(await mail([{ name: 'x.bin', mime: 'application/octet-stream', data: randomBytes(5 * MB) }]), envelope), (e: MailError) => e.kind === 'rejected' && /larger than your organisation/.test(e.message));
  assert.equal(server.messages.size, 0); assert.equal(server.delivered.length, 0);
});

for (const [name, size] of [['small', 1000], ['large', 5 * MB]] as const) {
  const last = size > MB ? /POST .*\/send$/ : /POST \/me\/sendMail/;
  test(`a ${name} message whose answer is lost is never sent twice`, async t => {
    const c = await connect(t), { server } = c; await c.sync();
    const raw = await mail([{ name: 'f.bin', mime: 'application/octet-stream', data: randomBytes(size) }]);
    server.fail(last, 'lose'); // it went, but we never hear so
    assert.deepEqual(await c.provider.send(raw, envelope), { savedToSent: true }); assert.equal(server.delivered.length, 1);
  });
  test(`a ${name} message that never got there: says it isn't sure, and goes once if asked again`, async t => {
    const c = await connect(t), { server } = c; await c.sync();
    const raw = await mail([{ name: 'f.bin', mime: 'application/octet-stream', data: randomBytes(size) }]);
    server.fail(last, 'drop');
    await assert.rejects(c.provider.send(raw, envelope), uncertain); assert.equal(server.delivered.length, 0);
    // The draft of a large one is still there, so it hasn't gone. Of a small one nobody knows until a copy has had the time to appear.
    if (size < MB) { await assert.rejects(c.provider.send(raw, envelope), unclear); assert.equal(server.delivered.length, 0); later(c, raw, 6); }
    await c.provider.send(raw, envelope); assert.equal(server.delivered.length, 1); assert.equal(server.in('drafts').length, 0);
  });
  test(`a ${name} message, lost answer and then no connection: says it isn't sure, and checks before trying again`, async t => {
    const c = await connect(t), { server } = c; await c.sync();
    const raw = await mail([{ name: 'f.bin', mime: 'application/octet-stream', data: randomBytes(size) }]);
    server.fail(last, 'lose'); server.fail(/^GET (?!.*\/attachments)/, 'drop', Infinity);
    await assert.rejects(c.provider.send(raw, envelope), uncertain); assert.equal(server.delivered.length, 1);
    server.faults = []; c.reopen();
    assert.deepEqual(await c.provider.send(raw, envelope), { savedToSent: true }); assert.equal(server.delivered.length, 1);
  });
}

for (const how of ['moved to Deleted Items', 'deleted for good'] as const) test(`a large message whose draft was ${how} on a phone isn’t taken for sent, and goes when the person says so`, async t => {
  const c = await connect(t), { server } = c; await c.sync(); const raw = await mail([{ name: 'f.bin', mime: 'application/octet-stream', data: randomBytes(5 * MB) }]);
  server.fail(/POST .*\/send$/, 'drop'); await assert.rejects(c.provider.send(raw, envelope), uncertain);
  const { key } = server.in('drafts')[0]!; if (how === 'deleted for good') server.remove(key); else server.move(key, 'deleteditems');
  await assert.rejects(c.provider.send(raw, envelope), unclear); assert.equal(server.delivered.length, 0);
  assert.deepEqual(await c.provider.send(raw, { ...envelope, unclear: true }), { savedToSent: true });
  assert.deepEqual([server.delivered.length, server.in('drafts').length, server.in('sentitems').length], [1, 0, 1]);
});

test('a small message with a draft of the same number in Deleted Items isn’t taken for sent', async t => {
  const c = await connect(t), { server } = c; await c.sync(); const raw = await mail();
  server.add('deleteditems', { subject: 'Plans', isDraft: true, internetMessageId: (await parseMail(raw)).messageId });
  server.fail(/sendMail/, 'drop'); await assert.rejects(c.provider.send(raw, envelope), uncertain); await assert.rejects(c.provider.send(raw, envelope), unclear);
  later(c, raw, 6); await c.provider.send(raw, envelope); assert.equal(server.delivered.length, 1);
});

test('the disk is full, or everything stops, just as a large message is put together again: it is never taken for sent', async t => {
  const log = console.error; console.error = () => {}; t.after(() => { console.error = log; });
  const full = () => { throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 }); };
  const once = async (first: 'refused' | 'dropped', at: number): Promise<boolean> => {
    const c = await connect(t), { server } = c, setKv = c.store.setKv.bind(c.store), raw = await mail([{ name: 'f.bin', mime: 'application/octet-stream', data: randomBytes(3.5 * MB) }]); await c.sync();
    // One of the notes about it can't be written, counted from the moment its draft is ready.
    let n = 0, on = false, hit = false; c.store.setKv = (k, v) => { if (k.includes(':sending:')) { if (on && ++n === at) { hit = true; full(); } if (first === 'refused' && v && !/^(part|drop|direct)/.test(v)) on = true; } setKv(k, v); };
    server.fail(/POST .*\/send$/, first === 'refused' ? { status: 403, body: { error: { code: 'ErrorMessageSubmissionBlocked', message: 'blocked' } } } : 'drop');
    const gone = () => server.delivered.length; await assert.rejects(c.provider.send(raw, envelope)); assert.equal(gone(), 0); on = true;
    for (let i = 0; i < 4 && !gone(); i++) { const said = await c.provider.send(raw, envelope).then(() => true, () => false); assert.equal(said, gone() === 1, `${first}, note ${at}: says that it has gone exactly when it has`); c.reopen(); }
    assert.deepEqual([gone(), server.in('drafts').length, server.delivered[0]!.files.length], [1, 0, 1], `${first}, note ${at}`); return hit;
  };
  for (const first of ['refused', 'dropped'] as const) { const hits = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(at => once(first, at))); assert.ok(hits[0] && hits[4] && !hits[7], `every note has had its turn: ${hits}`); }
});

test('trouble here after the server has taken a message never looks like a failed send', async t => {
  const c = await connect(t), { server } = c; await c.sync();
  const raw = await mail(), setKv = c.store.setKv.bind(c.store), log = console.error; console.error = () => {}; t.after(() => { console.error = log; });
  c.store.setKv = (k, v) => { if (v === null && k.includes(':sending:')) throw new Error('database or disk is full'); setKv(k, v); };
  assert.deepEqual(await c.provider.send(raw, envelope), { savedToSent: true }); assert.equal(server.delivered.length, 1);
  // The answer to a second try can't be read, and nor can Sent Items: still not a failure.
  c.store.setKv = setKv; const two = await mail(); server.fail(/sendMail/, 'lose'); server.fail(/^GET /, 'drop', Infinity);
  await assert.rejects(c.provider.send(two, envelope), uncertain); await assert.rejects(c.provider.send(two, envelope), uncertain); assert.equal(server.delivered.length, 2);
});

test('an upload that breaks off is not a doubtful send, and leaves no draft behind', async t => {
  const c = await connect(t), { server } = c; await c.sync();
  const raw = await mail([{ name: 'f.bin', mime: 'application/octet-stream', data: randomBytes(5 * MB) }]);
  server.fail(/POST \/me\/messages$/, 'lose'); await assert.rejects(c.provider.send(raw, envelope), (e: any) => e.kind === 'offline' && !e.uncertain);
  assert.equal(server.in('drafts').length, 1); await c.provider.send(raw, envelope);
  assert.deepEqual([server.delivered.length, server.in('drafts').length, server.in('sentitems').length], [1, 0, 1]);
});

test('an answer lost while attachments go up: none is left out, none goes twice, and the message goes', async t => {
  const small = (n: number) => ({ name: `${n}.bin`, mime: 'application/octet-stream', data: randomBytes(2.5 * MB) }), big = { name: 'big.bin', mime: 'application/octet-stream', data: randomBytes(9 * MB) };
  const cases: [string, Files, RegExp, 'lose' | 'drop', number][] = [
    ['a small one', [small(1), small(2)], /POST .*\/attachments$/, 'lose', 1], ['a small one that never got there', [small(1), small(2)], /POST .*\/attachments$/, 'drop', 1],
    ['the first piece', [big], /PUT \/upload/, 'lose', 1], ['a piece that never got there', [big], /PUT \/upload/, 'drop', 1], ['every other piece', [big, small(1)], /PUT \/upload/, 'lose', 5], ['the start of a large one', [big], /createUploadSession/, 'lose', 1],
  ];
  for (const [what, files, match, how, times] of cases) {
    const c = await connect(t), { server } = c; await c.sync();
    server.fail(match, how, times);
    assert.deepEqual(await c.provider.send(await mail(files), envelope), { savedToSent: true }, what);
    assert.deepEqual(server.delivered.map(d => d.files.map(f => f.name).sort()), [files.map(f => f.name).sort()], what);
    for (const f of files) assert.ok(server.delivered[0]!.files.find(x => x.name === f.name)!.data.equals(f.data), `${what}: ${f.name} is whole`);
  }
});

test('the last piece of a large attachment, its answer lost: not sent without it, nor with it twice', async t => {
  const c = await connect(t), { server } = c; await c.sync();
  const files = [{ name: 'big.bin', mime: 'application/octet-stream', data: randomBytes(5 * MB) }];
  server.fail(/PUT \/upload/, r => r.status === 201 ? { status: 502, body: { error: { code: 'BadGateway' } } } : r, 2);
  assert.deepEqual(await c.provider.send(await mail(files), envelope), { savedToSent: true });
  assert.deepEqual(server.delivered.map(d => d.files.map(f => f.name)), [['big.bin']]);
});

test('the connection goes while attachments are on their way: the next try goes on from there', async t => {
  const names = ['1.bin', '2.bin', '3.bin'], files = names.map(name => ({ name, mime: 'application/octet-stream', data: randomBytes(3.5 * MB) }));
  for (const again of [false, true]) {
    const c = await connect(t), { server } = c; await c.sync();
    const raw = await mail(files); let done = 0;
    server.fail(/POST .*createUploadSession/, r => { if (++done === 2) { server.fail(/./, 'drop', Infinity); server.fail(/upload/, 'drop', Infinity); } return r; }, 2);
    // It is in the Outbox, as it would be.
    const id = c.store.insert(c.account, c.store.role(c.account, 'outbox').id, { subject: 'Plans', from: me, to: [], received: Date.now(), size: raw.length, isRead: true, flag: 0, hasAttachments: true });
    c.store.saveBodies([{ id, raw }]); c.store.db.run("INSERT INTO outbox(message_id,account_id,state,send_after,envelope) VALUES(?,?,'queued',0,'{}')", id, c.account);
    await assert.rejects(c.provider.send(raw, envelope), (e: any) => e.kind === 'offline' && !e.uncertain);
    server.faults = []; if (again) c.reopen();
    assert.equal(server.in('drafts').length, 1);
    await c.sync(); await c.sync(true); assert.equal(c.in('drafts').length, 0, 'half a message is nobody\'s draft');
    server.requests = [];
    assert.deepEqual(await c.provider.send(raw, envelope), { savedToSent: true });
    assert.deepEqual(server.delivered.map(d => d.files.map(f => f.name)), [names]);
    assert.equal(server.seen(/POST \/me\/messages$/).length, 0); assert.equal(server.seen(/createUploadSession/).length, 2, 'the first one was there already');
    assert.equal(server.in('drafts').length, 0);
  }
});

test('sending is cancelled when half of a large message is there: that half goes too', async t => {
  const c = await connect(t), { server } = c; await c.sync();
  const raw = await mail([{ name: 'f.bin', mime: 'application/octet-stream', data: randomBytes(5 * MB) }]);
  server.fail(/PUT \/upload/, 'drop', Infinity); server.fail(/DELETE/, 'drop', Infinity);
  await assert.rejects(c.provider.send(raw, envelope)); server.faults = [];
  assert.equal(server.in('drafts').length, 1);
  await c.sync(); assert.equal(server.in('drafts').length, 0); assert.equal(server.delivered.length, 0);
});

test('a draft whose upload was interrupted half way gets the rest of its attachments', async t => {
  const c = await connect(t), { server } = c; await c.sync();
  const names = ['1.bin', '2.bin'], raw = await mail(names.map(name => ({ name, mime: 'application/octet-stream', data: randomBytes(2.5 * MB) }))), id = draftIn(c, raw);
  c.store.queue(c.account, 'draft', id, null, { base: [] });
  server.fail(/POST .*\/attachments$/, 'lose', 1); server.fail(/GET .*attachments\?\$select=name$/, r => { server.fail(/./, 'drop', Infinity); return r; }, 1);
  await assert.rejects(c.flush()); server.faults = []; c.reopen();
  await c.sync(); await c.sync();
  assert.deepEqual(server.in('drafts').map(m => [...m.inside, ...m.files].map(f => f.name).sort()), [names]);
  assert.deepEqual(c.in('drafts').map(m => m.id), [id]);
});

test('drafts go up once, are replaced when edited, and leave nothing in Deleted Items', async t => {
  const c = await connect(t), { server } = c; await c.sync();
  const one = await mail([], { subject: 'v1' }), id = draftIn(c, one), queue = (base: string[] = []) => { const m = c.store.message(id)!; c.store.queue(c.account, 'draft', id, m.remoteId, { from: m.folderId, uid: null, base }); }, hash = () => c.store.message(id)!.content!.hash;
  queue(); server.fail(/POST \/me\/messages$/, 'lose'); await assert.rejects(c.flush()); await c.flush();
  assert.equal(server.in('drafts').length, 1, 'found the one it had made'); assert.equal(c.store.message(id)!.remoteId, server.id(server.in('drafts')[0]!.key));
  const was = hash(), two = await mail([{ name: 'big.bin', mime: 'application/octet-stream', data: randomBytes(4 * MB) }], { subject: 'v2' }); c.store.saveBodies([{ id, raw: two }]); queue([was]); await c.sync();
  assert.deepEqual(server.in('drafts').map(m => [m.props.subject, m.files.length, m.props.isDraft]), [['v2', 1, true]]); assert.equal(server.in('deleteditems').length, 0);
  assert.deepEqual([c.in('drafts').length, c.in('drafts')[0]!.id], [1, id]);
  c.store.queue(c.account, 'draft-delete', null, c.store.message(id)!.remoteId, { base: [hash()] }); c.store.db.run('DELETE FROM messages WHERE id=?', id); await c.sync();
  assert.equal(server.messages.size, 0); assert.equal(c.store.stats().messages, 0);
});

test('a draft sent before its copy reached the server leaves no copy behind', async t => {
  const c = await connect(t), { server } = c, composer = new Composer(c.store); await c.sync();
  const d = await composer.create({ accountId: c.account, mode: 'new', to: [{ name: '', address: 'ann@fabrikam.com' }] });
  composer.save({ ...d, subject: 'Quick one' }); await composer.close(d.id);
  assert.equal(c.store.pendingOps(c.account), 1);
  const again = await composer.load(d.id); composer.save({ ...again, subject: 'Quick one, finished' }); await composer.send(d.id);
  await c.sync(); assert.equal(server.in('drafts').length, 0); assert.equal(c.in('drafts').length, 0);
  assert.equal(server.seen(/POST \/me\/messages$/).length, 0, 'the finished message never went to Drafts');
});

test('mail filed from elsewhere arrives as real mail, not as a draft', async t => {
  const c = await connect(t), { server } = c, to = server.addFolder('Imported'); await c.sync();
  const raw = await mail([{ name: 'doc.pdf', mime: 'application/pdf', data: randomBytes(4 * MB) }, { name: 'n.txt', mime: 'text/plain', data: Buffer.from('n') }], { date: Date.UTC(2019, 4, 1), from: { name: 'Old Friend', address: 'old@friend.net' } }), received = Date.UTC(2019, 4, 1, 1);
  const folder = c.folder('Imported').id, id = c.store.insert(c.account, folder, { subject: 'Plans', from: { name: 'Old Friend', address: 'old@friend.net' }, to: [], messageId: (await parseMail(raw)).messageId, received, size: raw.length, isRead: false, flag: 1, flagDue: new Date(2027, 2, 9).getTime(), hasAttachments: true, categories: ['Red'] });
  c.store.saveBodies([{ id, raw }]); c.store.queue(c.account, 'append', id, null, { to: folder });
  server.fail(/POST .*createUploadSession/, 'drop', Infinity); await assert.rejects(c.flush()); server.faults = []; await c.sync();
  const [m, ...more] = server.in(to.id); assert.equal(more.length, 0);
  assert.deepEqual([m!.props.isDraft, m!.props.isRead, m!.props.receivedDateTime, m!.props.flag.flagStatus, m!.props.from.emailAddress.address, m!.props.categories, m!.files.map(f => f.name).sort()], [false, false, '2019-05-01T01:00:00Z', 'flagged', 'old@friend.net', ['Red'], ['doc.pdf', 'n.txt']]);
  assert.equal(m!.props.flag.dueDateTime.dateTime.slice(0, 13), '2027-03-08T14', 'with the day it is due');
  await c.sync(); assert.deepEqual([c.in('Imported').length, c.in('Imported')[0]!.id, c.in('Imported')[0]!.received, c.in('Imported')[0]!.isDraft], [1, id, received, false]);
  // Deleted here before we heard its number.
  const two = c.store.insert(c.account, folder, { subject: 'x', from: me, to: [], messageId: '<two@x>', received, size: 1, isRead: true, flag: 0, hasAttachments: false }); c.store.saveBodies([{ id: two, raw: Buffer.from('Message-ID: <two@x>\r\nSubject: x\r\n\r\nx') }]); c.store.queue(c.account, 'append', two, null, { to: folder }); c.store.remove([two], true);
  await c.sync(); assert.equal(server.in(to.id).length, 1);
});

test('the whole account running by itself: download, notify, send, and pick up where it left off', async t => {
  const c = await connect(t), { server } = c, events: OutlookoutEvent[] = [], fatal: unknown[] = [];
  for (let i = 0; i < 40; i++) server.add('inbox');
  await c.provider.close();
  c.store.updateAccount(c.account, { secret: JSON.stringify(c.secret) });
  const run = () => new Manager({ store: c.store, emit: e => events.push(e), encrypt: async s => s, decrypt: async s => s, onFatal: e => fatal.push(e), makeProvider: async ctx => new GraphProvider(ctx, { clientId: 'app-1', baseUrl: server.url, endpoints: { authorize: '', token: server.loginUrl } }) });
  let m = run(); m.start(); t.after(() => m.stop());
  await until(() => m.status(c.account).lastSync && c.store.wanted(c.account).length === 0, 'the first download');
  assert.equal(c.store.stats().messages, 40); assert.equal(events.filter(e => e.type === 'new-mail').length, 0);
  const k = server.add('inbox', { subject: 'Fresh' }); m.wake('quick');
  await until(() => events.some(e => e.type === 'new-mail'), 'the new mail notice');
  assert.deepEqual(events.flatMap(e => e.type === 'new-mail' ? e.messages.map(x => x.subject) : []), ['Fresh']);
  await until(() => c.msg(k)!.bodyState === 1, 'its content');
  c.store.setSettings({ undoSendSeconds: 0 });
  const composer = new Composer(c.store), d = await composer.create({ accountId: c.account, mode: 'reply', sourceId: c.msg(k)!.id }); composer.save({ ...d, html: '<p>Thanks</p>' }); await composer.send(d.id); m.wake('ops');
  await until(() => c.in('sent').length === 1 && server.messages.get(k)!.ext.get('Integer 0x1081') === '102', 'the reply');
  assert.deepEqual(server.delivered[0]!.to, ['ann@fabrikam.com']); assert.equal(c.store.db.get<any>('SELECT COUNT(*) n FROM outbox')!.n, 0); assert.equal(c.msg(k)!.isAnswered, true);
  await m.stop(); server.expireAccess(); server.add('inbox'); c.store.setRead([c.msg(k)!.id], true);
  m = run(); m.start(); await until(() => c.in('inbox').length === 42 && server.messages.get(k)!.props.isRead, 'the second start');
  assert.ok(server.peak <= 4, `${server.peak} at once`); assert.deepEqual(fatal, []);
});
