// The mail on the disk can only be read with its key, an existing mailbox gets there without losing anything on the way, and whatever happens to
// the key, the mail is never thrown away or taken for damaged.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCipheriv } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createEngine } from '../../src/engine/engine.ts';
import { summarize } from '../../src/engine/mime.ts';
import { ContentStore } from '../../src/engine/store/content.ts';
import { Db, isDamage, kindOf } from '../../src/engine/store/db.ts';
import { Cabinet, Key, KeyRing, Locked, type Safe } from '../../src/engine/store/keys.ts';
import { MailStore, type RemoteMessage } from '../../src/engine/store/mailstore.ts';
import { sealFile, unsealFile } from '../../src/engine/store/sealing.ts';
import { markedKey, markKey, notKey, openWithNote } from '../../src/main/safe.ts';
import { bytesOf, flip, hurt, Look, lockOf } from '../support/mailbox.ts';

type T = { after(fn: () => unknown): void };
const temp = (t: T) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-sealed-')); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
const key = new Key(Buffer.from('0123456789abcdefghij')), skip = !!process.env.OUTLOOKOUT_TEST_KEY;
const mail = (n: number): RemoteMessage => ({ remoteId: `r${n}`, messageId: `<m${n}@example.com>`, subject: `Zanzibar ${n}`, from: { name: 'Quentin', address: 'quentin@example.com' }, to: [{ name: 'Me', address: 'me@example.com' }], received: Date.now() - n * 60_000, size: 1000, isRead: false, flag: 0, hasAttachments: false, preview: 'Marmalade for everyone' });
const raw = (n: number, words = 60) => Buffer.from(`From: quentin@example.com\r\nTo: me@example.com\r\nSubject: Zanzibar ${n}\r\nMessage-ID: <m${n}@example.com>\r\n\r\nMarmalade ${n} ${Array.from({ length: words }, () => Math.random().toString(36)).join(' ')}`);
/** A mailbox with everything that is ever written to the disk. */
function fill(s: MailStore, count = 60) {
  const a = s.addAccount({ kind: 'graph', email: 'me@example.com', name: 'Me', config: {} }), ids: number[] = [];
  for (let i = 0; i < count; i += 10) { const some = Array.from({ length: 10 }, (_, k) => i + k), at = s.upsert(s.role(a, 'inbox').id, some.map(mail)); s.saveBodies(at.map((id, k) => ({ id, raw: raw(some[k]!) }))); ids.push(...at); }
  s.search.add(s.messages(ids).map(m => ({ id: m.id, subject: m.subject, sender: 'Quentin', recipients: 'me', body: 'Marmalade', files: '' }))); s.db.run('UPDATE messages SET index_state=1'); s.setSettings({ theme: 'clermont-digital' }); s.vault.note('ok', 'Marmalade was checked.'); return ids;
}
const verify = async (f: string, lock: ReturnType<typeof lockOf>) => { const d = new Db(f, { shared: true, lock }); try { return d.check('full'); } finally { d.close(); } };
const everything = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(f => path.join(dir, f)).filter(f => statSync(f).isFile());
/** The files in which anything about the mail can be read, as text or behind the compression that every item has. */
const legible = (dir: string) => everything(dir).filter(f => { const b = readFileSync(f); return /Zanzibar|Marmalade|quentin|example\.com|clermont-digital|CREATE (TABLE blobs|TABLE messages|INDEX)|\x1f\x8b\x08\0\0\0\0\0/i.test(b.toString('latin1')); }).map(f => path.relative(dir, f));
const crash = (s: MailStore) => { s.careful.close(); s.content.close(); s.db.close(); s.vault.release(); };
const readable = (s: MailStore) => s.db.all<{ id: number; subject: string }>('SELECT id, subject FROM messages ORDER BY id').map(m => { const text = s.raw(m.id)?.toString(); return text?.includes(`Subject: ${m.subject}\r`) ? m.subject : `${m.subject} is gone`; });
const all = (n: number) => Array.from({ length: n }, (_, i) => `Zanzibar ${i}`);
const go = async () => true;
const quiet = (t: T) => { const was = console.error; console.error = () => {}; t.after(() => { console.error = was; }); };
/** The computer's safe, as a test needs it. */
function safe(id = 'this computer', more: Partial<Safe> & { shut?: string } = {}): Safe & { shut?: string } {
  const s: Safe & { shut?: string } = { ...more, encrypt: async x => { if (s.shut) throw new Error(s.shut); return `${id}:${Buffer.from(x).toString('base64')}`; }, decrypt: async x => { if (s.shut) throw new Error(s.shut); if (!x.startsWith(`${id}:`)) throw new Error('Locked by another computer.'); return Buffer.from(x.slice(id.length + 1), 'base64').toString(); } }; return s;
}

test('a recovery key can be typed any way, and a typing mistake is noticed', () => {
  const text = key.toString(); assert.match(text, /^([0-9A-HJKMNP-TV-Z]{4}-){8}[0-9A-HJKMNP-TV-Z]{4}$/);
  for (const s of [text, text.toLowerCase(), text.replace(/-/g, ''), ` ${text.replace(/-/g, '  ')}\n`, text.replace(/0/g, 'O').replace(/1/g, 'l')]) assert.equal(Key.read(s).check, key.check);
  for (let i = 0; i < 200; i++) { const k = new Key(); assert.deepEqual(Key.read(k.toString()).secret, k.secret); }
  assert.throws(() => Key.read(text.slice(0, -1)), /36 letters and digits, and this has 35/); assert.throws(() => Key.read(''), /has 0/);
  let missed = 0; const plain = text.replace(/-/g, ''); for (let i = 0; i < 36; i++) for (const c of '0123456789ABCDEFGHJKMNPQRSTVWXYZU') if (c !== plain[i]) try { Key.read(plain.slice(0, i) + c + plain.slice(i + 1)); missed++; } catch (e) { assert.match((e as Error).message, /typing mistake/); }
  assert.equal(missed, 0); assert.throws(() => Key.read(plain.slice(2, 4) + plain.slice(0, 2) + plain.slice(4)), /typing mistake/);
});

