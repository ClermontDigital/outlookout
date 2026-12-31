import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Composer } from '../../src/engine/compose.ts';
import { createEngine } from '../../src/engine/engine.ts';
import { Manager } from '../../src/engine/manager.ts';
import { summarize } from '../../src/engine/mime.ts';
import { MailError, type Provider } from '../../src/engine/provider.ts';
import { Refusals } from '../../src/engine/refusals.ts';
import { imapKey, MailStore, type RemoteMessage } from '../../src/engine/store/mailstore.ts';
import { older } from '../support/older.ts';
import { INDEX, INDEXES } from '../support/mailbox.ts';

const until = async (f: () => unknown, ms = 60_000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timed out waiting for ' + f); await new Promise(r => setTimeout(r, 20)); } };
const rest = (ms: number) => new Promise(r => setTimeout(r, ms));
const HOUR = 3_600_000;
const ends = new WeakMap<TestContext, (() => unknown)[]>();
/** Last one first. */
const atEnd = (t: TestContext, fn: () => unknown) => { const all = ends.get(t) ?? []; if (!all.length) { ends.set(t, all); t.after(async () => { for (const f of all.reverse()) await f(); }); } all.push(fn); };
const temp = (t: TestContext) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-queue-')); atEnd(t, () => rmSync(d, { recursive: true, force: true })); return d; };
function open(t: TestContext, dir = temp(t)) {
  const s = new MailStore(dir); atEnd(t, () => { try { s.close(); } catch { /* closed already */ } });
  const id = s.accounts().find(a => a.kind === 'imap')?.id ?? s.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config: {}, secret: '{}' });
  return { s, id, dir, box: (role: 'inbox' | 'sent' | 'trash' | 'archive' | 'outbox' | 'drafts') => s.role(id, role).id };
}
const START = Date.now(); // once, as mail is recognised by the second it came in
const mail = (folder: number, uid: number): RemoteMessage => ({ remoteId: imapKey(folder, uid), uid, messageId: `<m${uid}@example.com>`, subject: `Letter ${uid}`, from: { name: 'Ann', address: 'ann@example.com' }, to: [{ name: '', address: 'me@example.com' }], received: START - uid * 1000, size: 100, isRead: false, flag: 0, hasAttachments: false });
const raw = (uid: number, from = 'ann@example.com') => Buffer.from(`From: ${from}\r\nTo: me@example.com\r\nSubject: Letter ${uid}\r\nMessage-ID: <m${uid}@example.com>\r\nDate: Tue, 22 Dec 2026 10:00:00 +1000\r\n\r\nText ${uid}`);
function running(t: TestContext, over: Partial<Provider> = {}) {
  const x = open(t), sent: string[] = [], fatal: unknown[] = [];
  const provider: Provider = { sync: async () => {}, wait: (ms, signal) => new Promise(r => { const n = setTimeout(r, Math.min(ms, 100)); signal.addEventListener('abort', () => { clearTimeout(n); r(); }); }), execute: async () => {}, fetchBody: async m => raw(m.uid!), send: async r => { sent.push(/^Subject: (.*)$/m.exec(r.toString())![1]!); return { savedToSent: false }; }, close: async () => {}, ...over };
  const manager = new Manager({ store: x.s, emit: () => {}, encrypt: async s => s, decrypt: async s => s, onFatal: e => fatal.push(e), makeProvider: async () => provider });
  x.s.onOp = a => manager.wake('ops', a); x.s.setSettings({ undoSendSeconds: 0 });
  atEnd(t, async () => { await manager.stop(); assert.deepEqual(fatal, []); });
  const composer = new Composer(x.s), row = (id: number) => x.s.db.get<{ state: string; envelope: string }>('SELECT * FROM outbox WHERE message_id=?', id);
  const write = async (subject: string) => { const d = await composer.create({ mode: 'new', accountId: x.id, to: [{ name: '', address: 'bob@example.com' }] }); composer.save({ ...d, subject, html: '<p>Hello</p>' }); await composer.send(d.id); return d.id; };
  return { ...x, manager, composer, sent, row, write };
}

