import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Composer } from '../../src/engine/compose.ts';
import { Manager } from '../../src/engine/manager.ts';
import { MailError, type Context, type Provider } from '../../src/engine/provider.ts';
import { MailStore, type Op } from '../../src/engine/store/mailstore.ts';
import type { OutlookoutEvent } from '../../src/shared/types.ts';

const until = async (f: () => unknown, ms = 6000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timed out waiting for ' + f); await new Promise(r => setTimeout(r, 20)); } };
function setup(t: { after(fn: () => Promise<void>): void }, over: Partial<Provider> = {}, dir = mkdtempSync(path.join(tmpdir(), 'outlookout-mgr-'))) {
  const store = new MailStore(dir), log: string[] = [], events: OutlookoutEvent[] = [], fatal: unknown[] = [];
  const id = store.accounts().find(a => a.kind === 'imap')?.id ?? store.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config: {}, secret: '{}' });
  let ctx!: Context, made = 0;
  const provider: Provider = {
    sync: async q => { log.push(q ? 'quick' : 'full'); }, wait: (ms, signal) => new Promise(r => { const x = setTimeout(r, Math.min(ms, 200)); signal.addEventListener('abort', () => { clearTimeout(x); r(); }); }),
    execute: async op => { log.push(op.kind); }, fetchBody: async m => Buffer.from(`Subject: ${m.subject}\r\n\r\nhello body`), send: async () => { log.push('send'); return { savedToSent: false }; }, close: async () => {}, ...over };
  const manager = new Manager({ store, emit: e => events.push(e), encrypt: async s => s, decrypt: async s => s, onFatal: e => fatal.push(e), makeProvider: async c => { made++; ctx = c; return provider; } });
  store.onOp = a => manager.wake('ops', a); store.setSettings({ undoSendSeconds: 0 });
  t.after(async () => { await manager.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); assert.deepEqual(fatal, []); });
  return { store, manager, log, events, id, dir, composer: new Composer(store), ctx: () => ctx, made: () => made };
}
const incoming = (n: number) => ({ remoteId: `r${n}`, messageId: `<${n}@example.com>`, subject: `Hello ${n}`, from: { name: 'Ann', address: 'ann@example.com' }, to: [{ name: '', address: 'me@example.com' }], received: Date.now(), size: 10, isRead: false, flag: 0 as const, hasAttachments: false });
async function write(c: Composer) { const d = await c.create({ mode: 'new', to: [{ name: 'Bob', address: 'bob@example.com' }] }); c.save({ ...d, subject: 'Plans', html: '<p>See you at ten</p>' }); return d; }

test('sending: goes once, lands in Sent, and the copy is queued for the server', async t => {
  const x = setup(t); x.manager.start();
  const d = await write(x.composer); await x.composer.send(d.id);
  await until(() => x.log.includes('append'));
  assert.equal(x.log.filter(l => l === 'send').length, 1);
  assert.equal(x.store.message(d.id)!.folderId, x.store.role(x.id, 'sent').id);
  assert.equal(x.store.folder(x.store.role(x.id, 'drafts').id).total, 0);
  assert.equal(x.made(), 1, 'one connection shared by every loop');
});

test('sending while offline keeps the message and sends it once the connection is back', async t => {
  let online = false, sent = 0;
  const x = setup(t, { send: async () => { if (!online) throw new MailError('offline', 'No connection', 50); sent++; return { savedToSent: false }; } }); x.manager.start();
  const d = await write(x.composer); await x.composer.send(d.id);
  await until(() => x.store.db.get<{ attempts: number }>('SELECT attempts FROM outbox')?.attempts ?? 0 > 0);
  online = true; await until(() => sent === 1); await until(() => !x.store.db.get('SELECT 1 FROM outbox')); assert.equal(sent, 1);
});

test('if Outlookout stops halfway through sending, it asks instead of sending again', async t => {
  const x = setup(t), d = await write(x.composer); await x.composer.send(d.id);
  x.store.db.run("UPDATE outbox SET state='sending'"); x.manager.start();
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(x.log.includes('send'), false);
  assert.equal(x.store.db.get<{ state: string }>('SELECT state FROM outbox')!.state, 'uncertain');
  const back = await x.composer.recall(d.id);
  assert.equal(back!.subject, 'Plans'); assert.match(back!.html, /See you at ten/); assert.equal(back!.to[0]!.address, 'bob@example.com');
});

