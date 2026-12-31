import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { summarize } from '../../src/engine/mime.ts';
import { Reminders } from '../../src/engine/reminders.ts';
import { imapKey, MailStore, type RemoteMessage } from '../../src/engine/store/mailstore.ts';
import type { MessageQuery } from '../../src/shared/types.ts';
import { INDEX, INDEXES, Look } from '../support/mailbox.ts';

const temp = (t: { after(fn: () => void): void }) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-store-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const verify = async (f: string) => { const d = new Look(f); try { return d.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check as string).filter(x => x !== 'ok'); } catch (e) { return [(e as Error).message]; } finally { d.close(); } };
const mail = (n: number, extra: Partial<RemoteMessage> = {}): RemoteMessage => ({ remoteId: `r${n}`, messageId: `<m${n}@example.com>`, subject: `Subject ${n}`, from: { name: `Sender ${n % 7}`, address: `s${n % 7}@example.com` }, to: [{ name: 'Me', address: 'me@example.com' }], received: Date.now() - n * 60_000, size: 1000, isRead: n % 3 !== 0, flag: 0, hasAttachments: n % 5 === 0, ...extra });
const raw = (n: number) => Buffer.from(`From: Sender ${n} <s${n}@example.com>\r\nTo: me@example.com\r\nSubject: Subject ${n}\r\nMessage-ID: <m${n}@example.com>\r\nDate: Tue, 22 Dec 2026 10:00:00 +1000\r\n\r\nBody number ${n} ${'text '.repeat(200)}`);
const q = (folder: number | 'inboxes', extra: Partial<MessageQuery> = {}): MessageQuery => ({ folder, filter: 'all', sort: 'date', desc: true, ...extra });
const scribble = (file: string, from = 0.1, to = 0.9) => { const size = statSync(file).size, fd = openSync(file, 'r+'); for (let at = Math.floor(size * from); at < size * to; at += 8192) writeSync(fd, Buffer.alloc(3000, 0xa5), 0, 3000, at); closeSync(fd); };
const graph = (s: MailStore) => { const id = s.addAccount({ kind: 'graph', email: 'me@example.com', name: 'Me', config: {} }); return { id, inbox: s.role(id, 'inbox').id, sent: s.role(id, 'sent').id, trash: s.role(id, 'trash').id }; };

test('counts always match the messages, through adds, moves, reads and deletes', t => {
  const s = new MailStore(temp(t)), a = graph(s);
  s.upsert(a.inbox, Array.from({ length: 300 }, (_, i) => mail(i)));
  s.upsert(a.inbox, Array.from({ length: 300 }, (_, i) => mail(i))); // the same again changes nothing
  const ids = s.ids(q(a.inbox), 0, 300);
  s.setRead(ids.slice(0, 50), true); s.setRead(ids.slice(100, 120), false); s.move(ids.slice(0, 30), a.trash); s.remove(ids.slice(30, 40)); s.remove(ids.slice(40, 45), true); s.undo(); s.undo();
  for (const f of s.folders()) {
    const real = s.db.get<{ n: number; u: number }>('SELECT COUNT(*) n, COALESCE(SUM(is_read=0),0) u FROM messages WHERE folder_id=?', f.id)!;
    assert.deepEqual([f.total, f.unread], [real.n, real.u], f.name);
  }
  s.close();
});

test('changes made here survive a sync that has not heard about them', t => {
  const s = new MailStore(temp(t)), a = graph(s);
  s.upsert(a.inbox, [mail(3), mail(4), mail(5)]);
  const [x, y, z] = s.ids(q(a.inbox), 0, 3) as [number, number, number];
  s.setRead([x], true); s.move([y], a.trash); s.remove([z], true);
  s.upsert(a.inbox, [mail(3), mail(4), mail(5)]);
  s.updateStates(a.id, [{ remoteId: 'r3', isRead: false }]);
  assert.equal(s.message(x)!.isRead, true);
  assert.equal(s.message(y)!.folderId, a.trash);
  assert.equal(s.message(z), null);
  assert.equal(s.folder(a.inbox).total, 1);
  assert.deepEqual([s.nextOp(a.id)!.kind, s.pendingOps(a.id)], ['read', 3]);
  s.close();
});

test('a message moved on another device keeps its downloaded content', t => {
  const s = new MailStore(temp(t)), a = graph(s);
  const [id] = s.upsert(a.inbox, [mail(1)]); s.saveBodies([{ id: id!, raw: raw(1) }]);
  s.removeRemote(a.inbox, ['r1']); const [again] = s.upsert(a.trash, [mail(1)]);
  assert.equal(s.raw(again!)!.toString(), raw(1).toString());
  s.close();
});