test('a saved recovery key that this computer had to replace before any mail depended on it is said to have changed, until the new one is saved', { skip }, async t => {
  const dir = temp(t), safeOf = (id: string) => ({ encrypt: async (x: string) => `${id}:${Buffer.from(x).toString('base64')}`, decrypt: async (x: string) => { if (!x.startsWith(`${id}:`)) throw new Error('Locked by another computer.'); return Buffer.from(x.slice(id.length + 1), 'base64').toString(); } });
  let s = new MailStore(dir); s.upsert(s.role(s.localId(), 'inbox').id, [mail(1)]); s.close();
  let ring = new KeyRing(dir, safeOf('A')); await ring.open(true); const first = ring.key!.toString(); ring.wasKept(); assert.equal(ring.replaced, false);
  ring = new KeyRing(dir, safeOf('B')); await ring.open(true); assert.notEqual(ring.key!.toString(), first); assert.equal(ring.replaced, true);
  ring = new KeyRing(dir, safeOf('B')); await ring.open(true); assert.equal(ring.replaced, true); ring.wasKept(); assert.equal(ring.replaced, false);
  ring = new KeyRing(dir, safeOf('B')); await ring.open(true); assert.equal(ring.replaced, false);
});

test('every file has a key of its own, and a small file is only accepted whole and under its own name', () => {
  const locks = ['index', 'search', 'content/1', 'content/2'].map(f => key.lock(f)); assert.equal(new Set(locks.flatMap(l => [l.key, l.mark])).size, 8); assert.notEqual(new Key().lock('index').key, key.lock('index').key);
  const sealed = key.seal('profile', Buffer.from('Marmalade')); assert.equal(key.open('profile', sealed).toString(), 'Marmalade'); assert.ok(!sealed.includes('Marmalade'));
  assert.throws(() => key.open('calendar', sealed), /damaged/); assert.throws(() => new Key().open('profile', sealed), /damaged/);
  for (let i = 0; i < sealed.length; i++) { const b = Buffer.from(sealed); b[i]! ^= 1; assert.throws(() => key.open('profile', b), /damaged/); assert.throws(() => key.open('profile', sealed.subarray(0, i)), /damaged/); }
});

test('what is set aside can be sealed whatever it is, and comes back exactly', async t => {
  const dir = temp(t), from = path.join(dir, 'thing'), back = path.join(dir, 'back');
  for (const size of [0, 1, 2 ** 20 - 1, 2 ** 20, 2 ** 20 + 1, 3 * 2 ** 20]) {
    const was = Buffer.alloc(size, 'Marmalade '); writeFileSync(from, was); await sealFile(from, key, async () => {}); assert.equal(existsSync(from), false); assert.ok(!readFileSync(`${from}.sealed`).includes('Marmalade'));
    rmSync(back, { force: true }); unsealFile(`${from}.sealed`, back, key); assert.ok(readFileSync(back).equals(was), `${size}`);
  }
  // Cut off after its first piece, or with two pieces in each other's place, it is not what was sealed.
  const b = readFileSync(`${from}.sealed`), one = 2 ** 20 + 28, cut = path.join(dir, 'cut'); for (const x of [b.subarray(0, 13 + one), Buffer.concat([b.subarray(0, 13), b.subarray(13 + one, 13 + 2 * one), b.subarray(13, 13 + one), b.subarray(13 + 2 * one)])]) { writeFileSync(cut, x); rmSync(back, { force: true }); assert.throws(() => unsealFile(cut, back, key)); }
});

test('nothing in a new mailbox can be read without the key, while it is open and afterwards', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir, { key }); const ids = fill(s); assert.equal(await s.backup(verify), 'ok'); s.diary.save(); s.vault.checked(); assert.ok(s.vault.lastCheck);
  assert.deepEqual(legible(dir), []); assert.ok(everything(dir).some(f => f.endsWith('index.db-wal'))); s.close(); assert.deepEqual(legible(dir), []);
  assert.throws(() => { const d = new DatabaseSync(path.join(dir, 'index.db')); try { d.prepare('SELECT * FROM sqlite_schema').all(); } finally { d.close(); } }, /not a database/);
  assert.throws(() => new MailStore(dir, { key: new Key() }), Locked); assert.equal(existsSync(path.join(dir, 'quarantine')), false);
  s = new MailStore(dir, { key }); assert.deepEqual(readable(s).sort(), all(60).sort()); assert.equal(s.settings().theme, 'clermont-digital'); assert.ok(s.raw(ids[0]!)); assert.equal(s.vault.replaced, false); s.close();
});

test('a wrong key changes nothing at all', { skip }, async t => {
  quiet(t); const dir = temp(t); let s = new MailStore(dir, { key }); fill(s); await s.backup(verify); s.close();
  const ring = new KeyRing(dir, safe()); writeFileSync(path.join(dir, 'key.json'), JSON.stringify({ version: 1, made: '', locked: await safe().encrypt(new Key().toString()), check: 'x', proved: true }));
  const now = () => everything(dir).map(f => [f, readFileSync(f).toString('base64')]), was = now(); await assert.rejects(ring.open(true), Locked); assert.deepEqual(now(), was);
  s = new MailStore(dir, { key }); assert.equal(readable(s).length, 60); s.close();
});

