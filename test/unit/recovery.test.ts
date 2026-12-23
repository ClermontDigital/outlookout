// What happens to people's mail when something goes wrong: damage, a full disk, a locked file, a crash at a bad moment.
// The rule: only proven damage starts a repair, and nothing is set aside until what replaces it is safely recorded.
import assert from 'node:assert/strict';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Composer } from '../../src/engine/compose.ts';
import { createEngine } from '../../src/engine/engine.ts';
import { Manager } from '../../src/engine/manager.ts';
import { summarize } from '../../src/engine/mime.ts';
import type { Provider } from '../../src/engine/provider.ts';
import { imapKey, MailStore, type RemoteMessage } from '../../src/engine/store/mailstore.ts';

type T = { after(fn: () => void): void };
const temp = (t: T) => { const d = mkdtempSync(path.join(tmpdir(), 'lookout-recovery-')); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
const verify = async (f: string) => { const d = new DatabaseSync(f); try { return d.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check as string).filter(x => x !== 'ok'); } finally { d.close(); } };
const mail = (n: number, extra: Partial<RemoteMessage> = {}): RemoteMessage => ({ remoteId: `r${n}`, messageId: `<m${n}@example.com>`, subject: `Subject ${n}`, from: { name: 'Ann', address: 'ann@example.com' }, to: [{ name: 'Me', address: 'me@example.com' }], received: Date.now() - n * 60_000, size: 1000, isRead: true, flag: 0, hasAttachments: false, ...extra });
const raw = (n: number, words = 300) => Buffer.from(`From: ann@example.com\r\nTo: me@example.com\r\nSubject: Subject ${n}\r\nMessage-ID: <m${n}@example.com>\r\n\r\nBody ${n} ${Array.from({ length: words }, () => Math.random().toString(36)).join(' ')}`);
const account = (s: MailStore, kind: 'imap' | 'graph' = 'imap') => { const id = s.addAccount({ kind, email: 'me@example.com', name: 'Me', config: {}, secret: '{}' }); return { id, inbox: s.role(id, 'inbox').id, sent: s.role(id, 'sent').id, trash: s.role(id, 'trash').id, drafts: s.role(id, 'drafts').id }; };
/** Messages that exist only on this computer. */
function keep(s: MailStore, count: number, words?: number) { const f = s.createFolder(s.localId(), null, 'Old job'), ids: number[] = []; for (let i = 0; i < count; i++) { const id = s.insert(s.localId(), f.id, { ...mail(i), remoteId: null }); s.saveBodies([{ id, raw: raw(i, words) }]); ids.push(id); } return { folder: f.id, ids }; }
const count = (s: MailStore, where = '1') => s.db.get<{ n: number }>(`SELECT COUNT(*) n FROM messages WHERE ${where}`)!.n;
/** The process is gone, without the mark a normal exit leaves. */
const crash = (s: MailStore) => { s.careful.close(); s.content.close(); s.db.close(); };
const flip = (file: string, at: number, bytes = 1) => { const fd = openSync(file, 'r+'), b = Buffer.alloc(bytes); readSync(fd, b, 0, bytes, at); for (let i = 0; i < bytes; i++) b[i]! ^= 0xff; writeSync(fd, b, 0, bytes, at); closeSync(fd); };
/** Change one byte inside one stored message. */
function hurt(dir: string, hash: string) { const file = path.join(dir, 'content/0001.db'), d = new DatabaseSync(file), piece = Buffer.from((d.prepare('SELECT data FROM blobs WHERE hash=?').get(hash) as { data: Uint8Array }).data).subarray(40, 80); d.close(); const at = readFileSync(file).indexOf(piece); assert.ok(at > 0); flip(file, at + 5); }
const wreckIndex = (dir: string, from = 1) => { const f = path.join(dir, 'mail.db'), size = statSync(f).size, fd = openSync(f, 'r+'); for (let at = from * 4096; at < size; at += 8192) writeSync(fd, Buffer.alloc(3000, 0xa5), 0, 3000, at); closeSync(fd); };
const full = () => Object.assign(new Error('database or disk is full'), { errcode: 13 });
const quiet = (t: T) => { const was = console.error; console.error = () => {}; t.after(() => { console.error = was; }); };
const until = async (what: () => unknown, ms = 15_000) => { for (const t = Date.now(); !what();) { if (Date.now() - t > ms) throw new Error(`waited too long for ${what}`); await new Promise(r => setTimeout(r, 20)); } };
const canLock = process.platform !== 'win32' && process.getuid?.() !== 0;