test('an IMAP folder renumbered by the server is matched up again without duplicates', t => {
  const s = new MailStore(temp(t)), a = graph(s), start = Date.now(), at = (n: number, uid: number) => mail(n, { uid, remoteId: imapKey(a.inbox, uid), received: start - n * 60_000 });
  s.upsert(a.inbox, [at(1, 10), at(2, 11), at(3, 12)]);
  const before = s.ids(q(a.inbox), 0, 9); s.saveBodies([{ id: before[0]!, raw: raw(1) }]);
  s.forgetRemoteIds(a.inbox); s.upsert(a.inbox, [at(1, 501), at(2, 502)]); s.dropUnmatched(a.inbox);
  assert.deepEqual(s.ids(q(a.inbox), 0, 9), before.slice(0, 2));
  assert.equal(s.message(before[0]!)!.uid, 501); assert.ok(s.raw(before[0]!));
  s.close();
});

test('a message that is being read stays where it was in a list of unread ones, whatever the order, and nothing around it moves', t => {
  const s = new MailStore(temp(t)), a = graph(s), b = graph(s), day = 86_400_000;
  for (const [i, box] of [a.inbox, b.inbox].entries()) s.upsert(box, Array.from({ length: 40 }, (_, n) => mail(n, { remoteId: `${i}-${n}`, messageId: `<${i}-${n}@example.com>`, subject: `${n % 3 ? 'RE: ' : ''}Topic ${n % 6}`, from: { name: n % 4 ? ['ann', 'Bob', 'Ann'][n % 3]! : '', address: `s${n % 5}@example.com` }, received: Date.now() - Math.floor(n / 3) * 2 * day, size: 100 * (n % 5), isRead: n % 4 === 1 })));
  for (const folder of [a.inbox, 'inboxes'] as const) for (const sort of ['date', 'from', 'subject', 'size'] as const) for (const desc of [true, false]) {
    const unread = q(folder, { filter: 'unread', sort, desc }), ids = s.ids(unread, 0, 1000); assert.equal(ids.length, folder === 'inboxes' ? 60 : 30);
    const look = (query: MessageQuery) => ({ layout: s.layout(query), rows: s.page(query, 0, 1000).map(({ isRead: _, ...r }) => r), ids: s.ids(query, 0, 1000), at: ids.map(i => s.locate(query, i)), parts: [0, 7, 28].map(o => [s.page(query, o, 4).map(r => r.id), s.ids(query, o, 4)]) }), was = look(unread);
    assert.deepEqual(was.at, ids.map((_, i) => i)); assert.deepEqual(was.rows.map(r => r.id), ids);
    for (const id of ids.filter((_, i) => i % 4 === 0 || i === ids.length - 1)) {
      s.setRead([id], true); assert.deepEqual(look({ ...unread, keep: id }), was, `${sort} ${desc}`); assert.equal(s.page({ ...unread, keep: id }, ids.indexOf(id), 1)[0]!.isRead, true); assert.equal(s.locate(unread, id), -1);
      s.setRead([id], false); assert.deepEqual(look({ ...unread, keep: id }), was, 'and it changes nothing for one that fits');
    }
  }
  // Gone to another folder it isn't in this list any more, read or not.
  const unread = q(a.inbox, { filter: 'unread' }), id = s.ids(unread, 5, 1)[0]!, n = s.layout(unread).total; s.setRead([id], true); s.move([id], a.trash); const now = { ...unread, keep: id };
  assert.deepEqual([s.layout(now).total, s.ids(now, 0, 100).length, s.locate(now, id)], [n - 1, n - 1, -1]); s.close();
});

