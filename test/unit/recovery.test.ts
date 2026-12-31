// What happens to people's mail when something goes wrong: damage, a full disk, a locked file, a crash at a bad moment.
// The rule: only proven damage starts a repair, and nothing is set aside until what replaces it is safely recorded.
import assert from 'node:assert/strict';
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Composer } from '../../src/engine/compose.ts';
import { createEngine } from '../../src/engine/engine.ts';
import { saveBatch } from '../../src/engine/importers/save.ts';
import { Manager } from '../../src/engine/manager.ts';
import { isDamage } from '../../src/engine/store/db.ts';
import { Pim } from '../../src/engine/store/pim.ts';
import { summarize } from '../../src/engine/mime.ts';
import type { Provider } from '../../src/engine/provider.ts';
import { imapKey, MailStore, type RemoteMessage } from '../../src/engine/store/mailstore.ts';
import { bytesOf, flip, hurt as hurtIn, INDEX, INDEXES, Look, small } from '../support/mailbox.ts';

type T = { after(fn: () => void): void };
const temp = (t: T) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-recovery-')); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
const verify = async (f: string) => { const d = new Look(f); try { return d.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check as string).filter(x => x !== 'ok'); } catch (e) { if (isDamage(e)) return [(e as Error).message]; throw e; } finally { d.close(); } };
const mail = (n: number, extra: Partial<RemoteMessage> = {}): RemoteMessage => ({ remoteId: `r${n}`, messageId: `<m${n}@example.com>`, subject: `Subject ${n}`, from: { name: 'Ann', address: 'ann@example.com' }, to: [{ name: 'Me', address: 'me@example.com' }], received: Date.now() - n * 60_000, size: 1000, isRead: true, flag: 0, hasAttachments: false, ...extra });
const raw = (n: number, words = 300) => Buffer.from(`From: ann@example.com\r\nTo: me@example.com\r\nSubject: Subject ${n}\r\nMessage-ID: <m${n}@example.com>\r\n\r\nBody ${n} ${Array.from({ length: words }, () => Math.random().toString(36)).join(' ')}`);
const account = (s: MailStore, kind: 'imap' | 'graph' = 'imap') => { const id = s.addAccount({ kind, email: 'me@example.com', name: 'Me', config: {}, secret: '{}' }); return { id, inbox: s.role(id, 'inbox').id, sent: s.role(id, 'sent').id, trash: s.role(id, 'trash').id, drafts: s.role(id, 'drafts').id }; };
/** Messages that exist only on this computer. */
function keep(s: MailStore, count: number, words?: number) { const f = s.createFolder(s.localId(), null, 'Old job'), ids: number[] = []; for (let i = 0; i < count; i += 10) { const some = Array.from({ length: Math.min(10, count - i) }, (_, k) => i + k), at = s.db.tx(() => some.map(n => s.insert(s.localId(), f.id, { ...mail(n), remoteId: null }))); s.saveBodies(at.map((id, k) => ({ id, raw: raw(some[k]!, words) }))); ids.push(...at); } return { folder: f.id, ids }; }
const count = (s: MailStore, where = '1') => s.db.get<{ n: number }>(`SELECT COUNT(*) n FROM messages WHERE ${where}`)!.n;
/** The process is gone, without the mark a normal exit leaves. */
const crash = (s: MailStore) => { s.careful.close(); s.content.close(); s.db.close(); s.vault.release(); };
/** Change one byte inside one stored message. */
const hurt = (dir: string, hash: string, n = 1) => hurtIn(path.join(dir, `content/000${n}.db`), hash);
const wreckIndex = (dir: string, from = 1) => { const f = path.join(dir, INDEX), size = statSync(f).size, fd = openSync(f, 'r+'); for (let at = from * 4096; at < size; at += 8192) writeSync(fd, Buffer.alloc(3000, 0xa5), 0, 3000, at); closeSync(fd); };
const full = () => Object.assign(new Error('database or disk is full'), { errcode: 13 });
const quiet = (t: T) => { const was = console.error; console.error = () => {}; t.after(() => { console.error = was; }); };
const until = async (what: () => unknown, ms = 15_000) => { for (const t = Date.now(); !what();) { if (Date.now() - t > ms) throw new Error(`waited too long for ${what}`); await new Promise(r => setTimeout(r, 20)); } };
const canLock = process.platform !== 'win32' && process.getuid?.() !== 0;

test('an index that a power cut has left empty is not taken for a new mailbox', async t => {
  for (const kept of [true, false]) {
    const dir = temp(t); let s = new MailStore(dir); const a = account(s), { ids } = keep(s, 12); s.setSettings({ undoSendSeconds: 20 }); if (kept) assert.equal(await s.backup(verify), 'ok'); s.close(); writeFileSync(path.join(dir, INDEX), '');
    s = new MailStore(dir); assert.equal(s.vault.restored, true); await s.reconcile(summarize); await s.tidy(); assert.equal(count(s, 'body_state=1'), ids.length); assert.ok(s.accounts().some(x => x.id === a.id)); assert.equal(s.settings().undoSendSeconds, 20); s.close();
  }
});