test('a message that is being sent can\'t be deleted, and is in Sent Items afterwards', async t => {
  let done!: () => void; const taken = new Promise<void>(r => { done = r; });
  const x = running(t, { send: async () => { await taken; return { savedToSent: false }; } }); x.manager.start();
  const id = await x.write('On its way'), other = x.s.insert(x.id, x.box('outbox'), { subject: 'Left over', from: { name: '', address: 'me@example.com' }, to: [], received: 1, size: 1, isRead: true, flag: 0, hasAttachments: false });
  await until(() => x.row(id)?.state === 'sending');
  assert.throws(() => x.s.remove([id]), /being sent right now/); assert.throws(() => x.s.remove([id, other], true), /nothing was deleted/);
  x.composer.discard(id);
  await assert.rejects(x.s.emptyFolder(x.box('outbox')), /being sent right now/);
  assert.deepEqual([x.s.message(id)?.folderId, x.s.message(other)], [x.box('outbox'), null], 'everything else in the Outbox was deleted');
  done(); await until(() => !x.row(id));
  assert.equal(x.s.message(id)!.folderId, x.box('sent'));
});

test('a message the server won\'t hand over is asked for again, sooner when someone wants to read it', async t => {
  let refuse = true, asked = 0;
  const x = running(t, { fetchBody: async m => { if (m.uid === 2) { asked++; if (refuse) throw new MailError('rejected', 'The server refused.'); } return raw(m.uid!); } });
  const [a, b] = x.s.upsert(x.box('inbox'), [mail(x.box('inbox'), 1), mail(x.box('inbox'), 2)]) as [number, number], stored = (id: number) => x.s.message(id)!.bodyState === 1;
  x.manager.start(); await until(() => stored(a) && asked === 1);
  const later = () => x.s.db.get<{ body_retry: number }>('SELECT body_retry FROM messages WHERE id=?', b)!.body_retry - Date.now();
  await until(() => later() > 4 * 60_000); assert.ok(later() <= 5 * 60_000); assert.equal(x.s.message(b)!.bodyState, 0, 'not given up on');
  assert.equal(x.manager.fetchSoon(x.id, b), true); await until(() => asked === 2); await rest(50);
  assert.equal(x.manager.fetchSoon(x.id, b), false, 'one that failed a moment ago has something to say instead');
  refuse = false; x.manager.wake('full', x.id); await until(() => stored(b)); assert.equal(asked, 3);
});

test('a mailbox that refuses everything for a while is left in peace, and everything arrives once it answers again', async t => {
  let refuse = true, asked = 0;
  const x = running(t, { fetchBody: async m => { asked++; await rest(1); if (refuse) throw new MailError('rejected', 'This account has no licence.'); return raw(m.uid!); } });
  const work = x.s.createFolder(x.id, null, 'Work').id;
  for (const f of [x.box('inbox'), work]) x.s.upsert(f, Array.from({ length: 100 }, (_, i) => mail(f, i + 1)));
  x.manager.start(); await until(() => asked >= 5); await rest(600);
  assert.ok(asked < 40, `asked ${asked} times`);
  refuse = false; x.manager.wake('full', x.id);
  await until(() => x.s.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE body_state=1')!.n === 200);
});

test('refusals: longer and longer gaps, one folder rests on its own, and only a message\'s own refusals count against it', () => {
  const r = new Refusals(), min = (ms: number) => ms / 60_000;
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(() => { const gap = min(r.refused(1, 10)); r.answered(2, 11); return gap; }), [5, 30, 120, 480, 1440, 1440]);
  assert.deepEqual([r.resting(), r.paused], [[10], false], 'five in a row in one folder');
  r.answered(1, 10); assert.deepEqual(r.resting(), []); assert.equal(min(r.refused(1, 10)), 5, 'forgotten once it was handed over');
  const all = new Refusals(); for (let i = 0; i < 9; i++) assert.equal(min(all.refused(1, i)), 5, 'nothing else was handed over either');
  assert.equal(all.paused, false); all.refused(1, 9); assert.equal(all.paused, true); all.forget(); assert.equal(all.paused, false);
});

test('opening a message that can\'t be downloaded says why, and trying again tries again', async t => {
  const said: number[] = [], e = createEngine({ dataDir: temp(t), emit: x => { if (x.type === 'body-ready') said.push(x.id); }, encrypt: async s => s, decrypt: async s => s, openUrl: async () => {}, onFatal: x => { throw x; } });
  atEnd(t, () => e.stop());
  const id = e.store.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config: { imap: { host: '127.0.0.1', port: 1, security: 'tls', username: 'me' } }, secret: JSON.stringify({ password: 'x' }) }), inbox = e.store.role(id, 'inbox').id; e.store.setFolderState(inbox, { remoteId: 'INBOX' });
  const [m] = e.store.upsert(inbox, [mail(inbox, 1)]) as [number]; e.start(); await rest(300); said.length = 0;
  assert.equal((await e.api['messages.get'](m))!.body, 'pending');
  await until(() => said.includes(m));
  const d = (await e.api['messages.get'](m))!; assert.equal(d.body, 'unavailable'); assert.ok(d.bodyError);
  said.length = 0; await e.api['sync.now'](); await until(() => said.includes(m)); assert.equal((await e.api['messages.get'](m))!.body, 'pending');
});