const waiting = (s: MailStore, id: number) => { const o = s.db.get<{ state: string; send_after: number; envelope: string }>('SELECT state, send_after, envelope FROM outbox WHERE message_id=?', id); return o && { state: o.state, due: o.send_after, chosen: (JSON.parse(o.envelope) as { sendAt?: number }).sendAt }; };
const dateOn = (s: MailStore, id: number) => Date.parse(/^Date: (.*)$/m.exec(s.raw(id)!.toString('latin1'))![1]!);

test('a message for later goes at the chosen time and not before, also after a restart', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-later-')); let at = 0, sent: number[] = [], open = true;
  const over = { send: async () => { sent.push(Date.now()); return { savedToSent: false }; } };
  const x = setup({ after: () => {} }, over, dir), close = async () => { if (open) { open = false; await x.manager.stop(); x.store.close(); } }; t.after(close); x.manager.start();
  const [early, late] = [await write(x.composer), await write(x.composer)]; at = Date.now() + 5000; /* counted from here: a slow computer may take seconds to get this far */ await x.composer.send(early.id, at); await x.composer.send(late.id, at + 86_400_000 * 30);
  assert.deepEqual(waiting(x.store, early.id), { state: 'queued', due: at, chosen: at });
  await new Promise(r => setTimeout(r, 1200)); assert.deepEqual(sent, [], 'it waits');
  // Closed while the time goes by: it goes as soon as Outlookout runs again, once, and the other one still waits.
  await close(); await new Promise(r => setTimeout(r, Math.max(0, at + 200 - Date.now()))); assert.deepEqual(sent, []);
  const y = setup(t, over, dir); y.manager.start(); await until(() => sent.length); await new Promise(r => setTimeout(r, 1300));
  assert.equal(sent.length, 1); assert.ok(sent[0]! >= at); assert.equal(y.store.message(early.id)!.folderId, y.store.role(y.id, 'sent').id);
  assert.deepEqual(waiting(y.store, late.id), { state: 'queued', due: at + 86_400_000 * 30, chosen: at + 86_400_000 * 30 });
});

test('the chosen time can be changed, and the message sent now or taken back to Drafts', async t => {
  const x = setup(t), d = await write(x.composer), at = Date.now() + 5 * 3_600_000, sec = (n: number) => Math.floor(n / 1000) * 1000, outbox = x.store.role(x.id, 'outbox').id;
  await assert.rejects(x.composer.send(d.id, Date.now() - 1000), /already passed/); assert.ok(x.store.message(d.id)!.isDraft, 'nothing has changed');
  await x.composer.send(d.id, at);
  assert.equal(dateOn(x.store, d.id), sec(at), 'people see the time it goes, not when it was written'); assert.equal(x.store.page({ folder: outbox, filter: 'all', sort: 'date', desc: true }, 0, 10)[0]!.sendAt, at);
  const text = x.store.raw(d.id)!.toString().replace(/^Date:.*$/m, '');
  x.composer.reschedule(d.id, at + 60_000); assert.deepEqual(waiting(x.store, d.id), { state: 'queued', due: at + 60_000, chosen: at + 60_000 }); assert.equal(dateOn(x.store, d.id), sec(at + 60_000));
  assert.throws(() => x.composer.reschedule(d.id, Date.now() - 1), /already passed/); assert.equal(waiting(x.store, d.id)!.due, at + 60_000);
  assert.equal(x.store.raw(d.id)!.toString().replace(/^Date:.*$/m, ''), text, 'nothing else in it changes');

  x.composer.reschedule(d.id, null); const now = waiting(x.store, d.id)!;
  assert.equal(now.chosen, undefined, 'from here on it is ordinary mail'); assert.ok(Math.abs(now.due - Date.now()) < 2000); assert.ok(Math.abs(dateOn(x.store, d.id) - Date.now()) < 3000);
  assert.equal(x.store.message(d.id)!.sendAt, undefined);
  x.store.db.run("UPDATE outbox SET state='sending'"); assert.throws(() => x.composer.reschedule(d.id, at), /too late/); x.store.db.run("UPDATE outbox SET state='queued'");

  const back = await x.composer.recall(d.id); assert.equal(back!.subject, 'Plans'); await x.composer.close(d.id);
  assert.equal(waiting(x.store, d.id), undefined); assert.equal(x.store.message(d.id)!.folderId, x.store.role(x.id, 'drafts').id); assert.ok(x.store.message(d.id)!.isDraft);
  await x.composer.load(d.id); await x.composer.send(d.id); assert.equal(waiting(x.store, d.id)!.chosen, undefined, 'mail sent the usual way has no chosen time');
});