test('damage to the pages of a mail file that lead to all the others costs only what is on them', async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 120), big = s.insert(s.localId(), s.message(ids[0]!)!.folderId, { ...mail(500), remoteId: null }); s.saveBodies([{ id: big, raw: raw(500, 30_000) }]); ids.push(big); s.close(); const file = path.join(dir, 'content/0001.db'), clean = readFileSync(file);
  const d = new Look(file), root = (name: string) => d.prepare('SELECT rootpage n FROM sqlite_schema WHERE name=?').get(name)!.n as number, items = root('blobs'), table = root('sqlite_autoindex_blobs_1'); d.close(); assert.equal(bytesOf(file)[(items - 1) * 4096], 5, 'this page has to be one that leads to others');
  for (const pages of [[items], [table], [items, table], [1, items, table]]) for (const what of [0, 0xa5]) {
    writeFileSync(file, clean); for (const p of pages) { const fd = openSync(file, 'r+'); writeSync(fd, Buffer.alloc(4096, what), 0, 4096, (p - 1) * 4096); closeSync(fd); }
    const box = path.join(temp(t), 'box'); cpSync(dir, box, { recursive: true }); s = new MailStore(box); await s.repairContent(1); assert.equal(ids.filter(id => s.raw(id)?.includes(s.message(id)!.subject)).length, ids.length, `${pages} ${what}`);
    // Without an index that knows what should be in there as well.
    s.close(); rmSync(box, { recursive: true }); cpSync(dir, box, { recursive: true }); loseIndex(box); s = new MailStore(box); await s.reconcile(summarize); assert.equal(count(s, 'body_state=1'), ids.length, `${pages} ${what}, no index`); s.close();
  }
});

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
  s = new MailStore(dir); const put = s.content.put.bind(s.content);
  s.content.put = items => { put(items.slice(0, 3)); throw full(); };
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
  assert.equal(ids.filter(id => s.raw(id)).length, 11); assert.deepEqual(await verify(path.join(dir, INDEX)).catch(() => []), []); s.close();
});

test('new mail is never written to a damaged file, and never lost because of one', t => {
  const dir = temp(t); let s = new MailStore(dir); const { folder, ids } = keep(s, 60); s.close();
  const file = path.join(dir, 'content/0001.db'), d = new Look(file), root = (d.prepare("SELECT rootpage r FROM sqlite_schema WHERE name='sqlite_autoindex_blobs_1'").get() as { r: number }).r; d.close();
  const fd = openSync(file, 'r+'); writeSync(fd, Buffer.alloc(400, 0xa5), 0, 400, (root - 1) * 4096); closeSync(fd);
  s = new MailStore(dir); const id = s.insert(s.localId(), folder, { ...mail(500), remoteId: null }), text = raw(500); s.saveBodies([{ id, raw: text }]);
  assert.equal(s.message(id)!.content!.shard, 2); assert.deepEqual(s.raw(id), text);
  return s.repairContent(1).then(() => { assert.equal(ids.filter(i => s.raw(i)).length, 60, 'found by walking when the lookup is broken'); s.close(); });
});

test('a mail file or index that can\'t be opened just now is left exactly as it is', { skip: !canLock }, async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 6); await s.backup(verify); s.close();
  const file = path.join(dir, 'content/0001.db'), index = path.join(dir, INDEX);
  s = new MailStore(dir); chmodSync(file, 0); assert.throws(() => s.raw(ids[0]!), /backup or antivirus program/); chmodSync(file, 0o600);
  assert.ok(s.raw(ids[0]!)); assert.equal(count(s, 'body_state=1'), 6); s.close();
  chmodSync(index, 0); assert.throws(() => new MailStore(dir), /unable to open/); chmodSync(index, 0o600);
  s = new MailStore(dir); assert.equal(count(s), 6); assert.equal(s.vault.replaced, false); assert.equal(existsSync(path.join(dir, 'quarantine')), false); s.close();
});

test('a damaged index stays until its replacement is ready, however often that fails', async t => {
  const dir = temp(t); let s = new MailStore(dir); keep(s, 40); await s.backup(verify); crash(s); wreckIndex(dir);
  mkdirSync(path.join(dir, `${INDEX}.new`)); // stands in for a disk that can't take the copy
  for (let i = 0; i < 3; i++) assert.throws(() => new MailStore(dir));
  assert.ok(existsSync(path.join(dir, INDEX))); assert.equal(readdirSync(path.join(dir, 'backup')).length, 1);
  rmSync(path.join(dir, `${INDEX}.new`), { recursive: true });
  s = new MailStore(dir); assert.equal(s.vault.restored, true); assert.equal(count(s), 40); assert.equal(await s.reconcile(summarize), 0); assert.equal(s.vault.restored, false); s.close();
});

test('a damaged lookup table inside the index is made again, without going back to a backup', async t => {
  const dir = temp(t); let s = new MailStore(dir); const a = account(s); s.upsert(a.inbox, Array.from({ length: 300 }, (_, i) => mail(i))); await s.backup(verify); s.upsert(a.inbox, [mail(900)]); s.close();
  const file = path.join(dir, INDEX), at = bytesOf(file).lastIndexOf('<m120@example.com>'); flip(file, at + 3);
  s = new MailStore(dir); assert.equal(await s.backup(verify), 'damaged'); s.vault.suspect(); crash(s);
  s = new MailStore(dir); assert.match(s.vault.events[0]!.text, /lookup table.*No mail was affected/); assert.equal(count(s), 301, 'nothing newer than the backup is lost'); assert.equal(await s.backup(verify), 'ok'); s.close();
});