test('an existing mailbox is encrypted with everything in it, and nothing readable stays', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir, { shardLimit: 30_000 }); const ids = fill(s, 120); s.setRead(ids.slice(0, 7), true); await s.backup(verify); s.diary.save(); const dump = (x: MailStore) => x.db.all('SELECT * FROM messages ORDER BY id'), was = dump(s), folders = s.folders(), files = s.content.list(); assert.ok(files.length > 2); s.close();
  assert.ok(legible(dir).length > 5);
  s = new MailStore(dir, { shardLimit: 30_000, key }); assert.equal(s.vault.converted, true); assert.deepEqual(dump(s), was); assert.deepEqual(s.folders(), folders); assert.equal(s.settings().theme, 'clermont-digital'); assert.equal(s.vault.events[0]!.text, 'Marmalade was checked.');
  assert.equal(s.db.get<{ n: number }>("SELECT COUNT(*) n FROM search.fts WHERE fts MATCH 'marmalade'")!.n, 120); assert.equal(s.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE index_state=0')!.n, 0, 'nothing has to be indexed again');
  assert.equal(readable(s).length, 120); assert.deepEqual(s.content.exposed(), files.toReversed());
  // New mail goes to an encrypted file from the first one on.
  const [id] = s.upsert(s.role(s.accounts().find(a => a.kind === 'graph')!.id, 'inbox').id, [mail(500)]); s.saveBodies([{ id: id!, raw: raw(500) }]); const { shard } = s.message(id!)!.content!; assert.ok(!files.includes(shard)); assert.equal(kindOf(path.join(dir, `content/${String(shard).padStart(4, '0')}.db`), key.lock(`content/${shard}`)), 'sealed');
  for (const n of s.content.exposed()) assert.equal(await s.content.seal(n, go), true); assert.deepEqual(s.content.exposed(), []); assert.equal(s.vault.exposed.length, 1); assert.equal(await s.backup(verify), 'ok'); assert.equal(s.vault.exposed.length, 0);
  assert.deepEqual(legible(dir), []); assert.equal(readable(s).filter(x => /gone/.test(x)).length, 0); s.close(); assert.deepEqual(legible(dir), []);
  s = new MailStore(dir, { key }); assert.equal(s.vault.converted, false); assert.equal(readable(s).filter(x => /gone/.test(x)).length, 0); for (const n of s.content.list()) assert.equal(await s.content.verify(n), true); s.close();
});

test('what happens to mail while its file is being encrypted is in the encrypted one', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir); const ids = fill(s, 200); s.close(); s = new MailStore(dir, { key }); const trash = s.role(s.accounts().find(a => a.kind === 'graph')!.id, 'trash').id; let steps = 0; const refs = ids.map(id => s.message(id)!.content!);
  assert.equal(await s.content.seal(1, async () => { if (!steps++) { s.content.remove([refs[3]!, refs[190]!]); s.content.label([5, 195].map(i => ({ ref: refs[i]!, origin: { isRead: true, folder: 'Elsewhere' } }))); } return true; }), true); assert.ok(steps > 1); assert.ok(trash);
  const there = new Map<string, string>(); for await (const rows of s.content.walk(1)) for (const r of rows) there.set(r.hash, r.origin.folder); assert.equal(there.size, 198); assert.deepEqual([3, 190].map(i => there.has(refs[i]!.hash)), [false, false]); assert.deepEqual([5, 195].map(i => there.get(refs[i]!.hash)), ['Elsewhere', 'Elsewhere']);
  assert.equal(await s.content.verify(1), true); s.close();
});

test('encrypting a mail file that turns out to be damaged leaves it to the repair, which saves the rest encrypted', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir); const ids = fill(s, 60), { hash } = s.message(ids[9]!)!.content!; s.close(); hurt(path.join(dir, 'content/0001.db'), hash);
  s = new MailStore(dir, { key }); assert.equal(await s.content.seal(1, go), false); assert.ok(existsSync(path.join(dir, 'content/0001.db'))); await s.repairContent(1); assert.equal(readable(s).filter(x => /gone/.test(x)).length, 1);
  assert.deepEqual(s.content.exposed(), []); assert.deepEqual(legible(dir).filter(f => f.startsWith('content')), []); s.close();
});

test('one wrong byte anywhere in an encrypted mail file costs at most the message it is in', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir, { key }); const hashes = fill(s, 60).map(id => s.message(id)!.content!.hash); s.close(); const file = path.join(dir, 'content/0001.db'), size = statSync(file).size, was = path.join(dir, 'was'); copyFileSync(file, was); let hit = 0;
  // In its first page, where the file says what it is, and in others: what is encrypted, and what proves that it wasn't changed.
  for (const at of [0, 3, 15, 16, 21, 24, 60, 100, 2000, 4063, 4064, 4076, 4079, 4080, 4095, 4096, 5000, 8191, Math.floor(size / 2), Math.floor(size / 2) + 4090, size - 2000, size - 1]) {
    for (const f of ['quarantine', 'content']) rmSync(path.join(dir, f), { recursive: true, force: true }); mkdirSync(path.join(dir, 'content')); copyFileSync(was, file); flip(file, at);
    const c = new ContentStore(path.join(dir, 'content'), path.join(dir, 'quarantine'), undefined, key); const sound = await c.verify(1); assert.equal(sound, at >= 4096 && at < 8192, `byte ${at}`);
    // The second page only says which page belongs to which, and is not looked at before something is deleted. Then the damage shows, and all of the mail is saved.
    const gone = sound ? hashes.slice(0, 20) : []; if (sound) { c.remove(gone.map(hash => ({ hash, shard: 1 }))); assert.equal(await c.verify(1), false, `byte ${at}, later`); }
    { hit++; const { saved, finish } = await c.repair(1); assert.ok(saved.size >= 59 - gone.length + Number(sound), `byte ${at}: ${saved.size} of 60`); assert.ok(!gone.some(h => saved.has(h))); for (const [h, n] of saved) assert.ok(c.get({ hash: h, shard: n })); finish(); } c.close();
  }
  assert.equal(hit, 22);
});

test('a change to the index that would mean something else is noticed, and the mail comes back', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir, { key }); fill(s, 60); assert.equal(await s.backup(verify), 'ok'); s.close(); const file = path.join(dir, 'index.db'), at = bytesOf(file, key).indexOf('Zanzibar 41'); assert.ok(at > 0);
  flip(file, at + 1, 1, 1); s = new MailStore(dir, { key }); assert.equal(await s.backup(verify), 'damaged'); s.vault.suspect(); crash(s); // without encryption nobody would ever have known
  s = new MailStore(dir, { key }); assert.equal(s.vault.replaced, true); await s.reconcile(summarize); assert.deepEqual(readable(s).sort(), all(60).sort()); s.close();
});

test('one page put in the place of another is noticed', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir, { key }); fill(s, 60); s.close(); const file = path.join(dir, 'content/0001.db'), b = readFileSync(file), other = Buffer.from(b); b.copy(other, 5 * 4096, 6 * 4096, 7 * 4096); writeFileSync(file, other);
  s = new MailStore(dir, { key }); assert.equal(await s.content.verify(1), false); s.close();
});