test('one damaged message costs only that message, and the damaged file is kept', async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 12), hash = s.message(ids[4]!)!.content!.hash; s.close(); hurt(dir, hash);
  s = new MailStore(dir);
  assert.equal(s.raw(ids[4]!), null); await s.repairContent(1);
  assert.deepEqual(ids.map(id => Boolean(s.raw(id))), ids.map((_, i) => i !== 4));
  assert.equal(count(s, 'content_shard=1'), 0); assert.ok(readdirSync(path.join(dir, 'quarantine')).some(f => f.startsWith('content-1-')));
  assert.match(s.vault.events[0]!.text, /11 items were recovered.*1 that existed only on this computer/);
  s.close();
});

test('with no room for the copies a repair gives nothing up, and goes on later', async t => {
  quiet(t); const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 12), hash = s.message(ids[4]!)!.content!.hash; s.close(); hurt(dir, hash);
  s = new MailStore(dir); const put = s.content.put.bind(s.content); let calls = 0;
  s.content.put = items => { if (++calls > 3) throw full(); return put(items); };
  s.raw(ids[4]!); await s.repairContent(1);
  assert.equal(count(s, 'content_shard=1'), 12); assert.equal(count(s, 'body_state=1'), 12); assert.ok(existsSync(path.join(dir, 'content/0001.db'))); assert.match(s.vault.events[0]!.text, /Nothing has been given up.*disk is full/);
  assert.ok(s.raw(ids[0]!), 'the sound ones can still be read'); s.close();
  s = new MailStore(dir); s.raw(ids[4]!); await s.repairContent(1);
  assert.equal(ids.filter(id => s.raw(id)).length, 11); s.close();
});

test('stopped after copying but before the index knew: nothing is lost', async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 12), hash = s.message(ids[4]!)!.content!.hash; s.close(); hurt(dir, hash);
  s = new MailStore(dir); await s.content.repair(1); crash(s);
  s = new MailStore(dir); s.raw(ids[4]!); await s.repairContent(1);
  assert.equal(ids.filter(id => s.raw(id)).length, 11); assert.deepEqual(await verify(path.join(dir, 'mail.db')).catch(() => []), []); s.close();
});

test('new mail is never written to a damaged file, and never lost because of one', t => {
  const dir = temp(t); let s = new MailStore(dir); const { folder, ids } = keep(s, 60); s.close();
  const file = path.join(dir, 'content/0001.db'), d = new DatabaseSync(file), root = (d.prepare("SELECT rootpage r FROM sqlite_schema WHERE name='sqlite_autoindex_blobs_1'").get() as { r: number }).r; d.close();
  const fd = openSync(file, 'r+'); writeSync(fd, Buffer.alloc(400, 0xa5), 0, 400, (root - 1) * 4096); closeSync(fd);
  s = new MailStore(dir); const id = s.insert(s.localId(), folder, { ...mail(500), remoteId: null }), text = raw(500); s.saveBodies([{ id, raw: text }]);
  assert.equal(s.message(id)!.content!.shard, 2); assert.deepEqual(s.raw(id), text);
  return s.repairContent(1).then(() => { assert.equal(ids.filter(i => s.raw(i)).length, 60, 'found by walking when the lookup is broken'); s.close(); });
});

test('a mail file or index that can\'t be opened just now is left exactly as it is', { skip: !canLock }, async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 6); await s.backup(verify); s.close();
  const file = path.join(dir, 'content/0001.db'), index = path.join(dir, 'mail.db');
  s = new MailStore(dir); chmodSync(file, 0); assert.throws(() => s.raw(ids[0]!), /backup or antivirus program/); chmodSync(file, 0o600);
  assert.ok(s.raw(ids[0]!)); assert.equal(count(s, 'body_state=1'), 6); s.close();
  chmodSync(index, 0); assert.throws(() => new MailStore(dir), /unable to open/); chmodSync(index, 0o600);
  s = new MailStore(dir); assert.equal(count(s), 6); assert.equal(s.vault.replaced, false); assert.equal(existsSync(path.join(dir, 'quarantine')), false); s.close();
});