test('damage met while showing a folder asks for a repair and never looks like an empty folder', async t => {
  quiet(t); const dir = temp(t); let s = new MailStore(dir); const a = account(s); s.upsert(a.inbox, Array.from({ length: 3000 }, (_, i) => mail(i, { preview: 'words '.repeat(30) }))); await s.backup(verify); s.close(); wreckIndex(dir, 100);
  const asked: unknown[] = [], e = createEngine({ dataDir: dir, emit: () => {}, encrypt: async x => x, decrypt: async x => x, openUrl: async () => {}, onFatal: x => { asked.push(x); } });
  await assert.rejects(e.call('messages.page', [{ folder: a.inbox, filter: 'all', sort: 'date', desc: true }, 0, 1000]), /being repaired/);
  assert.ok(asked.length); assert.ok(existsSync(path.join(dir, 'check-index'))); crash(e.store);
  s = new MailStore(dir); assert.equal(s.vault.replaced, true); assert.equal(count(s), 3000); s.close();
});

test('putting mail back can be interrupted; until it is done nothing is cleared out', async t => {
  const dir = temp(t); let s = new MailStore(dir); keep(s, 120, 5); s.close(); for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f));
  s = new MailStore(dir); const stop = new AbortController(); let n = 0;
  await s.reconcile(async r => { if (++n === 30) stop.abort(); return summarize(r); }, { signal: stop.signal }); assert.equal(s.vault.restored, true); s.close();
  const d = new Look(path.join(dir, 'content/0001.db')); d.exec('UPDATE blobs SET stored=1000'); d.close();
  s = new MailStore(dir); await s.tidy(); assert.equal(await s.reconcile(summarize), 120); assert.equal(s.folders(s.localId()).find(f => f.name === 'Old job')!.total, 120);
  await s.tidy(); assert.equal(s.db.all<{ id: number }>('SELECT id FROM messages').filter(m => s.raw(m.id)).length, 120); s.close();
});

test('an older copy of the index, put back by a backup tool, costs no mail that is only on this computer', async t => {
  quiet(t); const dir = temp(t), aside = temp(t); let s = new MailStore(dir); const f = s.createFolder(s.localId(), null, 'Old job').id;
  const add = (from: number) => { const some = Array.from({ length: 10 }, (_, k) => from + k), at = s.db.tx(() => some.map(n => s.insert(s.localId(), f, { ...mail(n), remoteId: null }))); s.saveBodies(at.map((id, k) => ({ id, raw: raw(some[k]!) }))); };
  add(0); s.close(); for (const i of readdirSync(dir).filter(n => /^(index|mail)\.db/.test(n))) cpSync(path.join(dir, i), path.join(aside, i));
  await new Promise(r => setTimeout(r, 20)); s = new MailStore(dir); add(10); s.close(); await new Promise(r => setTimeout(r, 20));
  for (const i of readdirSync(dir).filter(n => /^(index|mail)\.db/.test(n))) rmSync(path.join(dir, i)); for (const i of readdirSync(aside)) cpSync(path.join(aside, i), path.join(dir, i));
  s = new MailStore(dir); assert.equal(count(s), 10); const stored = async () => { let n = 0; for (const k of s.content.list()) for await (const p of s.content.walk(k)) n += p.length; return n; };
  await s.tidy(); assert.equal(await stored(), 20, 'nothing is cleared out of the mail files'); assert.equal(s.strangers().length, 1);
  await s.reconcile(summarize); assert.equal(count(s), 20); assert.equal(count(s, 'body_state=1'), 20); for (const m of s.db.all<{ id: number }>('SELECT id FROM messages')) assert.ok(s.raw(m.id));
  // And an index that is up to date still clears out what deletions left behind.
  await s.tidy(); assert.equal(s.strangers().length, 0); s.close();
});

test('a restored backup does not bring back what was deleted, removed or sent since', async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 10), a = account(s), old = s.addAccount({ kind: 'imap', email: 'old@example.com', name: 'Old', config: {}, secret: 'x' });
  s.setSettings({ undoSendSeconds: 0 }); const c = new Composer(s), d = await c.create({ mode: 'new', accountId: a.id, to: [{ name: '', address: 'bob@example.com' }] }); c.save({ ...d, subject: 'Order' }); await c.send(d.id);
  const e = await c.create({ mode: 'new', accountId: a.id, to: [{ name: '', address: 'bob@example.com' }] }); c.save({ ...e, subject: 'Refused at first' }); await c.send(e.id); s.db.run("UPDATE outbox SET state='failed', error='Not now' WHERE message_id=?", e.id);
  assert.equal(await s.backup(verify), 'ok');
  s.remove(ids.slice(0, 3), true); await s.removeAccount(old); const later = s.insert(s.localId(), s.message(ids[5]!)!.folderId, { ...mail(77), remoteId: null }); s.saveBodies([{ id: later, raw: raw(77) }]); crash(s); wreckIndex(dir);
  s = new MailStore(dir); assert.equal(await s.reconcile(summarize), 1);
  assert.deepEqual(s.db.all<{ subject: string }>("SELECT subject FROM messages WHERE account_id=? ORDER BY subject", s.localId()).map(m => m.subject), [3, 4, 5, 6, 7, 77, 8, 9].map(n => `Subject ${n}`));
  assert.deepEqual(s.accounts().map(x => x.email).sort(), ['', 'me@example.com']); assert.equal(s.encryptedSecret(old), null);
  assert.deepEqual(s.db.all<{ state: string; error: string }>('SELECT state, error FROM outbox').map(o => [o.state, /may already have been sent/.test(o.error)]), [['uncertain', true], ['uncertain', true]], 'never sent again without asking, and one that was refused then can have gone since'); s.close();
});