test('mail an earlier version gave up on is fetched after all', t => {
  const x = open(t), [a] = x.s.upsert(x.box('inbox'), [mail(x.box('inbox'), 1)]) as [number];
  x.s.close(); const db = older(path.join(x.dir, INDEX), 2); db.run("UPDATE messages SET body_state=2, body_error='No.' WHERE id=?", a); db.raw.close();
  assert.deepEqual(open(t, x.dir).s.wanted(x.id).map(m => m.id), [a]);
});

test('a copy that is only here stays when the server renumbers the folder, and mail that was deleted there goes', async t => {
  const x = open(t), sent = x.box('sent'), [there, gone] = x.s.upsert(sent, [mail(sent, 1), mail(sent, 2)]) as [number, number];
  // Sent from here, and the server had no room for the copy.
  const own = x.s.insert(x.id, sent, { ...mail(sent, 3), remoteId: null, uid: undefined }); x.s.saveBodies([{ id: own, raw: raw(3) }]);
  const renumber = () => { x.s.forgetRemoteIds(sent); x.s.upsert(sent, [{ ...mail(sent, 1), uid: 501, remoteId: imapKey(sent, 501) }]); x.s.dropUnmatched(sent); };
  renumber(); assert.deepEqual([there, gone, own].map(i => !!x.s.message(i)), [true, false, true]);
  renumber(); assert.equal(String(x.s.raw(own)), String(raw(3)));
  // Moving it is another chance for the server to have it, instead of a move of something that isn't there.
  x.s.move([own], x.box('archive')); assert.deepEqual(x.s.db.all<{ kind: string }>('SELECT kind FROM ops').map(o => o.kind), ['append']);
});

test('a clock that was fast for a while holds up neither mail nor changes, and mail for later still waits', async t => {
  const x = running(t), ids = [await x.write('Tried while the clock was fast'), await x.write('For next week'), await x.write('For an hour ago')] as const, now = Date.now();
  const put = (id: number, after: number, sendAt?: number) => x.s.db.run('UPDATE outbox SET send_after=?, envelope=? WHERE message_id=?', after, JSON.stringify({ ...JSON.parse(x.row(id)!.envelope), sendAt }), id);
  put(ids[0], now + 48 * HOUR); put(ids[1], now + 168 * HOUR, now + 168 * HOUR); put(ids[2], now + 48 * HOUR, now - HOUR);
  const [m] = x.s.upsert(x.box('inbox'), [mail(x.box('inbox'), 1)]) as [number]; x.s.setRead([m], true);
  x.s.db.run('UPDATE ops SET next_at=?', now + 48 * HOUR); assert.ok(x.s.nextOp(x.id));
  x.s.db.run('UPDATE ops SET next_at=?', now + 60_000); assert.equal(x.s.nextOp(x.id), null, 'an ordinary wait is still a wait');
  x.s.db.run('DELETE FROM ops'); x.manager.start(); await until(() => x.sent.length === 2); await rest(1200);
  assert.deepEqual(x.sent.sort(), ['For an hour ago', 'Tried while the clock was fast']); assert.equal(x.row(ids[1])!.state, 'queued');
});

test('what is still to be sent: not what waits for a chosen time, and not what was refused', async t => {
  const x = running(t); x.s.setSettings({ undoSendSeconds: 60 });
  const [now, later, refused] = [await x.write('Now'), await x.write('Later'), await x.write('Refused')] as const, at = Date.now() + 24 * HOUR;
  x.s.db.run("UPDATE outbox SET send_after=?, envelope=json_set(envelope,'$.sendAt',?) WHERE message_id=?", at, at, later); x.s.db.run("UPDATE outbox SET state='failed', error='No.' WHERE message_id=?", refused);
  assert.deepEqual(x.s.unsent().map(m => [m.id, m.subject, m.to, m.sending]), [[now, 'Now', 'bob@example.com', false]]);
  x.manager.start(); await rest(1200); assert.deepEqual(x.sent, [], 'it can still be pulled back');
  x.s.sendNow(); await until(() => x.sent.length); await rest(1200);
  assert.deepEqual(x.sent, ['Now']); assert.deepEqual(x.s.unsent(), []); assert.deepEqual([x.row(later)!.state, x.row(refused)!.state], ['queued', 'failed']);
});