test('the version before this one leaves an encrypted mailbox alone', { skip }, t => {
  const dir = temp(t); const s = new MailStore(dir, { key }); fill(s, 20); s.close(); const stub = path.join(dir, 'mail.db'), was = readFileSync(stub), d = new DatabaseSync(stub, { readOnly: true });
  assert.equal(d.prepare('PRAGMA user_version').get()!.user_version, 1_000_000); assert.match(String(d.prepare('SELECT text FROM note').get()!.text), /0\.3\.0 or later/); d.close(); assert.ok(was.length < 20_000);
});

test('a second copy of the app can\'t open an encrypted mailbox either', { skip }, t => {
  const dir = temp(t), s = new MailStore(dir, { key }); fill(s, 10); assert.throws(() => new MailStore(dir, { key }), /already using this mailbox/); assert.throws(() => new MailStore(dir), /already using|newer/); assert.equal(readable(s).length, 10); s.close();
});

test('interrupted at any point while it is being encrypted, the mailbox is whole at the next start', { skip }, async t => {
  quiet(t); const base = temp(t); let s = new MailStore(base); fill(s, 60); await s.backup(verify); s.close(); let stops = 0;
  // Every change to the files goes through here, and the app is gone just before each of them in turn.
  for (let stop = 1; ; stop++) {
    const dir = path.join(temp(t), 'box'); cpSync(base, dir, { recursive: true });
    const { stdout: out } = spawnSync(process.execPath, ['--no-warnings', path.join(import.meta.dirname, '../support/stop-writer.ts'), dir, key.toString(), String(stop)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    s = new MailStore(dir, { key }); await s.reconcile(summarize); assert.deepEqual(readable(s).sort(), all(60).sort(), `stopped before change ${stop}`); assert.equal(s.vault.restored, false); assert.equal(s.settings().theme, 'clermont-digital');
    for (const n of s.content.exposed()) assert.equal(await s.content.seal(n, go), true); assert.equal(await s.backup(verify), 'ok'); s.close(); assert.deepEqual(legible(dir).filter(f => !/^quarantine/.test(f)), [], `stopped before change ${stop}`);
    rmSync(dir, { recursive: true, force: true }); if (/finished/.test(out)) break; stops++;
  }
  assert.ok(stops > 15, `stopped ${stops} times`);
});

test('a damaged index is put right first, and then encrypted', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir); fill(s, 60); await s.backup(verify); s.close(); const file = path.join(dir, 'mail.db'); for (let at = 4096; at < statSync(file).size; at += 8192) flip(file, at, 3000); rmSync(path.join(dir, 'closed-cleanly'));
  s = new MailStore(dir, { key }); assert.equal(s.vault.converted, true); assert.equal(s.vault.restored, true); await s.reconcile(summarize); assert.deepEqual(readable(s).sort(), all(60).sort()); s.close();
  // The same when it is so bad that nothing can be read, and there is only a backup from before.
  const other = temp(t); s = new MailStore(other); fill(s, 60); await s.backup(verify); s.close(); writeFileSync(path.join(other, 'mail.db'), Buffer.alloc(50_000, 'x'));
  s = new MailStore(other, { key }); await s.reconcile(summarize); assert.deepEqual(readable(s).sort(), all(60).sort()); s.close();
});

test('when an encrypted index is damaged, a backup from before the encryption still helps', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir); fill(s, 60); await s.backup(verify); s.close(); s = new MailStore(dir, { key }); crash(s); const file = path.join(dir, 'index.db'); for (let at = 4096; at < statSync(file).size; at += 8192) flip(file, at, 3000);
  s = new MailStore(dir, { key }); assert.equal(s.vault.replaced, true); await s.reconcile(summarize); assert.deepEqual(readable(s).sort(), all(60).sort()); assert.equal(kindOf(file, key.lock('index')), 'sealed'); s.close();
});

test('with no room to encrypt it the mailbox works as before, and it is done at the next start', { skip }, t => {
  quiet(t); const dir = temp(t); let s = new MailStore(dir); fill(s, 30); s.close(); mkdirSync(path.join(dir, 'index.db.new')); // stands in for a disk that can't take the copy
  s = new MailStore(dir, { key });
  assert.ok(s.vault.later); assert.equal(s.vault.key, null); assert.equal(readable(s).length, 30); s.close(); rmSync(path.join(dir, 'index.db.new'), { recursive: true });
  s = new MailStore(dir, { key }); assert.equal(s.vault.converted, true); assert.equal(readable(s).length, 30); s.close();
});

test('a backup that is made while mail arrives is whole', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir, { key }); const a = s.addAccount({ kind: 'graph', email: 'me@example.com', name: 'Me', config: {} }), inbox = s.role(a, 'inbox').id; for (let i = 0; i < 4000; i += 200) s.upsert(inbox, Array.from({ length: 200 }, (_, k) => mail(i + k)));
  let going = true, n = 10_000; const more = (async () => { while (going) { s.upsert(inbox, [mail(n++)]); await new Promise(r => setImmediate(r)); } })(); const how = await s.backup(verify).finally(() => { going = false; }); await more; assert.equal(how, 'ok'); assert.ok(n > 10_003, 'mail did arrive meanwhile');
  const [b] = s.vault.backups(), d = new Look(b!.file, key), { c } = d.prepare('SELECT COUNT(*) c FROM messages').get()!; d.close(); assert.ok(Number(c) >= 4000); assert.equal(s.db.get('PRAGMA wal_autocheckpoint')!.wal_autocheckpoint, 1000); s.close();
});