test('with index and backups gone, mail comes back where it was filed; deleted mail stays gone and unsent mail becomes a draft', async t => {
  const dir = temp(t); let s = new MailStore(dir); const a = account(s), clients = s.createFolder(a.id, null, 'Clients').id, mine = s.createFolder(s.localId(), null, 'Mine').id;
  for (const [f, r] of [[a.inbox, 'INBOX'], [a.sent, 'Sent'], [clients, 'Clients']] as const) s.setFolderState(f, { remoteId: r });
  const at = (n: number) => mail(n, { uid: n, remoteId: imapKey(a.inbox, n) }), ids = s.upsert(a.inbox, [1, 2, 3, 4].map(at)) as [number, number, number, number]; s.saveBodies(ids.map((id, i) => ({ id, raw: raw(i + 1) })));
  s.move([ids[0]], clients); s.removeRemote(a.inbox, [imapKey(a.inbox, 2)]); s.move([ids[2]], mine);
  const c = new Composer(s), d = await c.create({ mode: 'new', accountId: a.id, to: [{ name: '', address: 'bob@example.com' }] }); c.save({ ...d, subject: 'Waiting' }); await c.send(d.id); s.close();
  for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f));
  s = new MailStore(dir); await s.reconcile(summarize);
  const where = s.db.all<{ s: string; f: string; k: string }>('SELECT m.subject s, f.name f, a.kind k FROM messages m JOIN folders f ON f.id=m.folder_id JOIN accounts a ON a.id=m.account_id ORDER BY 1').map(r => `${r.s} in ${r.f} (${r.k})`);
  assert.deepEqual(where, ['Subject 1 in Clients (imap)', 'Subject 3 in Mine (local)', 'Subject 4 in Inbox (imap)', 'Waiting in Drafts (imap)']);
  assert.equal(s.db.get<{ kind: string }>('SELECT kind FROM ops')!.kind, 'draft'); assert.equal(s.db.get('SELECT 1 FROM outbox'), undefined);
  assert.equal(s.db.get<{ n: number }>("SELECT COUNT(*) n FROM folders WHERE uidvalidity='rebuilt'")!.n, 3, 'IMAP folders are matched with the server again'); s.close();
});

test('with index and backups gone, folders keep their place, name and favourites, and rules still know them', async t => {
  const dir = temp(t); let s = new MailStore(dir); const jobs = s.createFolder(s.localId(), null, 'Jobs').id, one = s.createFolder(s.localId(), jobs, 'Smith').id, id = s.insert(s.localId(), one, { ...mail(1), remoteId: null }); s.saveBodies([{ id, raw: raw(1) }]);
  s.renameFolder(jobs, 'Jobs 2027'); s.setFavorite(one, true); const { Rules } = await import('../../src/engine/rules.ts'); new Rules(s).save({ name: 'Smith', enabled: true, stop: false, conditions: { from: 'smith' }, actions: { moveTo: one } }); s.close();
  for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f));
  s = new MailStore(dir); await s.reconcile(summarize);
  assert.deepEqual(s.folders().filter(f => !f.role).map(f => [f.id, f.parentId, f.name, f.favorite, f.total]), [[jobs, null, 'Jobs 2027', false, 0], [one, jobs, 'Smith', true, 1]]);
  assert.equal(new Rules(s).list()[0]!.enabled, true); s.close();
});

test('a repair of the index that is cut short, or can\'t read the copy of the accounts just then, still brings every account back', { skip: !canLock }, async t => {
  quiet(t); const dir = temp(t); let s = new MailStore(dir); const a = account(s, 'graph'); s.setSettings({ theme: 'clermont-digital' }); s.close();
  const names = () => s.db.all<{ kind: string; secret: string | null }>('SELECT kind, secret FROM accounts ORDER BY kind').map(x => `${x.kind} ${x.secret ?? ''}`.trim()), copy = path.join(dir, readdirSync(dir).find(f => /^profile\./.test(f))!), was = readFileSync(copy);
  for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f), { force: true });
  // The engine ends right after the new index took its place.
  const proto = MailStore.prototype as unknown as { restoreProfile(): void }, real = proto.restoreProfile; proto.restoreProfile = () => { throw Object.assign(new Error('the power went'), { code: 'EIO', syscall: 'read' }); };
  try { assert.throws(() => new MailStore(dir)); } finally { proto.restoreProfile = real; }
  // And the next time the copy can't be read: nothing is started without it, and it is not written over.
  chmodSync(copy, 0); try { assert.throws(() => new MailStore(dir), /EACCES/); } finally { chmodSync(copy, 0o600); }
  assert.deepEqual(readFileSync(copy), was);
  s = new MailStore(dir); assert.deepEqual(names(), ['graph {}', 'local']); assert.equal(s.accounts().find(x => x.kind === 'graph')!.id, a.id); assert.equal(s.settings().theme, 'clermont-digital'); s.close();
  s = new MailStore(dir); assert.deepEqual(names(), ['graph {}', 'local']); s.close();
});