test('a refused move puts the message back, and what was done to it since still happens', async t => {
  const x = open(t), inbox = x.box('inbox'), [a, b, c, d] = x.s.upsert(inbox, [1, 2, 3, 4].map(n => mail(inbox, n))) as [number, number, number, number], ops = () => x.s.db.all<{ kind: string; message_id: number | null; remote_key: string | null; payload: string }>('SELECT * FROM ops ORDER BY id').map(o => ({ ...o, payload: JSON.parse(o.payload) as Record<string, unknown> }));
  const refuse = () => { const op = x.s.nextOp(x.id)!; assert.equal(op.kind, 'move'); x.s.undoMove(op); x.s.opDone(op.id); };
  // Flagged afterwards: back in the Inbox under its old number, still flagged, and the flag still has to be sent.
  x.s.archive([a]); x.s.setFlag([a], 1); refuse();
  assert.deepEqual([x.s.message(a)!.folderId, x.s.message(a)!.uid, x.s.message(a)!.flag, ops().map(o => o.kind)], [inbox, 1, 1, ['flag']]); x.s.db.run('DELETE FROM ops');
  // Moved on: the second move starts from where it still is.
  x.s.archive([b]); x.s.remove([b]); refuse();
  assert.deepEqual([x.s.message(b)!.folderId, ops().map(o => [o.kind, o.remote_key, o.payload.from, o.payload.uid, o.payload.to])], [x.box('trash'), [['move', imapKey(inbox, 2), inbox, 2, x.box('trash')]]]); x.s.db.run('DELETE FROM ops');
  // Moved back already.
  x.s.archive([c]); x.s.undo(); refuse(); assert.deepEqual([x.s.message(c)!.folderId, x.s.message(c)!.uid, ops().length], [inbox, 3, 0]);
  // A sync listed the original again meanwhile: one message, the one with the later changes.
  x.s.archive([d]); x.s.setFlag([d], 1); const op = x.s.nextOp(x.id)!; x.s.db.run('UPDATE messages SET remote_id=NULL WHERE id=?', d);
  const twin = x.s.insert(x.id, inbox, mail(inbox, 4)); x.s.undoMove(op); x.s.opDone(op.id);
  assert.deepEqual([x.s.message(twin), x.s.message(d)!.uid, x.s.message(d)!.flag, x.s.message(d)!.folderId], [null, 4, 1, inbox]);
});

test('a refused move, then deleted for good: it is deleted where it still is', async t => {
  const x = open(t), inbox = x.box('inbox'), [a] = x.s.upsert(inbox, [mail(inbox, 1)]) as [number];
  x.s.archive([a]); x.s.remove([a], true); const op = x.s.nextOp(x.id)!; x.s.undoMove(op); x.s.opDone(op.id);
  const next = x.s.nextOp(x.id)!; assert.deepEqual([next.kind, next.remoteKey, next.payload.from, next.payload.uid], ['delete', imapKey(inbox, 1), inbox, 1]);
});

test('mail that came from the server is known as such after the index is put back together, and mail that didn\'t is kept', async t => {
  const x = open(t), sent = x.box('sent'), [there] = x.s.upsert(sent, [mail(sent, 1)]) as [number]; x.s.saveBodies([{ id: there, raw: raw(1) }]);
  const own = x.s.insert(x.id, sent, { ...mail(sent, 2), remoteId: null, uid: undefined }); x.s.saveBodies([{ id: own, raw: raw(2) }]);
  const filed = x.s.insert(x.id, x.box('archive'), { ...mail(sent, 3), remoteId: null, uid: undefined }); x.s.saveBodies([{ id: filed, raw: raw(3) }]); x.s.close();
  for (const f of [...INDEXES, 'search.db', 'backups']) rmSync(path.join(x.dir, f), { recursive: true, force: true });
  x.s = open(t, x.dir).s; await x.s.reconcile(summarize);
  const all = () => x.s.db.all<{ subject: string }>("SELECT subject FROM messages ORDER BY subject").map(m => m.subject); assert.deepEqual(all(), ['Letter 1', 'Letter 2', 'Letter 3']);
  x.s.db.run('DELETE FROM ops'); for (const f of x.s.folders()) x.s.dropUnmatched(f.id); assert.deepEqual(all(), ['Letter 2', 'Letter 3']);
});