test('offline changes are replayed in the order they were made', async t => {
  let online = false; const done: [string, number | null][] = [];
  const x = setup(t, { execute: async (op: Op) => { if (!online) throw new MailError('offline', 'No connection', 50); done.push([op.kind, op.messageId]); }, sync: async () => { if (!online) throw new MailError('offline', 'No connection', 50); } });
  const inbox = x.store.role(x.id, 'inbox').id, [a, b] = x.store.upsert(inbox, [incoming(1), incoming(2)]) as [number, number]; x.manager.start();
  x.store.setRead([a], true); x.store.setFlag([b], 1); x.store.archive([a]); x.store.remove([b]);
  await new Promise(r => setTimeout(r, 200)); assert.equal(x.store.pendingOps(x.id), 4); online = true;
  await until(() => x.store.pendingOps(x.id) === 0);
  assert.deepEqual(done, [['read', a], ['flag', b], ['move', a], ['move', b]]);
});

test('a change the server refuses does not block the ones behind it', async t => {
  const x = setup(t, { execute: async op => { if (op.kind === 'read') throw new MailError('rejected', 'No permission'); x.log.push(op.kind); } });
  const [a] = x.store.upsert(x.store.role(x.id, 'inbox').id, [incoming(1)]) as [number]; x.store.setRead([a], true); x.store.setFlag([a], 1); x.manager.start();
  await until(() => x.log.includes('flag')); assert.equal(x.store.pendingOps(x.id), 0);
});

test('new mail: rules run first, then only what stayed in the inbox is announced; content is downloaded', async t => {
  const x = setup(t), inbox = x.store.role(x.id, 'inbox'), keep = x.store.createFolder(x.id, null, 'Newsletters');
  x.manager.rules.save({ name: 'News', enabled: true, stop: false, conditions: { subject: 'hello 2' }, actions: { moveTo: keep.id, markRead: true } });
  x.manager.start(); await until(() => x.ctx());
  const ids = x.store.upsert(inbox.id, [incoming(1), incoming(2)]); x.ctx().arrived(ids, inbox, false);
  await until(() => x.store.messages(ids).every(m => m.bodyState === 1));
  assert.equal(x.store.message(ids[1]!)!.folderId, keep.id);
  const news = x.events.filter(e => e.type === 'new-mail'); assert.equal(news.length, 1); assert.deepEqual(news[0]!.type === 'new-mail' && news[0]!.messages.map(m => m.id), [ids[0]]);
});

test('a rule that looks at the text still does its work when Outlookout is closed before the text is here', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-rules-')); let there = false; const fetchBody = async (m: { subject: string }) => { if (!there) throw new MailError('offline', 'No connection'); return Buffer.from(`Subject: ${m.subject}\r\nContent-Type: text/html\r\n\r\n<p>${'word '.repeat(300)}</p><p>unsubscribe here</p>`); };
  const x = setup(t, { fetchBody }, dir), inbox = x.store.role(x.id, 'inbox'), keep = x.store.createFolder(x.id, null, 'Newsletters');
  x.manager.rules.save({ name: 'News', enabled: true, stop: false, conditions: { body: 'unsubscribe' }, actions: { moveTo: keep.id } });
  x.manager.start(); await until(() => x.ctx()); const ids = x.store.upsert(inbox.id, [1, 2, 3, 4].map(incoming)); x.ctx().arrived(ids, inbox, false);
  await new Promise(r => setTimeout(r, 100)); await x.manager.stop(); there = true;
  // One was moved by the person, and of one the text has come but nothing else.
  x.store.move([ids[1]!], x.store.role(x.id, 'archive').id); x.store.saveBodies([{ id: ids[2]!, raw: await fetchBody({ subject: 'Hello 3' }) }]); x.store.db.run('DELETE FROM messages WHERE id=?', ids[3]!);
  const events: OutlookoutEvent[] = [], again = new Manager({ store: x.store, emit: e => events.push(e), encrypt: async s => s, decrypt: async s => s, onFatal: assert.ifError, makeProvider: async () => ({ sync: async () => {}, wait: (ms, signal) => new Promise(r => { const n = setTimeout(r, 200); signal.addEventListener('abort', () => { clearTimeout(n); r(); }); }), execute: async () => {}, fetchBody, send: async () => ({ savedToSent: false }), close: async () => {} }) }); t.after(() => again.stop());
  const waits = () => x.store.db.all("SELECT key FROM kv WHERE key LIKE 'sort:%'").length; assert.equal(waits(), 4); again.start(); await until(() => !waits());
  assert.deepEqual(x.store.messages(ids).map(m => [m.id, m.folderId]).sort(), [[ids[0], keep.id], [ids[1], x.store.role(x.id, 'archive').id], [ids[2], keep.id]]); assert.deepEqual(events.filter(e => e.type === 'new-mail'), []);
});