test('groups of people are still there with index and backups gone', async t => {
  const dir = temp(t); let s = new MailStore(dir); s.setGroups([{ id: 5, name: 'Crew', members: [{ name: 'Ana', address: 'ana@example.com' }] }]); s.saveBodies([{ id: s.insert(s.localId(), s.role(s.localId(), 'inbox').id, { ...mail(1), remoteId: null }), raw: raw(1) }]); s.close();
  for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f));
  s = new MailStore(dir); await s.reconcile(summarize); assert.deepEqual(s.groups(), [{ id: 5, name: 'Crew', members: [{ name: 'Ana', address: 'ana@example.com' }] }]); s.close();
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
  // Closed whatever happens: a mailbox left open would keep this whole file from ending.
  try { await until(() => { m.wake('ops'); return done; }, 120_000); assert.equal(s.message(id)!.flag, 1); } finally { await m.stop(); s.close(); }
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

/** Local mail spread over several small files. */
const spread = (dir: string, count: number) => { const s = new MailStore(dir, { shardLimit: 60_000 }), k = keep(s, count); return { s, ...k }; };
const age = (dir: string, days = 30) => { for (const f of readdirSync(path.join(dir, 'content'))) if (f.endsWith('.db')) { const d = new Look(path.join(dir, 'content', f)); d.exec(`UPDATE blobs SET stored=stored-${days * 86_400_000}`); d.close(); } };
const readable = (s: MailStore, ids: number[]) => ids.filter(id => { try { return s.raw(id); } catch { return false; } }).length;
const loseIndex = (dir: string) => { for (const f of [...INDEXES.flatMap(f => [f, `${f}-wal`, `${f}-shm`]), 'search.db', 'backup']) rmSync(path.join(dir, f), { recursive: true, force: true }); };

test('a mail file that is taken away for a while costs nothing, whatever is done meanwhile', async t => {
  quiet(t); const dir = temp(t); let { s, ids } = spread(dir, 60); const a = account(s, 'graph'), [server] = s.upsert(a.inbox, [mail(900)]) as [number]; s.close();
  const file = path.join(dir, 'content/0001.db'), first = () => ids.filter(id => s.message(id)!.content?.shard === 1);
  renameSync(file, file + '.away'); s = new MailStore(dir, { shardLimit: 60_000 }); const gone = first(); assert.ok(gone.length > 5);
  s.db.run('UPDATE messages SET content_hash=?, content_shard=1, body_state=1 WHERE id=?', 'f'.repeat(64), server);
  for (const id of gone) assert.throws(() => s.raw(id), /antivirus program may have taken it/); assert.equal(s.raw(server), null);
  await until(() => s.message(server)!.bodyState === 0); assert.equal(s.wanted(a.id).length, 1, 'what a server has as well is fetched from there');
  assert.match(s.vault.events[0]!.text, /content\/0001\.db.*nothing has been given up/); s.saveBodies([{ id: gone[0]!, raw: raw(700) }]);
  s.move([gone[1]!], s.createFolder(s.localId(), null, 'Later').id); s.close(); age(dir); s = new MailStore(dir, { shardLimit: 60_000 }); await s.tidy(); s.close();
  renameSync(file + '.away', file); age(dir); s = new MailStore(dir, { shardLimit: 60_000 }); await s.watchFiles(); await s.tidy();
  assert.equal(readable(s, ids), 60); s.close(); loseIndex(dir);
  s = new MailStore(dir); await s.reconcile(summarize); assert.equal(s.folders(s.localId()).find(f => f.name === 'Later')!.total, 1, 'and its labels are brought up to date'); s.close();
});

test('a mail file that was away while the index was rebuilt is gone through when it is back', async t => {
  const dir = temp(t); let { s, ids } = spread(dir, 60); s.close(); const file = path.join(dir, 'content/0002.db'); renameSync(file, file + '.away'); loseIndex(dir);
  s = new MailStore(dir); await s.reconcile(summarize); const some = count(s); assert.ok(some > 0 && some < 60); assert.deepEqual(s.strangers(), []); s.close();
  renameSync(file + '.away', file); age(dir); s = new MailStore(dir); assert.deepEqual(s.strangers(), [2]); await s.tidy();
  assert.equal(await s.reconcile(summarize), 60 - some); assert.equal(count(s, 'body_state=1'), ids.length); assert.deepEqual(s.strangers(), []); s.close();
});

test('a mail file that comes back damaged is gone through as well', async t => {
  const dir = temp(t); let { s, ids } = spread(dir, 60); const hash = ids.map(id => s.message(id)!.content!).find(c => c.shard === 2)!.hash; s.close(); const file = path.join(dir, 'content/0002.db'); renameSync(file, file + '.away'); loseIndex(dir);
  s = new MailStore(dir, { shardLimit: 60_000 }); await s.reconcile(summarize); s.close(); renameSync(file + '.away', file);
  hurt(dir, hash, 2);
  s = new MailStore(dir, { shardLimit: 60_000 }); await s.reconcile(summarize); assert.equal(count(s, 'body_state=1'), 59); assert.deepEqual(s.strangers(), []); s.close();
});

test('a new mail file never takes the number of one that is away', t => {
  const dir = temp(t); let { s, folder } = spread(dir, 60); const last = s.content.list().at(-1)!; s.close(); const file = path.join(dir, `content/${String(last).padStart(4, '0')}.db`); renameSync(file, file + '.away');
  s = new MailStore(dir, { shardLimit: 1 }); const id = s.insert(s.localId(), folder, { ...mail(800), remoteId: null }); s.saveBodies([{ id, raw: raw(800) }]); assert.equal(s.message(id)!.content!.shard, last + 1); s.close();
});