test('a damaged index stays until its replacement is ready, however often that fails', async t => {
  const dir = temp(t); let s = new MailStore(dir); keep(s, 40); await s.backup(verify); crash(s); wreckIndex(dir);
  mkdirSync(path.join(dir, 'mail.db.new')); // stands in for a disk that can't take the copy
  for (let i = 0; i < 3; i++) assert.throws(() => new MailStore(dir));
  assert.ok(existsSync(path.join(dir, 'mail.db'))); assert.equal(readdirSync(path.join(dir, 'backup')).length, 1);
  rmSync(path.join(dir, 'mail.db.new'), { recursive: true });
  s = new MailStore(dir); assert.equal(s.vault.restored, true); assert.equal(count(s), 40); assert.equal(await s.reconcile(summarize), 0); assert.equal(s.vault.restored, false); s.close();
});

test('a damaged lookup table inside the index is made again, without going back to a backup', async t => {
  const dir = temp(t); let s = new MailStore(dir); const a = account(s); s.upsert(a.inbox, Array.from({ length: 300 }, (_, i) => mail(i))); await s.backup(verify); s.upsert(a.inbox, [mail(900)]); s.close();
  const file = path.join(dir, 'mail.db'), at = readFileSync(file).lastIndexOf('<m120@example.com>'); flip(file, at + 3);
  s = new MailStore(dir); assert.equal(await s.backup(verify), 'damaged'); s.vault.suspect(); crash(s);
  s = new MailStore(dir); assert.match(s.vault.events[0]!.text, /lookup table.*No mail was affected/); assert.equal(count(s), 301, 'nothing newer than the backup is lost'); assert.equal(await s.backup(verify), 'ok'); s.close();
});

test('damage met while showing a folder asks for a repair and never looks like an empty folder', async t => {
  quiet(t); const dir = temp(t); let s = new MailStore(dir); const a = account(s); s.upsert(a.inbox, Array.from({ length: 3000 }, (_, i) => mail(i, { preview: 'words '.repeat(30) }))); await s.backup(verify); s.close(); wreckIndex(dir, 100);
  const asked: unknown[] = [], e = createEngine({ dataDir: dir, emit: () => {}, encrypt: async x => x, decrypt: async x => x, openUrl: async () => {}, onFatal: x => { asked.push(x); } });
  await assert.rejects(e.call('messages.page', [{ folder: a.inbox, filter: 'all', sort: 'date', desc: true }, 0, 1000]), /being repaired/);
  assert.ok(asked.length); assert.ok(existsSync(path.join(dir, 'check-index'))); e.store.db.close(); e.store.content.close();
  s = new MailStore(dir); assert.equal(s.vault.replaced, true); assert.equal(count(s), 3000); s.close();
});

test('putting mail back can be interrupted; until it is done nothing is cleared out', async t => {
  const dir = temp(t); let s = new MailStore(dir); keep(s, 120, 5); s.close(); for (const f of ['mail.db', 'search.db']) rmSync(path.join(dir, f));
  s = new MailStore(dir); const stop = new AbortController(); let n = 0;
  await s.reconcile(async r => { if (++n === 30) stop.abort(); return summarize(r); }, { signal: stop.signal }); assert.equal(s.vault.restored, true); s.close();
  const d = new DatabaseSync(path.join(dir, 'content/0001.db')); d.exec('UPDATE blobs SET stored=1000'); d.close();
  s = new MailStore(dir); await s.tidy(); assert.equal(await s.reconcile(summarize), 120); assert.equal(s.folders(s.localId()).find(f => f.name === 'Old job')!.total, 120);
  await s.tidy(); assert.equal(s.db.all<{ id: number }>('SELECT id FROM messages').filter(m => s.raw(m.id)).length, 120); s.close();
});