test('a mailbox that is there already is only encrypted once its key was opened by an app that started later', async t => {
  const dir = temp(t), box = safe(); writeFileSync(path.join(dir, 'mail.db'), ''); mkdirSync(path.join(dir, 'backup')); mkdirSync(path.join(dir, 'content'));
  let r = await new KeyRing(dir, box).open(true); assert.equal(r.use, false); const { check } = r.key!; assert.equal(existsSync(path.join(dir, 'content/key.json')), true);
  r = await new KeyRing(dir, box).open(false); assert.deepEqual([r.use, r.key!.check], [false, check], 'only the engine was started again'); r = await new KeyRing(dir, box).open(true); assert.deepEqual([r.use, r.key!.check], [true, check]); r = await new KeyRing(dir, box).open(false); assert.equal(r.use, true);
  assert.ok(!everything(dir).some(f => readFileSync(f).includes(r.key!.toString())));
  // While nothing depends on it, a key that can't be opened is replaced by another.
  const other = temp(t); writeFileSync(path.join(other, 'mail.db'), ''); await new KeyRing(other, box).open(true); r = await new KeyRing(other, safe('another')).open(true); assert.equal(r.use, false); assert.ok(r.key);
});

test('a new mailbox is encrypted at once, and one on a computer that can\'t keep a key not at all', async t => {
  const dir = temp(t); assert.equal((await new KeyRing(dir, safe()).open(true)).use, true);
  const other = temp(t), ring = new KeyRing(other, safe('x', { shut: 'This computer has no secure place to keep passwords.' })); ring; const s = safe(); s.shut = 'No safe here.'; const r = new KeyRing(other, s); assert.deepEqual(await r.open(true), { key: null, use: false }); assert.equal(r.why, 'No safe here.'); assert.deepEqual(everything(other), []);
});

test('without its key an encrypted mailbox stays untouched, and the recovery key opens it again', { skip }, async t => {
  const dir = temp(t); let ring = new KeyRing(dir, safe()); const { key } = await ring.open(true); let s = new MailStore(dir, { key }); fill(s, 30); await s.backup(verify); s.close(); ring.spread(); assert.equal(ring.kept, null); ring.wasKept(); assert.ok(ring.kept);
  const now = () => everything(dir).map(f => [f, readFileSync(f).toString('base64')]), was = now();
  ring = new KeyRing(dir, safe('another computer')); await assert.rejects(ring.open(true), e => e instanceof Locked && /another computer/.test(e.message)); assert.deepEqual(now(), was);
  await assert.rejects(ring.enter('nonsense'), /36 letters/); await assert.rejects(ring.enter(new Key().toString()), /not the one for this mail/); assert.deepEqual(now(), was);
  const back = await ring.enter(key!.toString().toLowerCase()); assert.equal(back.check, key!.check); s = new MailStore(dir, { key: back }); assert.equal(readable(s).length, 30); s.close();
  const again = await new KeyRing(dir, safe('another computer')).open(true); assert.deepEqual([again.use, again.key!.check], [true, key!.check], 'and from then on by itself');
  // Any of the three copies is enough, and with none of them the recovery key still is.
  for (const f of ['key.json', 'backup/key.json']) rmSync(path.join(dir, f)); assert.equal((await new KeyRing(dir, safe('another computer')).open(true)).key!.check, key!.check);
  for (const d of ['', 'backup', 'content']) rmSync(path.join(dir, d, 'key.json'), { force: true }); await assert.rejects(new KeyRing(dir, safe()).open(true), /key is gone/); assert.equal((await new KeyRing(dir, safe()).enter(key!.toString())).check, key!.check);
});

test('starting over keeps everything that was there, and it can be opened again later', { skip }, async t => {
  const dir = temp(t); let ring = new KeyRing(dir, safe()); const { key } = await ring.open(true); let s = new MailStore(dir, { key }); fill(s, 30); s.close(); ring.spread(); const was = everything(dir).map(f => path.relative(dir, f)).sort();
  ring = new KeyRing(dir, safe('another')); await assert.rejects(ring.open(true), Locked); const to = ring.leave(); assert.deepEqual(everything(to).map(f => path.relative(to, f)).sort(), was); assert.deepEqual(readdirSync(dir), [path.basename(to)]);
  const fresh = await ring.open(false); assert.equal(fresh.use, true); assert.notEqual(fresh.key!.check, key!.check); s = new MailStore(dir, { key: fresh.key }); assert.equal(readable(s).length, 0); s.close();
  s = new MailStore(to, { key: await new KeyRing(to, safe('another')).enter(key!.toString()) }); assert.equal(readable(s).length, 30); s.close();
});

test('on Windows a lost note of the safe is made up for, and a computer that can\'t read back a key is not trusted with one', async t => {
  const dir = temp(t); let noted = ''; const box = safe('windows', { spare: async () => noted || null }); const { key } = await new KeyRing(dir, box).open(true); writeFileSync(path.join(dir, 'index.db'), ''); noted = 'how to open it'; await new KeyRing(dir, box).open(true); // the app writes it down only after the key was made
  const lost: Safe = { ...safe('after a reset'), decryptWith: async (x, spare) => { assert.equal(spare, 'how to open it'); return Buffer.from(x.slice(8), 'base64').toString(); } }; assert.equal((await new KeyRing(dir, lost).open(true)).key!.check, key!.check);
  const other = temp(t), liar = safe(); liar.decrypt = async () => new Key().toString(); const r = new KeyRing(other, liar); assert.equal((await r.open(true)).key, null); assert.match(r.why!, /read back|damaged/);
});

test('small files from before are sealed while a mailbox is encrypted, and never read afterwards', t => {
  const dir = temp(t), at = (f: string) => path.join(dir, f), c = new Cabinet(dir, key); writeFileSync(at('profile.json'), 'Marmalade'); writeFileSync(at('key.json'), 'stays'); assert.equal(c.read('profile'), null); c.adopt(); assert.equal(c.read('profile'), 'Marmalade'); assert.ok(existsSync(at('profile.json')));
  writeFileSync(at('calendar.json'), 'planted'); writeFileSync(at('profile.json.4242.tmp'), 'half'); c.close(); assert.deepEqual(readdirSync(dir).sort(), ['calendar.json.damaged', 'key.json', 'profile.sealed']); assert.equal(c.read('calendar'), null); assert.equal(c.has('calendar'), false); assert.equal(c.read('nothing'), null);
  flip(at('profile.sealed'), 40); assert.throws(() => c.read('profile'), /damaged/); c.setAside('profile'); assert.equal(c.has('profile'), false); assert.ok(existsSync(at('profile.sealed.damaged')));
});