test('nor the number of one that was set aside with nothing saved from it', async t => {
  const dir = temp(t); let s = new MailStore(dir); keep(s, 10); s.close(); const file = path.join(dir, 'content/0001.db'); writeFileSync(file, Buffer.alloc(statSync(file).size, 7)); rmSync(file + '-wal', { force: true });
  const quiet = console.error; console.error = () => {}; t.after(() => { console.error = quiet; });
  s = new MailStore(dir); try { s.raw(1); } catch { /* that is the damage */ } await s.repairContent(1); assert.deepEqual(s.content.list(), []); s.close();
  s = new MailStore(dir); const id = s.insert(s.localId(), s.role(s.localId(), 'inbox').id, { ...mail(800), remoteId: null }); s.saveBodies([{ id, raw: raw(800) }]); assert.equal(s.message(id)!.content!.shard, 2); s.close();
});

test('a removed account takes along at once what was attached to its drafts and what its server had taken away', async t => {
  const dir = temp(t), s = new MailStore(dir), a = account(s);
  const ids = s.upsert(a.inbox, [mail(1), mail(2)]); s.saveBodies(ids.map((id, i) => ({ id, raw: raw(i, 5) })));
  const draft = s.insert(a.id, a.drafts, { ...mail(3), remoteId: null, isDraft: true }), [file] = s.content.put([{ raw: Buffer.from('attached'), origin: { account: a.id, folder: 'Drafts', role: 'drafts', remoteId: null, received: 1, isRead: true, flag: 0, kind: 'file' } }]);
  s.db.run('INSERT INTO draft_files(message_id,name,mime,size,content_hash,content_shard) VALUES(?,?,?,?,?,?)', draft, 'a.txt', 'text/plain', 8, file!.hash, file!.shard);
  s.removeRemote(a.inbox, ['r1']); await s.removeAccount(a.id);
  let left = 0; for await (const page of s.content.walk(1)) left += page.length; s.close(); assert.equal(left, 0);
});

test('a message imported into two folders is in both again after the index is lost', async t => {
  const dir = temp(t); let s = new MailStore(dir); const me = s.localId(), one = s.createFolder(me, null, 'One').id, two = s.createFolder(me, null, 'Two').id, all = [1, 2, 3].map(n => raw(n, 5));
  for (const folderId of [one, two]) saveBatch(s, me, all.map((r, n) => ({ folderId, raw: r, meta: { ...mail(n), remoteId: undefined } as never })));
  s.close(); loseIndex(dir); s = new MailStore(dir); await s.reconcile(summarize);
  assert.deepEqual(s.db.all<{ name: string; n: number }>("SELECT f.name, COUNT(*) n FROM messages m JOIN folders f ON f.id=m.folder_id WHERE f.name IN ('One','Two') GROUP BY f.name ORDER BY 1"), [{ name: 'One', n: 3 }, { name: 'Two', n: 3 }]); s.close();
});

test('one wrong byte in a mail file\'s lookup table hides nothing, and a check finds it', async t => {
  for (const how of ['open', 'check', 'rebuild'] as const) {
    const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 400, 2), hash = s.message(ids[200]!)!.content!.hash; s.close();
    const file = path.join(dir, 'content/0001.db'), all = bytesOf(file), at = [all.indexOf(hash), all.lastIndexOf(hash)].find(i => i > 0 && all.subarray(i - 12, i + 76).toString('latin1').replace(/[0-9a-f]/g, '').length < 24 && all[i + 64]! < 32) ?? all.lastIndexOf(hash);
    flip(file, at, 1, 1);
    if (how === 'rebuild') loseIndex(dir);
    s = new MailStore(dir);
    if (how === 'check') assert.equal(await s.content.verify(1), false); else if (how === 'rebuild') await s.reconcile(summarize); else assert.ok(readable(s, ids) >= 399);
    await s.repairContent(1); const now = s.db.all<{ id: number }>('SELECT id FROM messages').map(m => m.id);
    s.close(); age(dir); s = new MailStore(dir); await s.tidy(); assert.ok(readable(s, now) >= 399, how); assert.equal(count(s, 'body_state=1') >= 399, true, how); s.close();
  }
});

test('two damaged mail files repaired at the same time lose only what was damaged', async t => {
  for (const order of [[1, 2], [2, 1]]) {
    const dir = temp(t); let { s, ids } = spread(dir, 60); const pick = (n: number) => s.message(ids.find(id => s.message(id)!.content!.shard === n)!)!.content!.hash, marks = [1, 2].map(n => [n, pick(n)] as const); s.close();
    for (const [n, h] of marks) hurt(dir, h, n);
    s = new MailStore(dir, { shardLimit: 60_000 }); await Promise.all(order.map(n => s.repairContent(n)));
    assert.equal(readable(s, ids), 58); for (const r of s.db.all<{ h: string; n: number }>('SELECT content_hash h, content_shard n FROM messages WHERE content_hash IS NOT NULL')) assert.ok(s.content.get({ hash: r.h, shard: r.n }));
    s.close(); age(dir); s = new MailStore(dir, { shardLimit: 60_000 }); await s.tidy(); assert.equal(readable(s, ids), 58); s.close();
  }
});