test('a restored backup does not bring back what was deleted, removed or sent since', async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 10), a = account(s), old = s.addAccount({ kind: 'imap', email: 'old@example.com', name: 'Old', config: {}, secret: 'x' });
  s.setSettings({ undoSendSeconds: 0 }); const c = new Composer(s), d = await c.create({ mode: 'new', accountId: a.id, to: [{ name: '', address: 'bob@example.com' }] }); c.save({ ...d, subject: 'Order' }); await c.send(d.id);
  assert.equal(await s.backup(verify), 'ok');
  s.remove(ids.slice(0, 3), true); await s.removeAccount(old); const later = s.insert(s.localId(), s.message(ids[5]!)!.folderId, { ...mail(77), remoteId: null }); s.saveBodies([{ id: later, raw: raw(77) }]); crash(s); wreckIndex(dir);
  s = new MailStore(dir); assert.equal(await s.reconcile(summarize), 1);
  assert.deepEqual(s.db.all<{ subject: string }>("SELECT subject FROM messages WHERE account_id=? ORDER BY subject", s.localId()).map(m => m.subject), [3, 4, 5, 6, 7, 77, 8, 9].map(n => `Subject ${n}`));
  assert.deepEqual(s.accounts().map(x => x.email).sort(), ['', 'me@example.com']); assert.equal(s.encryptedSecret(old), null);
  assert.equal(s.db.get<{ state: string }>('SELECT state FROM outbox')!.state, 'uncertain', 'never sent again without asking'); s.close();
});

test('with index and backups gone, mail comes back where it was filed; deleted mail stays gone and unsent mail becomes a draft', async t => {
  const dir = temp(t); let s = new MailStore(dir); const a = account(s), clients = s.createFolder(a.id, null, 'Clients').id, mine = s.createFolder(s.localId(), null, 'Mine').id;
  for (const [f, r] of [[a.inbox, 'INBOX'], [a.sent, 'Sent'], [clients, 'Clients']] as const) s.setFolderState(f, { remoteId: r });
  const at = (n: number) => mail(n, { uid: n, remoteId: imapKey(a.inbox, n) }), ids = s.upsert(a.inbox, [1, 2, 3, 4].map(at)) as [number, number, number, number]; s.saveBodies(ids.map((id, i) => ({ id, raw: raw(i + 1) })));
  s.move([ids[0]], clients); s.removeRemote(a.inbox, [imapKey(a.inbox, 2)]); s.move([ids[2]], mine);
  const c = new Composer(s), d = await c.create({ mode: 'new', accountId: a.id, to: [{ name: '', address: 'bob@example.com' }] }); c.save({ ...d, subject: 'Waiting' }); await c.send(d.id); s.close();
  for (const f of ['mail.db', 'search.db']) rmSync(path.join(dir, f));
  s = new MailStore(dir); await s.reconcile(summarize);
  const where = s.db.all<{ s: string; f: string; k: string }>('SELECT m.subject s, f.name f, a.kind k FROM messages m JOIN folders f ON f.id=m.folder_id JOIN accounts a ON a.id=m.account_id ORDER BY 1').map(r => `${r.s} in ${r.f} (${r.k})`);
  assert.deepEqual(where, ['Subject 1 in Clients (imap)', 'Subject 3 in Mine (local)', 'Subject 4 in Inbox (imap)', 'Waiting in Drafts (imap)']);
  assert.equal(s.db.get<{ kind: string }>('SELECT kind FROM ops')!.kind, 'draft'); assert.equal(s.db.get('SELECT 1 FROM outbox'), undefined);
  assert.equal(s.db.get<{ n: number }>("SELECT COUNT(*) n FROM folders WHERE uidvalidity='rebuilt'")!.n, 3, 'IMAP folders are matched with the server again'); s.close();
});

test('with index and backups gone, folders keep their place, name and favourites, and rules still know them', async t => {
  const dir = temp(t); let s = new MailStore(dir); const jobs = s.createFolder(s.localId(), null, 'Jobs').id, one = s.createFolder(s.localId(), jobs, 'Smith').id, id = s.insert(s.localId(), one, { ...mail(1), remoteId: null }); s.saveBodies([{ id, raw: raw(1) }]);
  s.renameFolder(jobs, 'Jobs 2027'); s.setFavorite(one, true); const { Rules } = await import('../../src/engine/rules.ts'); new Rules(s).save({ name: 'Smith', enabled: true, stop: false, conditions: { from: 'smith' }, actions: { moveTo: one } }); s.close();
  for (const f of ['mail.db', 'search.db']) rmSync(path.join(dir, f));
  s = new MailStore(dir); await s.reconcile(summarize);
  assert.deepEqual(s.folders().filter(f => !f.role).map(f => [f.id, f.parentId, f.name, f.favorite, f.total]), [[jobs, null, 'Jobs 2027', false, 0], [one, jobs, 'Smith', true, 1]]);
  assert.equal(new Rules(s).list()[0]!.enabled, true); s.close();
});