test('a file that anyone can read, put into an encrypted mailbox, is neither used nor written to', { skip }, async t => {
  quiet(t); const old = temp(t); let s = new MailStore(old); s.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Planted', config: {}, secret: 'x' }); s.close(); const planted = readFileSync(path.join(old, 'mail.db')), profile = readFileSync(path.join(old, 'profile.json'));
  const base = temp(t); s = new MailStore(base, { key }); fill(s, 60); assert.equal(await s.backup(verify), 'ok'); s.close();
  const attempts: [string, (dir: string) => void][] = [
    ['an index', d => writeFileSync(path.join(d, 'index.db'), planted)],
    ['an index from before', d => { rmSync(path.join(d, 'index.db')); writeFileSync(path.join(d, 'mail.db'), planted); }],
    ['an index from before, and no backup', d => { rmSync(path.join(d, 'index.db')); rmSync(path.join(d, 'backup'), { recursive: true }); writeFileSync(path.join(d, 'mail.db'), planted); }],
    ['a newer backup', d => { rmSync(path.join(d, 'index.db')); writeFileSync(path.join(d, 'backup', `mail-${Date.now() + 1000}.db`), planted); }],
    ['only a backup', d => { rmSync(path.join(d, 'index.db')); rmSync(path.join(d, 'backup'), { recursive: true }); mkdirSync(path.join(d, 'backup')); writeFileSync(path.join(d, 'backup', `mail-${Date.now()}.db`), planted); }],
    ['a list of accounts', d => { for (const f of ['index.db', 'profile.sealed']) rmSync(path.join(d, f)); rmSync(path.join(d, 'backup'), { recursive: true }); writeFileSync(path.join(d, 'profile.json'), profile); }],
    ['a search file', d => { const f = path.join(d, 'search.db'); rmSync(f); const x = new DatabaseSync(f); x.exec('CREATE TABLE t(x)'); x.close(); }]];
  for (const [what, plant] of attempts) {
    const dir = path.join(temp(t), 'box'); cpSync(base, dir, { recursive: true }); plant(dir);
    s = new MailStore(dir, { key }); await s.reconcile(summarize); assert.ok(!s.accounts().some(a => a.name === 'Planted'), what); assert.deepEqual(readable(s).sort(), all(60).sort(), what); assert.equal(kindOf(path.join(dir, 'index.db'), key.lock('index')), 'sealed', what);
    s.search.add([{ id: 1, subject: 'Zanzibar', sender: 'Quentin', recipients: '', body: '', files: '' }]); assert.equal(await s.backup(verify), 'ok', what); for (const f of s.vault.leftOpen()) await sealFile(f, key, async () => {}); s.close(); assert.deepEqual(legible(dir), [], what);
  }
});

test('what an older version left half finished goes too', { skip }, async t => {
  const dir = temp(t); let s = new MailStore(dir); fill(s, 60); await s.backup(verify); s.close(); for (const f of ['profile.json.4242.tmp', 'mail.db.new']) copyFileSync(path.join(dir, 'mail.db'), path.join(dir, f));
  s = new MailStore(dir, { key }); for (const n of s.content.exposed()) await s.content.seal(n, go); assert.equal(await s.backup(verify), 'ok'); assert.equal(s.vault.exposed.length, 0); assert.equal(s.vault.cabinet.has('before'), false); s.close(); assert.deepEqual(legible(dir), []);
});

test('waiting for a second start is only for mail from before', async t => {
  const used = async (make: (dir: string) => void) => { const dir = temp(t); make(dir); return (await new KeyRing(dir, safe()).open(true)).use; }, put = (f: string) => (d: string) => { mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); writeFileSync(path.join(d, f), ''); };
  for (const f of ['mail.db', 'profile.json', 'content/0001.db', 'backup/mail-1.db']) assert.equal(await used(put(f)), false, f);
  for (const f of ['profile.sealed', 'content/nothing', 'closed-cleanly']) assert.equal(await used(put(f)), true, f);
  if (!skip) assert.equal(await used(d => { new MailStore(d, { key }).close(); for (const f of ['index.db', 'profile.sealed', 'calendar.sealed', 'content', 'backup']) rmSync(path.join(d, f), { recursive: true, force: true }); }), true, 'only what keeps older versions out is left');
});

test('what the safe holds says what it is, and one that is locked for the whole computer is refused', async () => {
  assert.equal(markedKey(markKey('K')), 'K'); assert.throws(() => markedKey('{"password":"x"}')); assert.throws(() => notKey(markKey('K'))); assert.equal(notKey('{}'), '{}');
  const os = Buffer.from('0123456789abcdef0123456789abcdef'), c = createCipheriv('aes-256-gcm', os, Buffer.alloc(12, 1)), locked = Buffer.concat([Buffer.from('v10'), Buffer.alloc(12, 1), c.update('the key'), c.final(), c.getAuthTag()]).toString('base64');
  const note = (flags: number) => { const b = Buffer.alloc(120); b.writeUInt32LE(flags, 40); return Buffer.concat([Buffer.from('DPAPI'), b]).toString('base64'); };
  assert.equal(await openWithNote(locked, note(0), async () => os), 'the key'); await assert.rejects(openWithNote(locked, note(4), async () => os), /one person/); await assert.rejects(openWithNote(locked, 'x', async () => os));
});

test('whoever is going through a mail file while it is replaced by an encrypted one misses nothing', { skip }, async t => {
  const dir = temp(t), text = (n: number) => Buffer.from(`Subject: ${n}\r\n\r\n${n}`), label = { account: 'a', folder: 'Inbox', role: null, remoteId: null, received: 0, isRead: true, flag: 0 };
  // The numbers have gaps, because some were deleted over the years.
  let c = new ContentStore(path.join(dir, 'content'), path.join(dir, 'quarantine')); const refs = c.put(Array.from({ length: 2000 }, (_, i) => ({ raw: text(i), origin: label }))); c.remove(refs.filter((_, i) => i < 700)); c.close();
  c = new ContentStore(path.join(dir, 'content'), path.join(dir, 'quarantine'), undefined, key); const pages = c.walk(1), seen = new Set<string>(), add = (p: { hash: string }[]) => { for (const x of p) seen.add(x.hash); };
  add((await pages.next()).value as { hash: string }[]); assert.equal(seen.size, 500); c.remove([refs[1999]!]); assert.equal(await c.seal(1, go), true); for await (const p of pages) add(p); assert.equal(seen.size, 1299); assert.equal((await c.holds(1, refs.map(r => r.hash))).size, 1299); c.close();
});