test('removing an account while a rebuild puts its mail back doesn\'t stop the rebuild', async t => {
  const dir = temp(t); let s = new MailStore(dir); keep(s, 120, 2); const a = account(s, 'graph'); s.saveBodies(s.upsert(a.inbox, Array.from({ length: 120 }, (_, i) => mail(500 + i))).map((id, i) => ({ id, raw: raw(500 + i) }))); s.close(); loseIndex(dir);
  s = new MailStore(dir); const going = s.reconcile(summarize); await new Promise(r => setTimeout(r, 15)); await s.removeAccount(a.id); await going;
  assert.equal(s.vault.restored, false); assert.equal(count(s, `account_id='${s.localId()}'`), 120); assert.equal(count(s, `account_id='${a.id}'`), 0); s.close();
});

test('what is moved, deleted or removed during a repair stays that way after a rebuild', async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 40), taxes = s.createFolder(s.localId(), null, 'Taxes').id, hash = s.message(ids[4]!)!.content!.hash; s.close(); hurt(dir, hash);
  s = new MailStore(dir); s.raw(ids[4]!); s.remove([ids[1]!, ids[30]!], true); s.move([ids[2]!], taxes); await s.repairContent(1); s.close(); loseIndex(dir);
  s = new MailStore(dir); await s.reconcile(summarize); const at = (n: number) => s.db.get<{ f: string }>('SELECT f.name f FROM messages m JOIN folders f ON f.id=m.folder_id WHERE m.subject=?', `Subject ${n}`)?.f;
  assert.deepEqual([1, 30, 2, 3].map(at), [undefined, undefined, 'Taxes', 'Old job']); assert.equal(count(s), 37); s.close();
});

test('mail filed into a server\'s folder while offline is still uploaded after a rebuild', async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 3), a = account(s); s.setFolderState(a.inbox, { remoteId: 'INBOX' }); s.move([ids[0]!, ids[1]!], a.inbox);
  const up = s.db.get<{ id: number }>('SELECT id FROM messages WHERE folder_id=? AND subject=?', a.inbox, 'Subject 1')!.id; s.setRemoteId(up, imapKey(a.inbox, 7), 7); s.db.run('DELETE FROM ops WHERE message_id=?', up); s.close(); loseIndex(dir);
  s = new MailStore(dir); await s.reconcile(summarize); s.forgetRemoteIds(a.inbox); s.dropUnmatched(a.inbox);
  assert.deepEqual(s.db.all<{ s: string }>('SELECT subject s FROM messages WHERE folder_id=?', a.inbox).map(m => m.s), ['Subject 0'], 'the one that did reach the server comes from there');
  const op = s.nextOp(a.id)!; assert.equal(op.kind, 'append'); assert.equal(op.payload.look, true); s.close();
});

test('deleting a folder takes along what arrives in it meanwhile, and leaves alone what is taken out', async t => {
  const dir = temp(t), s = new MailStore(dir), { folder, ids } = keep(s, 700, 1), safe = s.createFolder(s.localId(), null, 'Keep').id, trash = s.role(s.localId(), 'trash').id;
  const deleting = s.deleteFolder(folder); await new Promise(r => setImmediate(r)); s.move([ids[699]!], safe); // still in the folder then
  const late = s.insert(s.localId(), folder, { ...mail(900), remoteId: null }), sub = s.createFolder(s.localId(), folder, 'Inside').id, inside = s.insert(s.localId(), sub, { ...mail(901), remoteId: null }); await deleting;
  assert.deepEqual([late, inside, ids[0]!, ids[699]!].map(id => s.message(id)?.folderId), [folder, sub, folder, safe]); assert.deepEqual([s.folder(folder).parentId, s.folder(sub).parentId], [trash, folder]); assert.equal(count(s), 702); s.close();
});
test('the same where Deleted Items can\'t hold folders, so that only the mail goes there', async t => {
  const dir = temp(t), s = new MailStore(dir), { folder, ids } = keep(s, 700, 1), safe = s.createFolder(s.localId(), null, 'Keep').id, trash = s.role(s.localId(), 'trash').id; s.setFlatTrash(s.localId(), true);
  const deleting = s.deleteFolder(folder); await new Promise(r => setImmediate(r)); s.move([ids[699]!], safe); // still in the folder then
  const late = s.insert(s.localId(), folder, { ...mail(900), remoteId: null }), sub = s.createFolder(s.localId(), folder, 'Inside').id, inside = s.insert(s.localId(), sub, { ...mail(901), remoteId: null }); await deleting;
  assert.deepEqual([late, inside, ids[0]!, ids[699]!].map(id => s.message(id)?.folderId), [trash, trash, trash, safe]); assert.throws(() => s.folder(folder)); assert.throws(() => s.folder(sub)); assert.equal(count(s), 702); s.close();
});

test('one mail file that can\'t be opened doesn\'t hold up the others in a rebuild', { skip: !canLock }, async t => {
  const dir = temp(t); let { s } = spread(dir, 60); s.close(); loseIndex(dir); const file = path.join(dir, 'content/0001.db'); chmodSync(file, 0);
  s = new MailStore(dir); await assert.rejects(s.reconcile(summarize)); const some = count(s); assert.ok(some > 20 && some < 60, `${some}`); assert.equal(s.vault.restored, true);
  chmodSync(file, 0o600); await s.reconcile(summarize); assert.equal(count(s, 'body_state=1'), 60); assert.equal(s.vault.restored, false); s.close();
});