test('a removed account leaves nothing behind: not in the index, the backups, the search file or the mail files', async t => {
  const dir = temp(t), e = createEngine({ dataDir: dir, emit: () => {}, encrypt: async x => x, decrypt: async x => x, openUrl: async () => {}, onFatal: x => { throw x; } }), s = e.store;
  const id = s.addAccount({ kind: 'graph', email: 'gone@example.com', name: 'Me', config: {}, secret: 'TOKENTOKEN' }), inbox = s.role(id, 'inbox').id; keep(s, 5);
  const ids = s.upsert(inbox, Array.from({ length: 200 }, (_, i) => mail(i, { subject: `Zebrafish ${i}`, preview: 'Quokka' }))); s.saveBodies(ids.map((id, i) => ({ id, raw: raw(i, 5) })));
  s.search.add(ids.map(id => ({ id, subject: 'zebrafish', sender: '', recipients: '', body: 'quokka', files: '' }))); await e.call('health.backup', []); s.vault.note('problem', 'gone@example.com could not be reached'); await e.call('health.backup', []);
  await e.call('accounts.remove', [id]); await until(() => !s.kv('forget')); await e.stop();
  for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(f => path.join(dir, f)).filter(f => statSync(f).isFile())) for (const word of ['TOKENTOKEN', 'gone@example.com', 'Zebrafish', 'zebrafish', 'Quokka', 'quokka']) assert.equal(readFileSync(f).includes(word), false, `${word} in ${path.basename(f)}`);
  assert.equal(readdirSync(path.join(dir, 'backup')).length, 1);
});

test('undoing a move to another account leaves one message, not two', t => {
  const s = new MailStore(temp(t)), a = account(s, 'graph'), mine = s.createFolder(s.localId(), null, 'Mine').id, [id] = s.upsert(a.inbox, [mail(1)]) as [number]; s.saveBodies([{ id, raw: raw(1) }]);
  s.move([id], mine); assert.equal(s.folder(mine).total, 1); s.undo();
  assert.deepEqual([s.folder(mine).total, s.folder(a.trash).total, s.folder(a.inbox).total], [0, 0, 1]); assert.ok(s.raw(id)); s.close();
});

function provider(over: Partial<Provider>): Provider {
  return { sync: async () => {}, execute: async () => {}, fetchBody: async () => raw(1), send: async () => ({ savedToSent: false }), close: async () => {},
    wait: (_ms, signal) => new Promise(r => { const x = setTimeout(done, 100); function done() { clearTimeout(x); r(); } signal.addEventListener('abort', done); }), ...over };
}
const manage = (t: T, s: MailStore, p: Provider) => { const m = new Manager({ store: s, emit: () => {}, encrypt: async x => x, decrypt: async x => x, onFatal: e => { throw e; }, makeProvider: async () => p }); t.after(() => { void m.stop(); }); return m; };

test('a message the server has taken is sent once, even if the disk is too full to record it', async t => {
  quiet(t); const s = new MailStore(temp(t)), a = account(s); s.setSettings({ undoSendSeconds: 0 }); let sent = 0, stuck = 0;
  const c = new Composer(s), d = await c.create({ mode: 'new', accountId: a.id, to: [{ name: '', address: 'bob@example.com' }] }); c.save({ ...d, subject: 'Invoice' }); await c.send(d.id);
  const tx = s.db.tx.bind(s.db); s.db.tx = fn => { if (stuck > 0) { stuck--; throw full(); } return tx(fn); };
  const m = manage(t, s, provider({ send: async () => { sent++; stuck = 2; return { savedToSent: false }; } })); m.start();
  await until(() => s.folder(a.sent).total === 1 && !s.db.get('SELECT 1 FROM outbox'), 40_000); await new Promise(r => setTimeout(r, 300));
  assert.equal(sent, 1); await m.stop(); s.close();
});