/** A mailbox from before there was a key, with something in it that is nowhere else. */
async function earlier(t: T, limit?: number) {
  const dir = temp(t); await new KeyRing(dir, safe()).open(true); const s = new MailStore(dir, { shardLimit: limit }); fill(s, 60); s.db.run("INSERT INTO tasks(account_id, subject) VALUES(?, 'Water the plants')", s.localId()); assert.equal(await s.backup(verify), 'ok'); s.diary.save(); s.close(); return dir;
}
const whole = (s: MailStore, what: string) => {
  assert.deepEqual(readable(s).sort(), all(60).sort(), what); assert.deepEqual([s.accounts().map(a => a.name).sort(), s.settings().theme, s.db.get('SELECT COUNT(*) n FROM tasks')!.n], [['Me', 'On this computer'], 'clermont-digital', 1], what);
};

test('a mailbox from before keeps everything when its index is gone, empty or destroyed at the moment it is to be encrypted', { skip }, async t => {
  quiet(t); const base = await earlier(t);
  for (const [what, harm] of [['gone', f => rmSync(f)], ['empty', f => writeFileSync(f, '')], ['only zeros', f => writeFileSync(f, Buffer.alloc(statSync(f).size))], ['cut off', f => writeFileSync(f, readFileSync(f).subarray(0, 9000))]] as [string, (f: string) => void][]) {
    const dir = path.join(temp(t), 'box'); cpSync(base, dir, { recursive: true }); harm(path.join(dir, 'mail.db')); const r = await new KeyRing(dir, safe()).open(true); assert.equal(r.use, true, what);
    let s = new MailStore(dir, { key: r.key }); await s.reconcile(summarize); whole(s, what); for (const n of s.content.exposed()) await s.content.seal(n, go); assert.equal(await s.backup(verify), 'ok', what); await s.tidy(); s.close();
    s = new MailStore(dir, { key: r.key }); whole(s, `${what}, one start later`); assert.equal(kindOf(path.join(dir, 'index.db'), r.key!.lock('index')), 'sealed'); s.close();
  }
});

test('damage at the beginning of files never looks like a missing key', { skip }, async t => {
  quiet(t); const base = await earlier(t, 30_000), files = (dir: string) => readdirSync(path.join(dir, 'content')).filter(f => /^\d+\.db$/.test(f)).map(f => path.join(dir, 'content', f)), start = (f: string) => { const b = readFileSync(f); b.fill(0, 0, 512); writeFileSync(f, b); };
  assert.ok(files(base).length > 2);
  for (const [what, harm] of [['one mail file', d => start(files(d)[0]!)], ['every mail file', d => files(d).forEach(start)], ['a backup', d => start(path.join(d, 'backup', readdirSync(path.join(d, 'backup')).find(f => /^mail-/.test(f))!))], ['two that are nothing but zeros', d => files(d).slice(0, 2).forEach(f => writeFileSync(f, Buffer.alloc(statSync(f).size)))]] as [string, (d: string) => void][]) for (const known of [true, false]) {
    const dir = path.join(temp(t), 'box'); cpSync(base, dir, { recursive: true }); if (!known) for (const f of ['key.json', 'content/key.json', 'backup/key.json']) rmSync(path.join(dir, f), { force: true }); harm(dir);
    const r = await new KeyRing(dir, safe()).open(true); assert.equal(r.use, known, what); const s = new MailStore(dir, { key: r.use ? r.key : null }); assert.equal(s.db.get('SELECT COUNT(*) n FROM messages')!.n, 60, what); s.close();
  }
  // The same once it is encrypted: the right key opens it, whichever files have lost their beginning, and another one doesn't.
  const dir = temp(t), { key: right } = await new KeyRing(dir, safe()).open(true); let s = new MailStore(dir, { key: right }); fill(s, 60); s.close(); start(path.join(dir, 'index.db')); start(path.join(dir, 'content/0001.db'));
  await assert.rejects(new KeyRing(dir, safe('another')).open(true), Locked); await assert.rejects(new KeyRing(dir, safe('another')).enter(new Key().toString()), /not the one for this mail/); assert.throws(() => new MailStore(dir, { key: new Key() }), Locked);
  s = new MailStore(dir, { key: await new KeyRing(dir, safe('another')).enter(right!.toString()) }); await s.reconcile(summarize); assert.deepEqual(readable(s).sort(), all(60).sort()); s.close(); assert.equal((await new KeyRing(dir, safe('another')).open(true)).use, true);
});

test('an old mailbox that is copied over a new one is gone on with, or its mail is added, and none of it is deleted', { skip }, async t => {
  quiet(t); const old = temp(t); let s = new MailStore(old); fill(s, 60); s.db.run("INSERT INTO tasks(account_id, subject) VALUES(?, 'Water the plants')", s.localId()); await s.backup(verify); s.diary.save(); s.close(); const d = new DatabaseSync(path.join(old, 'content/0001.db')); d.exec('UPDATE blobs SET stored=stored-86400000*30'); d.close();
  for (const used of [false, true]) {
    const dir = temp(t), { key: k } = await new KeyRing(dir, safe()).open(true); s = new MailStore(dir, { key: k }); if (used) { s.addAccount({ kind: 'graph', email: 'new@example.com', name: 'New', config: {} }); s.setSettings({ theme: 'solar-juice' }); } await s.backup(verify); s.close();
    cpSync(old, dir, { recursive: true, force: true }); const r = await new KeyRing(dir, safe()).open(true); assert.equal(r.use, true); s = new MailStore(dir, { key: r.key });
    if (used) { assert.deepEqual(s.strangers(), [1]); assert.match(s.vault.events.map(e => e.text).join(), /copied over this one/); } await s.reconcile(summarize);
    for (const n of s.content.exposed()) await s.content.seal(n, go); assert.equal(await s.backup(verify), 'ok'); await s.tidy(); for (const f of s.vault.leftOpen()) await sealFile(f, r.key!, async () => {});
    if (used) { assert.deepEqual(readable(s).sort(), all(60).sort()); assert.deepEqual(s.accounts().map(a => a.name).sort(), ['New', 'On this computer']); assert.equal(s.settings().theme, 'solar-juice'); assert.ok(readdirSync(path.join(dir, 'quarantine')).some(f => /^copied-\d+\.db\.sealed$/.test(f))); } else whole(s, 'copied over an empty one');
    s.close(); assert.deepEqual(legible(dir), []); s = new MailStore(dir, { key: r.key }); assert.equal(readable(s).length, 60); assert.deepEqual(s.strangers(), []); s.close();
  }
});