test('after going back to a backup, a draft that was sent since is not in Drafts any more, and moved local mail stays moved', async t => {
  const dir = temp(t); let s = new MailStore(dir); const { ids } = keep(s, 3), a = account(s), taxes = s.createFolder(s.localId(), null, 'Taxes').id; s.setSettings({ undoSendSeconds: 0 });
  const c = new Composer(s), d = await c.create({ mode: 'new', accountId: a.id, to: [{ name: '', address: 'bob@example.com' }] }); c.save({ ...d, subject: 'Quote' }); assert.equal(await s.backup(verify), 'ok');
  await c.send(d.id); s.db.tx(() => { s.db.run('DELETE FROM outbox'); s.db.run('UPDATE messages SET folder_id=? WHERE id=?', a.sent, d.id); }); s.relabel([d.id]); s.move([ids[1]!], taxes); crash(s); wreckIndex(dir);
  s = new MailStore(dir); assert.match(s.vault.events[0]!.text, /back in Drafts, even if it has been sent since/); await s.reconcile(summarize);
  assert.deepEqual(s.db.all<{ f: number }>("SELECT folder_id f FROM messages WHERE subject='Quote'").map(m => m.f), [a.sent]); assert.equal(s.message(ids[1]!)!.folderId, taxes); s.close();
});

test('a message put back unread is completed once it can be read', async t => {
  const dir = temp(t); let s = new MailStore(dir); keep(s, 2); s.close(); loseIndex(dir);
  s = new MailStore(dir); await s.reconcile(async r => { if (/Subject 1/.test(String(r))) throw new Error('not now'); return summarize(r); }); assert.equal(count(s, "subject LIKE '(This message%'"), 1);
  await s.completeUnread(summarize); assert.deepEqual(s.db.all<{ s: string; f: string }>('SELECT subject s, from_addr f FROM messages ORDER BY subject').map(m => `${m.s} ${m.f}`), ['Subject 0 ann@example.com', 'Subject 1 ann@example.com']); s.close();
});

test('an index lost before there was any mail still brings back the accounts, rules and settings', async t => {
  const dir = temp(t); let s = new MailStore(dir); const a = account(s); s.setSettings({ undoSendSeconds: 20 }); s.close(); loseIndex(dir);
  s = new MailStore(dir); await s.reconcile(summarize); assert.deepEqual(s.accounts().filter(x => x.kind !== 'local').map(x => x.id), [a.id]); assert.equal(s.settings().undoSendSeconds, 20); assert.equal(s.vault.restored, false); s.close();
});

test('the calendar, contacts and tasks kept only here come back too, with everything gone but the mail files', async t => {
  const dir = temp(t); let s = new MailStore(dir); const a = account(s), local = s.localId(), server = account(s, 'graph'), start = new Date(2027, 2, 2, 9).getTime(), end = new Date(2027, 2, 30).getTime(); /* The clocks may go forward in between. */ let pim = new Pim(s); keep(s, 3);
  const event = (accountId: string, subject: string, more = {}) => pim.saveEvent({ accountId, subject, location: '', notes: 'Bring boots', start, end: start + 3_600_000, allDay: false, showAs: 'busy', category: '', reminderMinutes: 15, attendees: [], ...more });
  event(a.id, 'Dentist'); event(server.id, 'On the server'); event(local, 'Crew', { repeat: { every: 'week', interval: 1, days: [2], nth: null, date: 2, month: 3, until: null, count: null } });
  const dates = () => pim.events(start - 1, end).map(e => `${e.subject} ${new Date(e.start).toISOString()}`).sort(), third = pim.events(start - 1, end).filter(e => e.subject === 'Crew')[2]!; pim.saveEvent({ ...third, subject: 'Crew, later', start: third.start + 7_200_000, end: third.end + 7_200_000 });
  pim.saveContact({ accountId: local, name: 'Bea', company: '', title: '', emails: ['bea@example.com'], phones: [], address: '', notes: '' }); pim.saveTask({ accountId: local, subject: 'Order timber', notes: '', due: start, done: false, importance: 1 });
  const all = () => ({ dates: dates().filter(d => !d.startsWith('On the')), people: pim.contacts().map(c => c.name), tasks: pim.tasks().map(x => x.subject) }), before = all(); assert.equal(before.dates.length, 5); assert.equal(dates().length, 6); s.diary.save(); crash(s); loseIndex(dir);
  for (const _ of ['at once', 'and nothing twice when it happens again']) { s = new MailStore(dir); pim = new Pim(s); assert.deepEqual(all(), before); assert.equal(dates().length, 5, 'what a server has comes from there'); await s.reconcile(summarize); s.close(); loseIndex(dir); }
  s = new MailStore(dir); pim = new Pim(s); assert.equal(await s.backup(verify), 'ok'); pim.deleteTask(pim.tasks()[0]!.id); event(a.id, 'Since the backup'); s.diary.save(); crash(s); wreckIndex(dir);
  s = new MailStore(dir); pim = new Pim(s); assert.deepEqual(pim.tasks(), [], 'newer than the backup'); assert.ok(dates().some(d => d.startsWith('Since the backup'))); s.close(); loseIndex(dir); writeFileSync(path.join(dir, small('calendar')), '{"events": [');
  s = new MailStore(dir); assert.ok(s.vault.events.some(e => /calendar, contacts and tasks could not be read back/.test(e.text))); assert.ok(existsSync(path.join(dir, `${small('calendar')}.damaged`))); s.close();
});