test('one failed write does not stop an account from working', async t => {
  quiet(t); const s = new MailStore(temp(t)), a = account(s); s.upsert(a.inbox, [mail(1)]); let fails = 1, syncs = 0;
  const save = s.saveBodies.bind(s); s.saveBodies = items => { if (fails-- > 0) throw full(); save(items); };
  const m = manage(t, s, provider({ sync: async () => { if (++syncs === 1) throw full(); } })); m.start();
  await until(() => count(s, 'body_state=1') === 1 && syncs > 1 && m.status(a.id).state === 'idle', 40_000); await m.stop(); s.close();
});

test('a server that is busy for a long time gets the change in the end', async t => {
  const { MailError } = await import('../../src/engine/provider.ts'); const s = new MailStore(temp(t)), a = account(s), [id] = s.upsert(a.inbox, [mail(1)]) as [number]; let asked = 0, done = false;
  s.setFlag([id], 1); const m = manage(t, s, provider({ execute: async () => { if (++asked < 60) { setTimeout(() => s.db.run('UPDATE ops SET next_at=0'), 2); throw new MailError('retry', 'Busy'); } done = true; } })); m.start();
  await until(() => { m.wake('ops'); return done; }); assert.equal(s.message(id)!.flag, 1); await m.stop(); s.close();
});

test('a draft being written keeps its text when the server\'s copy goes, when it is reopened while closing, and is sent once', async t => {
  const s = new MailStore(temp(t)), a = account(s), c = new Composer(s), text = (id: number) => s.db.get<{ h: string }>("SELECT json_extract(data,'$.html') h FROM drafts WHERE message_id=?", id)?.h;
  const d = await c.create({ mode: 'new', accountId: a.id, to: [{ name: '', address: 'bob@example.com' }] }); s.setRemoteId(d.id, imapKey(a.drafts, 7), 7); c.save({ ...d, subject: 'Plan', html: '<p>an hour of typing</p>' });
  s.removeRemote(a.drafts, [imapKey(a.drafts, 7)]); assert.equal(text(d.id), '<p>an hour of typing</p>');
  const closing = c.close(d.id); await c.load(d.id); c.save({ ...d, subject: 'Plan', html: '<p>and more</p>' }); await closing; assert.equal(text(d.id), '<p>and more</p>');
  const both = await Promise.all([c.send(d.id), c.send(d.id)]); assert.equal(both[0].outboxId, both[1].outboxId); assert.equal(s.db.get<{ n: number }>('SELECT COUNT(*) n FROM outbox')!.n, 1); assert.match(s.raw(d.id)!.toString(), /and more/); s.close();
});

test('a message that hangs or crashes the engine is left alone after that, and can be tried again', async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 2), hash = s.message(ids[0]!)!.content!.hash; crash(s);
  writeFileSync(path.join(dir, 'reading'), hash); s = new MailStore(dir, { hung: true });
  await assert.rejects(s.careful.read(hash, () => 1), /not opened any more/); assert.equal(await s.careful.read('another', () => 1), 1); crash(s);
  s = new MailStore(dir); assert.ok(s.careful.refused(hash)); s.careful.forgive(); assert.equal(await s.careful.read(hash, () => 1), 1); s.close();
  for (const [i, no] of [[1, false], [2, true]] as const) { writeFileSync(path.join(dir, 'reading'), hash); s = new MailStore(dir); assert.equal(s.careful.refused(hash), no, `crash ${i}`); crash(s); }
});

test('search being out of order never stands in the way of the mail', { skip: !canLock }, t => {
  const dir = temp(t); let s = new MailStore(dir); const { folder } = keep(s, 3); s.close(); chmodSync(path.join(dir, 'search.db'), 0);
  s = new MailStore(dir); assert.match(s.search.off!, /mail files/); const q = { folder, filter: 'all', sort: 'date', desc: true } as const; assert.equal(s.page(q, 0, 9).length, 3); assert.equal(s.page({ ...q, search: 'body' }, 0, 9).length, 0); s.close(); chmodSync(path.join(dir, 'search.db'), 0o600);
  s = new MailStore(dir); assert.equal(s.search.off, null); s.close();
});