test('search understands Outlook syntax and never fails on odd input', async t => {
  const s = new MailStore(temp(t)), a = graph(s);
  s.upsert(a.inbox, [mail(1, { subject: 'Quarterly budget' }), mail(2, { subject: 'Lunch', hasAttachments: true, isRead: false }), mail(5, { subject: 'Café bookings', isRead: true })]);
  s.search.add(s.messages(s.ids(q(a.inbox), 0, 9)).map(m => ({ id: m.id, subject: m.subject, sender: `${m.fromName} ${m.fromAddr}`, recipients: 'me@example.com', body: m.subject === 'Lunch' ? 'the budget is attached' : '', files: '' })));
  const find = (search: string) => s.page(q(a.inbox, { search }), 0, 9).map(m => m.subject);
  assert.deepEqual(find('budget'), ['Quarterly budget', 'Lunch']);
  assert.deepEqual(find('subject:budget'), ['Quarterly budget']);
  assert.deepEqual(find('hasattachment:yes is:unread'), ['Lunch']);
  assert.deepEqual(find('cafe'), ['Café bookings']);
  assert.deepEqual(find('budget -lunch'), ['Quarterly budget']);
  assert.deepEqual(find('lunch OR quarterly'), ['Quarterly budget', 'Lunch']);
  assert.deepEqual(find('from:"Sender 5"'), ['Café bookings']);
  assert.equal(find('received:today').length, 3);
  for (const odd of ['"', '(((', 'from:', 'AND OR NOT', '*', '\\', "'; DROP TABLE messages;--", 'a:b:c', '-', '日本語', '-"', 'OR', 'subject:(', 'x*y^2', 'NEAR(a b)', '{subject}:x']) assert.doesNotThrow(() => find(odd), odd);
  s.close();
});

test('search keeps up with messages that change, are deleted, or are replaced', async t => {
  const s = new MailStore(temp(t)), a = graph(s), doc = (id: number, body: string) => ({ id, subject: 'Report', sender: '', recipients: '', body, files: '' }), hits = (search: string) => s.ids(q(a.inbox, { search }), 0, 999).length;
  const ids = s.upsert(a.inbox, Array.from({ length: 300 }, (_, i) => mail(i)));
  s.search.add(ids.map(id => doc(id, 'apples'))); s.search.add(ids.map(id => doc(id, 'pears'))); assert.deepEqual([hits('apples'), hits('pears')], [0, 300]);
  s.remove(ids.slice(0, 100), true); while (s.search.sweep()); assert.equal(s.db.get<{ n: number }>('SELECT COUNT(*) n FROM search_gc')!.n, 0);
  assert.equal(s.db.get<{ n: number }>("SELECT COUNT(*) n FROM search.fts WHERE fts MATCH 'pears'")!.n, 200);
  await s.search.compact(new AbortController().signal); s.search.add([doc(ids[150]!, 'plums')]); assert.deepEqual([hits('pears'), hits('plums')], [199, 1]);
  s.close();
});

test('a damaged search file is thrown away and rebuilt, losing nothing', t => {
  const dir = temp(t); let s = new MailStore(dir); const a = graph(s);
  s.upsert(a.inbox, Array.from({ length: 200 }, (_, i) => mail(i)));
  s.search.add(s.messages(s.ids(q(a.inbox), 0, 200)).map(m => ({ id: m.id, subject: m.subject, sender: '', recipients: '', body: 'words '.repeat(50), files: '' })));
  s.close(); scribble(path.join(dir, 'search.db'), 0, 1);
  s = new MailStore(dir);
  assert.equal(s.folder(a.inbox).total, 200);
  assert.equal(s.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE index_state=0')!.n, 200);
  s.close();
});

test('a damaged index is replaced by the last good backup, then topped up from stored content', async t => {
  const dir = temp(t); let s = new MailStore(dir); const a = graph(s);
  const save = (from: number, to: number) => { for (let n = from; n < to; n++) { const [id] = s.upsert(a.inbox, [mail(n)]); s.saveBodies([{ id: id!, raw: raw(n) }]); } };
  save(0, 60); assert.equal(await s.backup(verify), 'ok');
  save(60, 100); // arrived after the backup
  s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); s.content.close(); s.db.close(); s.vault.release(); // no clean-shutdown mark, as after a crash
  scribble(path.join(dir, INDEX));
  s = new MailStore(dir);
  assert.equal(s.vault.restored, true);
  assert.equal(await s.reconcile(summarize), 40);
  assert.equal(s.folder(a.inbox).total, 100);
  for (const id of s.ids(q(a.inbox), 0, 100)) assert.ok(s.raw(id));
  assert.ok(readdirSync(path.join(dir, 'quarantine')).length, 'the damaged file is kept');
  s.close();
});

test('with the index and every backup gone, mail and accounts come back from the content files', async t => {
  const dir = temp(t); let s = new MailStore(dir); const a = graph(s), local = s.localId(), top = s.createFolder(local, null, 'old.pst'), folder = s.createFolder(local, top.id, 'Inbox');
  for (let n = 0; n < 40; n++) { const id = s.insert(local, folder.id, { ...mail(n), remoteId: null }); s.saveBodies([{ id, raw: raw(n) }]); }
  s.setSettings({ theme: 'clermont-digital' }); s.close();
  for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f)); rmSync(path.join(dir, 'backup'), { recursive: true });
  s = new MailStore(dir); await s.reconcile(summarize);
  assert.deepEqual(s.accounts().map(x => x.email).sort(), ['', 'me@example.com']);
  assert.equal(s.settings().theme, 'clermont-digital');
  const back = s.folders(local).find(f => f.name === 'Inbox' && f.parentId !== null)!;
  assert.equal(back.total, 40); assert.deepEqual(s.folderPath(back.id), ['old.pst', 'Inbox']); assert.ok(a);
  s.close();
});