test('a rule is done with a message once, whatever goes wrong right after, and leaves alone what was deleted while it was being read', async t => {
  const big = Buffer.from(`Subject: Hello\r\n\r\n${'unsubscribe here, or stay with us\r\n'.repeat(200_000)}`), x = setup(t, { fetchBody: async () => big }), inbox = x.store.role(x.id, 'inbox'), { store } = x, log = console.error; console.error = () => {}; t.after(() => { console.error = log; });
  x.manager.rules.save({ name: 'News', enabled: true, stop: false, conditions: { body: 'unsubscribe' }, actions: { flag: true } }); x.manager.start(); await until(() => x.ctx());
  const waits = () => store.db.all("SELECT key FROM kv WHERE key LIKE 'sort:%'").length, setKv = store.setKv.bind(store); let full = false;
  const [a] = store.upsert(inbox.id, [incoming(1)]) as [number]; store.setFlag = (f => (ids: number[], ...rest: never[]) => { const r = f.call(store, ids, ...rest as []); full = true; return r; })(store.setFlag as (ids: number[], ...rest: never[]) => never) as never;
  store.setKv = (k, v) => { if (full && k.startsWith('sort:')) throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 }); setKv(k, v); };
  x.ctx().arrived([a], inbox, false); await until(() => store.message(a)!.flag === 1); await new Promise(r => setTimeout(r, 100)); assert.equal(waits(), 0, 'what it has done and that it has done it are one thing'); full = false;
  const [b] = store.upsert(inbox.id, [incoming(2)]) as [number], save = store.saveBodies.bind(store); store.saveBodies = d => { save(d); queueMicrotask(() => { if (d.some(m => m.id === b)) store.remove([b]); }); };
  x.ctx().arrived([b], inbox, false); await until(() => store.message(b)!.bodyState === 1 && !waits()); assert.deepEqual([store.message(b)!.flag, store.message(b)!.folderId], [0, store.role(x.id, 'trash').id]);
});

test('two rules for one message: when the first takes it to another account, the second is about it there', async t => {
  const x = setup(t), inbox = x.store.role(x.id, 'inbox'), other = x.store.addAccount({ kind: 'imap', email: 'work@example.com', name: 'Work', config: {}, secret: '{}' }), there = x.store.role(other, 'inbox'), kept = x.store.createFolder(other, null, 'Kept');
  const [id] = x.store.upsert(inbox.id, [incoming(1)]) as [number]; x.store.saveBodies([{ id, raw: Buffer.from('Subject: Hello 1\r\n\r\nhello') }]);
  const rule = (name: string, actions: object) => x.manager.rules.save({ name, enabled: true, stop: false, conditions: { subject: 'hello' }, actions });
  rule('1', { moveTo: there.id }); rule('2', { flag: true }); rule('3', { moveTo: kept.id }); assert.deepEqual(x.manager.rules.apply([id]), []);
  const all = x.store.db.all<{ f: number; flag: number }>('SELECT folder_id f, flag FROM messages ORDER BY id').map(r => [r.f, r.flag]); assert.deepEqual(all, [[x.store.role(x.id, 'trash').id, 0], [kept.id, 1]]);
});