test('when encrypting ends the app twice, the mail stays as it was and can be used, and a day later it is tried again', { skip }, async t => {
  quiet(t); const dir = await earlier(t), mark = path.join(dir, 'encrypting'), run = () => spawnSync(process.execPath, ['--no-warnings', path.join(import.meta.dirname, '../support/stop-writer.ts'), dir, key.toString(), '6'], { stdio: 'ignore' });
  for (const n of [1, 2]) { run(); assert.equal((JSON.parse(readFileSync(mark, 'utf8')) as number[])[0], n); assert.equal(existsSync(path.join(dir, 'index.db')), false); }
  let s = new MailStore(dir, { key }); whole(s, 'left as it was'); assert.equal(s.vault.key, null); assert.match(s.vault.later!, /interrupted twice/); s.close();
  writeFileSync(mark, JSON.stringify([2, Date.now() - 86_500_000])); s = new MailStore(dir, { key }); whole(s, 'a day later'); assert.equal(s.vault.converted, true); s.close(); assert.equal(existsSync(mark), false);
});

test('one thing that can\'t be encrypted now doesn\'t keep the others from it, and nothing half done is left', { skip }, async t => {
  quiet(t); const dir = await earlier(t, 30_000), file = path.join(dir, 'quarantine', 'content-9-1.db'); mkdirSync(path.dirname(file)); writeFileSync(file, 'Marmalade'); await assert.rejects(sealFile(file, key, async () => { throw new Error('no'); }), /no/); assert.deepEqual(readdirSync(path.dirname(file)), ['content-9-1.db']);
  for (const f of ['content/0001.db.new', 'content/0001.db.sample', 'index.db.new', 'quarantine/content-9-1.db.sealed.new']) writeFileSync(path.join(dir, f), 'left by a crash');
  const e = createEngine({ dataDir: dir, key, emit: () => {}, encrypt: async x => x, decrypt: async x => x, openUrl: async () => {}, onFatal: x => { throw x; } }), s = e.store, seal = s.content.seal.bind(s.content); let ended = false; t.after(() => ended ? undefined : e.stop()); assert.ok(s.content.exposed().length > 2);
  s.vault.backup = async () => { throw Object.assign(new Error('held'), { code: 'EBUSY' }); }; s.content.seal = async (n, rest) => { if (n === 2) throw Object.assign(new Error('held'), { code: 'EBUSY' }); return seal(n, rest); }; assert.deepEqual(everything(dir).filter(f => /\.(new|sample)$/.test(f)), []);
  await e.start(); for (const at = Date.now(); s.vault.leftOpen().length; await new Promise(r => setTimeout(r, 100))) assert.ok(Date.now() - at < 40_000, 'it takes too long'); await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(s.content.exposed(), [2]); assert.match(s.vault.events.map(x => x.text).join('\n'), /could not be encrypted yet.*Another program/); ended = true; await e.stop();
});

test('a key that can\'t be opened is never replaced while something may still need it', { skip }, async t => {
  quiet(t); const old = temp(t); let s = new MailStore(old); s.close(); const other = safe('another'), notes = (dir: string) => readdirSync(dir).filter(f => /^key.*\.json$/.test(f)).map(f => (JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as { check: string }).check);
  // Everything is encrypted, the index is gone, and an old one that anyone can read is in the place of the file that says so.
  const full = temp(t), first = await new KeyRing(full, safe()).open(true); s = new MailStore(full, { key: first.key }); fill(s, 60); assert.equal(await s.backup(verify), 'ok'); s.close(); await new KeyRing(full, safe()).open(true);
  // Only the index has been encrypted so far, and is gone. The accounts are in a small file.
  const early = await earlier(t), second = await new KeyRing(early, safe()).open(true); new MailStore(early, { key: second.key }).close();
  // The same as the first, on the first day: nobody has opened that key again yet.
  const young = temp(t), third = await new KeyRing(young, safe()).open(true); s = new MailStore(young, { key: third.key }); fill(s, 60); assert.equal(await s.backup(verify), 'ok'); s.close();
  for (const [dir, k, put] of [[full, first.key!, true], [young, third.key!, true], [early, second.key!, false]] as const) {
    rmSync(path.join(dir, 'index.db')); if (put) copyFileSync(path.join(old, 'mail.db'), path.join(dir, 'mail.db'));
    await assert.rejects(new KeyRing(dir, other).open(true), Locked); assert.deepEqual(new Set(notes(dir)), new Set([k.check])); await assert.rejects(new KeyRing(dir, other).enter(new Key().toString()), /not the one for this mail/);
    for (const d of ['', 'backup', 'content']) rmSync(path.join(dir, d, 'key.json'), { force: true }); // the recovery key alone is enough
    s = new MailStore(dir, { key: await new KeyRing(dir, other).enter(k.toString()) }); await s.reconcile(summarize); assert.deepEqual(readable(s).sort(), all(60).sort()); assert.deepEqual(s.accounts().map(a => a.name).sort(), ['Me', 'On this computer']); s.close();
  }
  // With nothing left that needs it a new one is made, and the old one is put away.
  const empty = temp(t), { key: k } = await new KeyRing(empty, safe()).open(true); await new KeyRing(empty, safe()).open(true); const r = await new KeyRing(empty, other).open(true); assert.equal(r.use, true); assert.deepEqual(new Set(notes(empty)), new Set([r.key!.check, k!.check]));
});