test('damage to one content file loses only what was hit; the rest is recovered and the gaps are fetched again', async t => {
  const dir = temp(t), s = new MailStore(dir, { shardLimit: 200_000 }), a = graph(s);
  const big = (n: number) => Buffer.concat([raw(n), randomBytes(6000)]);
  for (let n = 0; n < 120; n++) { const [id] = s.upsert(a.inbox, [mail(n)]); s.saveBodies([{ id: id!, raw: big(n) }]); }
  const files = s.content.list(); assert.ok(files.length >= 3, `${files.length} files`);
  s.content.close(); scribble(path.join(dir, 'content', '0002.db'), 0.45, 0.5);
  assert.equal(await s.content.verify(2), false);
  await s.repairContent(2);
  const all = s.messages(s.ids(q(a.inbox), 0, 200)), whole = all.filter(m => m.bodyState === 1), again = s.wanted(a.id, 500);
  assert.equal(whole.length + again.length, 120);
  assert.ok(again.length > 0 && again.length < 30, `${again.length} to fetch again`);
  for (const m of whole) assert.ok(s.raw(m.id));
  s.close();
});

const day = (n: number) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime(); };
const follow = (s: MailStore, id: number) => { const m = s.message(id)!; return [m.flag, m.flagStart, m.flagDue, m.remindAt]; };

test('a follow-up keeps its days while the server only knows about the flag', t => {
  const s = new MailStore(temp(t)), id = s.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config: {} }), inbox = s.role(id, 'inbox').id, soon = Date.now() + 3_600_000;
  const at = (n: number, flag: 0 | 1 | 2) => mail(n, { uid: n, remoteId: imapKey(inbox, n), flag });
  const [a, b] = s.upsert(inbox, [at(1, 0), at(2, 0)]) as [number, number], sent = () => { const all = s.db.all<{ kind: string; payload: string }>('SELECT kind, payload FROM ops ORDER BY id'); s.db.run('DELETE FROM ops'); return all.map(o => [o.kind, JSON.parse(o.payload)]); };
  s.setFlag([a, b], 1, { flagStart: day(0), flagDue: day(2), remindAt: soon });
  assert.deepEqual(sent(), [['flag', { value: 1 }], ['flag', { value: 1 }]]);
  s.setFlag([a], 1, { flagDue: day(3) }); assert.deepEqual(sent(), [], 'another day is nothing to tell an IMAP server');
  assert.deepEqual(follow(s, a), [1, day(0), day(3), soon]);
  s.upsert(inbox, [at(1, 1)]); s.updateStates(id, [{ remoteId: imapKey(inbox, 2), flag: 1, isRead: true }]);
  assert.deepEqual([follow(s, a), follow(s, b)], [[1, day(0), day(3), soon], [1, day(0), day(2), soon]]);
  s.updateStates(id, [{ remoteId: imapKey(inbox, 1), flag: 2 }, { remoteId: imapKey(inbox, 2), flag: 0 }]);
  assert.deepEqual([follow(s, a), follow(s, b)], [[2, day(0), day(3), null], [0, null, null, null]], 'finished and cleared on another device');
  s.close();
});

test('flagged mail comes up when its reminder is due, and can be put off or let go', t => {
  const d = temp(t), now = Date.now(); let s = new MailStore(d); const a = graph(s), own = s.createFolder(a.id, null, 'Builders').id, r = () => new Reminders([s.reminders]), due = () => r().due(now).map(x => [x.key.split(':')[1], x.start, x.allDay]);
  const [x, y, z] = s.upsert(a.inbox, [mail(1), mail(2), mail(3)]) as [number, number, number], [w] = s.upsert(own, [mail(4)]) as [number];
  s.setFlag([x], 1, { flagStart: day(0), flagDue: day(1), remindAt: now - 5000 }); s.setFlag([y, w], 1, { remindAt: now - 9000 }); s.setFlag([z], 1, { flagDue: day(1), remindAt: now + 60_000 });
  assert.deepEqual(due(), [[`${y}`, now - 9000, false], [`${w}`, now - 9000, false], [`${x}`, day(1), true]]);
  s.move([w], a.trash); s.setFlag([y], 2); assert.deepEqual(due(), [[`${x}`, day(1), true]], 'what is done or thrown away is left in peace');
  const key = r().due(now)[0]!.key; r().set([key], now + 60_000); assert.deepEqual(due(), []); assert.deepEqual(follow(s, x), [1, day(0), day(1), now + 60_000]);
  s.close(); s = new MailStore(d); assert.deepEqual(due(), []); assert.equal(r().due(now + 60_000).length, 2);
  r().set([key], null); assert.equal(r().due(now + 60_000).length, 1); assert.deepEqual(follow(s, x), [1, day(0), day(1), null], 'the flag and its days stay');
  s.close();
});