test('drafts: kept on close, an untouched reply is not, attachments and inline pictures survive reopening', async t => {
  const x = setup(t), inbox = x.store.role(x.id, 'inbox').id, drafts = x.store.role(x.id, 'drafts').id;
  const [src] = x.store.upsert(inbox, [incoming(1)]) as [number]; x.store.saveBodies([{ id: src, raw: Buffer.from('From: Ann <ann@example.com>\r\nTo: me@example.com, carl@example.com\r\nCc: Dee <dee@example.com>\r\nSubject: Re: Hello 1\r\nMessage-ID: <1@example.com>\r\nDate: Tue, 22 Dec 2026 10:00:00 +1000\r\nContent-Type: text/html\r\n\r\n<p onclick="x()">Hi</p><script>bad()</script>') }]);
  const r = await x.composer.create({ mode: 'replyAll', sourceId: src });
  assert.equal(r.subject, 'RE: Hello 1'); assert.deepEqual([r.to, r.cc].map(l => l.map(a => a.address)), [['ann@example.com'], ['carl@example.com', 'dee@example.com']]);
  assert.match(r.html, /id="outlookout-quote"/); assert.doesNotMatch(r.html, /<script/);
  await x.composer.close(r.id); assert.equal(x.store.folder(drafts).total, 0);
  const d = await write(x.composer);
  x.composer.attach(d.id, [{ name: 'plan.pdf', mime: 'application/pdf', data: Buffer.from('%PDF-1.4 test') }, { name: 'pic.png', mime: 'image/png', data: Buffer.from('png!'), cid: 'pic@1' }]);
  x.composer.save({ ...d, subject: 'Plans', html: '<p>See <img src="cid:pic@1"></p>' }); await x.composer.close(d.id);
  assert.equal(x.store.folder(drafts).total, 1);
  const again = await x.composer.load(d.id);
  assert.deepEqual(new Map(again.attachments.map(a => [a.name, a.cid])), new Map([['plan.pdf', undefined], ['pic.png', 'pic@1']]));
  assert.equal(x.composer.file(d.id, 'pic@1')!.data.toString(), 'png!');
});

test('a move the server refuses puts the message back once, with no duplicate', async t => {
  const x = setup(t, { execute: async op => { if (op.kind === 'move') throw new MailError('rejected', 'No permission'); } });
  const inbox = x.store.role(x.id, 'inbox').id, archive = x.store.role(x.id, 'archive').id, [a] = x.store.upsert(inbox, [{ ...incoming(1), uid: 5, remoteId: `${inbox}:5` }]) as [number];
  x.store.archive([a]); assert.equal(x.store.message(a)!.folderId, archive); x.manager.start();
  await until(() => x.store.pendingOps(x.id) === 0); await until(() => x.store.message(a)!.folderId === inbox);
  assert.deepEqual([x.store.message(a)!.uid, x.store.folder(inbox).total, x.store.folder(archive).total], [5, 1, 0]);
});

test('a shared mailbox uses its owner\'s sign-in, and both see a renewed one', async t => {
  const x = setup(t), owner = x.store.addAccount({ kind: 'graph', email: 'dana@contoso.com', name: 'Dana', config: {}, secret: '{"refreshToken":"r1"}' }), shared = x.store.addAccount({ kind: 'graph', email: 'info@contoso.com', name: 'Info', config: { sharedFrom: owner } });
  const a = x.manager.secrets(owner), b = x.manager.secrets(shared);
  assert.equal((await b.secret()).refreshToken, 'r1');
  await b.saveSecret({ refreshToken: 'r2' }); assert.equal((await a.secret()).refreshToken, 'r2');
  assert.deepEqual([x.store.encryptedSecret(owner), x.store.encryptedSecret(shared)], ['{"refreshToken":"r2"}', null], 'kept once, with the account it belongs to');
  x.store.updateAccount(owner, { secret: '{"refreshToken":"r3"}' }); x.manager.signedIn(owner);
  assert.equal((await b.secret()).refreshToken, 'r3');
});

test('a saved sign-in that can’t be read asks for a new one, and is still there for the next start', async t => {
  let asked = 0, readable = false;
  const x = setup(t), secret = () => x.store.encryptedSecret(x.id), before = secret();
  const manager = new Manager({ store: x.store, emit: () => {}, encrypt: async s => s, onFatal: e => { throw e; },
    decrypt: async s => { asked++; if (!readable) throw new Error('Your Mac didn’t let Outlookout read its saved sign-in.'); return s; },
    makeProvider: async c => { await c.secret(); return { sync: async () => {}, wait: (_ms, signal) => new Promise(r => { signal.addEventListener('abort', () => r()); }), execute: async () => {}, fetchBody: async () => Buffer.from(''), send: async () => ({ savedToSent: false }), close: async () => {} } as Provider; } });
  t.after(() => manager.stop()); manager.start();
  await until(() => manager.status(x.id).state === 'auth');
  assert.equal(manager.status(x.id).message, 'Your Mac didn’t let Outlookout read its saved sign-in.');
  await new Promise(r => setTimeout(r, 1000)); assert.ok(asked <= 3, `each part of an account asks once, not again and again (${asked})`);
  assert.equal(secret(), before, 'nothing was thrown away');
  readable = true; manager.wake('full'); await until(() => manager.status(x.id).state === 'idle');
});
