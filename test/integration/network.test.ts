import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { SMTPServer } from 'smtp-server';
import { Composer } from '../../src/engine/compose.ts';
import { Manager } from '../../src/engine/manager.ts';
import type { MailError } from '../../src/engine/provider.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { checkLogin } from '../../src/engine/sync/detect.ts';
import { ImapProvider } from '../../src/engine/sync/imap.ts';
import type { AccountConfig, OutlookoutEvent } from '../../src/shared/types.ts';
import { app, matches, newUser, truth, until } from '../support/dovecot/app.ts';
import { password, startDovecot, type Seed } from '../support/dovecot/server.ts';

const s = await startDovecot('full'), skip = typeof s === 'string' ? s : false, server = s as Exclude<typeof s, string>;
after(() => skip || server.stop());
const many = (n: number, name = 'm') => Array.from({ length: n }, (_, i): Seed => ({ subject: `${name}${i + 1}`, id: `${name}${i + 1}`, date: Date.now() - (n - i) * 60_000 }));

/** An outgoing server that puts what it accepts into the recipient's Inbox. */
async function outgoing(t: { after(fn: () => unknown): void }, deliver: (raw: Buffer) => Promise<unknown> = async () => {}) {
  let sent = 0;
  const smtp = new SMTPServer({ disabledCommands: ['STARTTLS'], allowInsecureAuth: true, logger: false,
    onAuth: (a, _s, done) => a.password === password ? done(null, { user: 'a' }) : done(Object.assign(new Error('5.7.8 Bad credentials'), { responseCode: 535 })),
    onData: (stream, _session, done) => { const c: Buffer[] = []; stream.on('data', d => c.push(d)); stream.on('end', () => { sent++; deliver(Buffer.concat(c)).then(() => done(), done); }); } });
  smtp.on('error', () => {}); await new Promise<void>(r => smtp.listen(0, '127.0.0.1', r)); t.after(() => smtp.close(() => {}));
  return { sent: () => sent, config: { host: '127.0.0.1', port: (smtp.server.address() as AddressInfo).port, security: 'none' as const, username: 'me' } };
}