test('undo gives every message the flag and days it had', t => {
  const s = new MailStore(temp(t)), a = graph(s), [x, y, z] = s.upsert(a.inbox, [mail(1), mail(2), mail(3)]) as [number, number, number];
  s.setFlag([x], 1, { flagStart: day(0), flagDue: day(0), remindAt: 5 }); s.setFlag([y], 2);
  const was = [x, y, z].map(i => follow(s, i));
  s.setFlag([x, y, z], 1, { flagStart: day(1), flagDue: day(1) }); assert.deepEqual([x, y, z].map(i => follow(s, i)[2]), [day(1), day(1), day(1)]);
  s.undo(); assert.deepEqual([x, y, z].map(i => follow(s, i)), was);
  s.setFlag([x], 0); assert.deepEqual(follow(s, x), [0, null, null, null]); s.undo(); assert.deepEqual(follow(s, x), was[0]);
  s.close();
});

test('the days of a follow-up come back with the mail when the index is lost, and after another program moved the message', async t => {
  const dir = temp(t); let s = new MailStore(dir); const id = s.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config: {}, secret: '{}' }), inbox = s.role(id, 'inbox').id, other = s.role(id, 'archive').id, local = s.createFolder(s.localId(), null, 'Kept');
  const at = (n: number, f = inbox, uid = n) => mail(n, { uid, remoteId: imapKey(f, uid), flag: 1 }), named = (n: number) => s.db.get<{ id: number }>('SELECT id FROM messages WHERE subject=?', `Subject ${n}`)!.id;
  const [a, b] = s.upsert(inbox, [at(1), at(2)]) as [number, number], c = s.insert(local.accountId, local.id, { ...mail(3), remoteId: null });
  s.saveBodies([a, b, c].map((id, i) => ({ id, raw: raw(i + 1) })));
  s.setFlag([a, b, c], 1, { flagStart: day(1), flagDue: day(4), remindAt: 99 }); s.setFlag([b], 1, { flagStart: null, flagDue: null, remindAt: null });
  s.db.run('DELETE FROM ops');
  // On another device: the first one goes to another folder, and turns up there with a flag and without content.
  s.removeRemote(inbox, [imapKey(inbox, 1)]); const [moved] = s.upsert(other, [at(1, other, 70)]); assert.equal(s.message(moved!)!.flagDue, null);
  s.saveBodies([{ id: moved!, raw: raw(1) }]); assert.deepEqual(follow(s, moved!), [1, day(1), day(4), 99]);
  s.close(); for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f)); rmSync(path.join(dir, 'backup'), { recursive: true, force: true });
  s = new MailStore(dir); await s.reconcile(summarize);
  assert.deepEqual([1, 2, 3].map(n => follow(s, named(n))), [[1, day(1), day(4), 99], [1, null, null, null], [1, day(1), day(4), 99]]);
  s.upsert(other, [at(1, other, 70)]); assert.deepEqual(follow(s, named(1)), [1, day(1), day(4), 99]);
  s.close();
});

test('a second copy of the app cannot open the same mailbox', t => {
  const dir = temp(t), s = new MailStore(dir);
  assert.throws(() => new MailStore(dir), /already using this mailbox/);
  assert.equal(existsSync(path.join(dir, 'quarantine')), false);
  s.close();
});

test('backups are pruned and each one opens on its own', async t => {
  const dir = temp(t), s = new MailStore(dir), a = graph(s); s.upsert(a.inbox, [mail(1)]);
  for (let i = 0; i < 5; i++) { assert.equal(await s.backup(verify), 'ok'); await new Promise(r => setTimeout(r, 5)); }
  const b = s.vault.backups(); assert.ok(b.length <= 3);
  const copy = path.join(dir, 'copy.db'); copyFileSync(b[0]!.file, copy); assert.deepEqual(await verify(copy), []);
  s.close();
});
