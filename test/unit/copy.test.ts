// Copying mail to a folder: two messages that share one stored item, on this computer and for a server.
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { INDEX, INDEXES, Look } from '../support/mailbox.ts';
import { test } from 'node:test';
import { summarize } from '../../src/engine/mime.ts';
import { MailStore, type RemoteMessage } from '../../src/engine/store/mailstore.ts';

type T = { after(fn: () => void): void };
const temp = (t: T) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-copy-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const mail = (n: number, extra: Partial<RemoteMessage> = {}): RemoteMessage => ({ remoteId: `r${n}`, messageId: `<m${n}@example.com>`, subject: `Subject ${n}`, from: { name: 'Ann', address: 'ann@example.com' }, to: [], received: Date.now() - n * 60_000, size: 1000, isRead: true, flag: 0, hasAttachments: false, ...extra });
const raw = (n: number) => Buffer.from(`From: ann@example.com\r\nSubject: Subject ${n}\r\nMessage-ID: <m${n}@example.com>\r\n\r\nBody ${n}`);
/** Three messages in One, and an empty Two and Three beside it, all on this computer. */
function start(t: T, dir = temp(t)) {
  const s = new MailStore(dir), id = s.localId(), [one, two, three] = ['One', 'Two', 'Three'].map(n => s.createFolder(id, null, n).id) as [number, number, number];
  const ids = [1, 2, 3].map(n => s.insert(id, one, { ...mail(n), remoteId: null })) as [number, number, number]; s.saveBodies(ids.map((id, i) => ({ id, raw: raw(i + 1) })));
  return { s, dir, one, two, three, ids };
}
const places = (s: MailStore) => s.db.all<{ s: string; f: string }>('SELECT m.subject s, f.name f FROM messages m JOIN folders f ON f.id=m.folder_id ORDER BY 1, 2').map(r => `${r.s} in ${r.f}`);
const inside = (s: MailStore, f: number) => s.db.all<{ id: number }>('SELECT id FROM messages WHERE folder_id=? ORDER BY id', f).map(m => m.id);

test('a copy goes into the folder, the original stays, and Undo takes out only the copy', t => {
  const { s, one, two, ids } = start(t); s.setRead([ids[0]], false); s.setCategoriesOf([ids[0]], ['Red']);
  s.copy(ids, two); assert.deepEqual([s.folder(one).total, s.folder(two).total, s.folder(two).unread], [3, 3, 1]);
  const [c] = inside(s, two) as [number]; assert.deepEqual(s.message(c)!.categories, ['Red']); assert.equal(s.raw(c)!.toString(), raw(1).toString());
  // From here on they are two messages.
  s.setRead([c], true); assert.equal(s.message(ids[0])!.isRead, false); s.undo();
  assert.equal(s.undo()?.label, 'Copy 3 messages'); assert.deepEqual([s.folder(one).total, s.folder(two).total], [3, 0]); for (const [i, id] of ids.entries()) assert.equal(s.raw(id)!.toString(), raw(i + 1).toString());
  assert.throws(() => s.copy([ids[0]], one), /in this folder already/); assert.equal(s.folder(one).total, 3); s.close();
});

test('whichever of the two is deleted for good, the other keeps its text, until the last one goes', t => {
  const { s, two, ids } = start(t); s.copy([ids[0], ids[1]], two); const [a, b] = inside(s, two) as [number, number];
  s.remove([ids[0]], true); s.remove([b], true); assert.equal(s.raw(a)!.toString(), raw(1).toString()); assert.equal(s.raw(ids[1])!.toString(), raw(2).toString());
  const kept = s.message(a)!.content!; s.remove([a], true); assert.throws(() => s.content.get(kept), /is not in mail file/); s.close();
});

test('with index and backups gone, a message and its copies are all back, each where it was', async t => {
  const { s, dir, two, three, ids } = start(t); s.copy(ids, two); s.copy([ids[0]], three);
  const [a, b] = inside(s, two) as [number, number]; s.setRead([a], false); s.move([b], three); s.remove([ids[2]], true); const was = places(s); s.close();
  for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f), { force: true });
  const back = new MailStore(dir); await back.reconcile(summarize); assert.deepEqual(places(back), was); assert.equal(was.length, 6);
  for (const m of back.messages(back.db.all<{ id: number }>('SELECT id FROM messages').map(m => m.id))) assert.equal(back.raw(m.id)!.toString(), raw(Number(m.subject.split(' ')[1])).toString());
  await back.reconcile(summarize); assert.deepEqual(places(back), was, 'and once only'); back.close();
});

test('with an index from a backup, copies made since are there and moved ones are where they were put', async t => {
  const { s, dir, two, three, ids } = start(t); s.copy([ids[0]], two); const [a] = inside(s, two) as [number];
  assert.equal(await s.backup(async f => { const d = new Look(f); try { return d.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check as string).filter(x => x !== 'ok'); } finally { d.close(); } }), 'ok');
  s.copy([ids[1]], two); s.move([a], three); const was = places(s); s.careful.close(); s.content.close(); s.db.close(); s.vault.release();
  const f = path.join(dir, INDEX), fd = openSync(f, 'r+'); for (let at = 4096; at < statSync(f).size; at += 8192) writeSync(fd, Buffer.alloc(3000, 0xa5), 0, 3000, at); closeSync(fd);
  const back = new MailStore(dir); assert.equal(back.message(a)!.folderId, two, 'the backup is older'); await back.reconcile(summarize); assert.deepEqual(places(back), was);
  await back.reconcile(summarize); assert.deepEqual(places(back), was); back.close();
});

test('mail that isn\'t here yet can be copied by its server, but not to anywhere else', t => {
  const { s, two } = start(t), id = s.addAccount({ kind: 'graph', email: 'me@example.com', name: 'Me', config: {} }), work = s.createFolder(id, null, 'Work').id, [m] = s.upsert(s.role(id, 'inbox').id, [mail(9)]) as [number];
  assert.throws(() => s.copy([m], two), /still downloading/); assert.equal(s.folder(two).total, 0);
  s.copy([m], work); assert.equal(s.folder(work).total, 1); assert.deepEqual(s.db.all<{ kind: string }>("SELECT kind FROM ops WHERE kind<>'folder-create'").map(o => o.kind), ['append']);
  s.saveBodies([{ id: m, raw: raw(9) }]); s.copy([m], two); assert.equal(s.raw(inside(s, two)[0]!)!.toString(), raw(9).toString()); s.close();
});

test('mail waiting to be sent can\'t be copied', t => {
  const { s, two, ids } = start(t); s.db.run("INSERT INTO outbox(message_id, account_id, state, send_after, envelope) SELECT id, account_id, 'waiting', 0, '{}' FROM messages WHERE id=?", ids[1]);
  assert.throws(() => s.copy(ids, two), /waiting to be sent/); assert.equal(s.folder(two).total, 0, 'and then none of them is'); s.close();
});