test('checking a new account says which half is wrong and why', { skip }, async t => {
  const u = newUser(), good: AccountConfig = { imap: server.config(u), smtp: (await outgoing(t)).config }, fails = async (c: AccountConfig, pass: string, kind: string, re: RegExp) => assert.rejects(checkLogin(c, pass, server.tls), (e: MailError) => { assert.match(e.message, re); assert.equal(e.kind, kind); return true; });
  await checkLogin(good, password, server.tls);
  await fails(good, 'wrong', 'auth', /^127\.0\.0\.1 didn't accept the user name or password/);
  await fails({ ...good, smtp: { ...good.smtp!, port: 1 } }, password, 'offline', /^Receiving mail works, but sending doesn't: .*isn't accepting connections on port 1/);
  await fails({ ...good, imap: { ...good.imap!, port: 1 } }, password, 'offline', /^Sending mail works, but receiving doesn't:/);
  await fails({ imap: good.imap }, password, 'rejected', /outgoing mail server/);
  await assert.rejects(checkLogin(good, password), (e: MailError) => /certificate .* can't be trusted/.test(e.message) && !/user name/.test(e.message), 'an unknown certificate is never accepted');
});

test('the mail server restarting in the middle of a download', { skip }, async t => {
  const u = newUser(); await server.seed(u, 'INBOX', many(1500)); const a = app(t, server, u, { retryMs: [200, 500, 1000, 2000] }); let page = 0, back: Promise<void> | null = null;
  a.onBreathe = () => { if (++page === 3) back = server.restart(); };
  for (let i = 0; i < 10 && !a.folder('inbox').complete; i++) await a.sync().catch(e => { assert.equal((e as MailError).kind, 'offline'); return back; });
  await back; assert.ok(page >= 3); await a.sync(); await matches(a, await server.other(u));
});

test('a connection that goes quiet without closing is replaced instead of waited on', { skip }, async t => {
  const u = newUser(); await server.seed(u, 'INBOX', many(3)); const a = app(t, server, u), c = await server.other(u); await a.sync(); const before = server.wire.opened;
  server.wire.freeze(); await c.append('INBOX', 'Subject: after\r\n\r\nx'); t.mock.method(Date, 'now', ((now: () => number) => () => now() + 60_000)(Date.now)); // a minute later
  const began = performance.now(); await a.sync(true); assert.ok(a.subjects('Inbox').includes('after')); assert.ok(performance.now() - began < 14_000); assert.equal(server.wire.opened, before + 1);
});

test('the whole app: download, new mail, sending, a break in the connection, and two computers on one account', { skip }, async t => {
  const u = newUser(), c = await server.other(u); await server.seed(u, 'INBOX', many(300)); const smtp = await outgoing(t, raw => c.append('INBOX', raw));
  const computer = (config: AccountConfig) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-app-')), store = new MailStore(dir), events: OutlookoutEvent[] = [], fatal: unknown[] = []; store.setSettings({ undoSendSeconds: 0 });
    const id = store.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config, secret: JSON.stringify({ password }) });
    const manager = new Manager({ store, emit: e => events.push(e), encrypt: async x => x, decrypt: async x => x, onFatal: e => fatal.push(e), makeProvider: async ctx => new ImapProvider(ctx, { tlsOptions: server.tls }) });
    store.onOp = a => manager.wake('ops', a); manager.start();
    t.after(async () => { await manager.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); assert.deepEqual(fatal, []); });
    const n = (sql: string) => store.db.get<{ n: number }>(`SELECT COUNT(*) n FROM messages WHERE ${sql}`)!.n, ids = (where: string) => store.db.all<{ id: number }>(`SELECT id FROM messages WHERE ${where}`).map(x => x.id);
    return { store, id, manager, events, n, ids, news: () => events.flatMap(e => e.type === 'new-mail' ? e.messages.map(m => m.subject) : []) };
  };
  const config: AccountConfig = { imap: server.config(u), smtp: smtp.config }, x = computer(config), y = computer({ ...config, imap: server.config(u, false) });
  await until('both have everything', () => x.n('body_state=1') === 300 && y.n('body_state=1') === 300, 30_000); assert.deepEqual(x.news(), []);
  await until('it settles down', () => x.manager.status(x.id).state === 'idle' && y.manager.status(y.id).state === 'idle'); await new Promise(r => setTimeout(r, 300));

  await c.append('INBOX', `Subject: hello\r\nMessage-ID: <hello@example.com>\r\n\r\nx`); await until('both hear about it', () => x.news().includes('hello') && y.news().includes('hello'), 5000);
  const composer = new Composer(x.store), d = await composer.create({ mode: 'new', to: [{ name: '', address: 'me@example.com' }] }); composer.save({ ...d, subject: 'To myself', html: '<p>Hi</p>' }); await composer.send(d.id);
  await until('it is sent and arrives', () => x.n("subject='To myself' AND remote_id IS NOT NULL") === 2); assert.equal(smtp.sent(), 1);

  server.wire.up = false; server.wire.cut(); await until('it notices', () => x.manager.status(x.id).state === 'offline');
  const inbox = x.store.role(x.id, 'inbox').id; x.store.remove(x.ids(`folder_id=${inbox} AND subject IN ('m1','m2')`)); x.store.setFlag(x.ids(`folder_id=${inbox} AND subject='m3'`), 1); y.store.archive(y.ids("subject='m4'")); y.store.setRead(y.ids("subject='m5'"), true);
  server.wire.up = true; x.manager.wake('full', x.id); await until('nothing is waiting', () => !x.store.pendingOps(x.id) && !y.store.pendingOps(y.id)); y.manager.wake('full', y.id); x.manager.wake('full', x.id);

  const real = async () => Object.entries(await truth(c)).flatMap(([f, l]) => l.map(m => `${f} ${m}`)).sort(), here = (z: typeof x) => z.store.db.all<{ p: string; uid: number; subject: string; is_read: number; flag: number }>('SELECT f.remote_id p, uid, subject, is_read, flag FROM messages m JOIN folders f ON f.id=m.folder_id').map(m => `${m.p} ${m.uid} ${m.subject} ${m.is_read ? 'read' : 'unread'}${m.flag === 1 ? ' flagged' : ''}`).sort();
  const same = async () => { const r = JSON.stringify(await real()); return JSON.stringify(here(x)) === r && JSON.stringify(here(y)) === r; };
  await until('both computers and the server agree', same).catch(async () => { assert.deepEqual(here(x), await real()); assert.deepEqual(here(y), await real()); });
  const all = await real(); assert.equal(all.length, 303); assert.equal(all.filter(m => m.startsWith('Trash')).length, 2); assert.equal(all.filter(m => m.startsWith('Sent')).length, 1); assert.equal(all.filter(m => m.startsWith('Archive')).length, 1);
});
