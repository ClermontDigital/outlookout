import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Rules } from '../../src/engine/rules.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';

function open(t: TestContext, mail = 6) {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-undo-')), s = new MailStore(dir); t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  const add = (email: string) => { const id = s.addAccount({ kind: 'graph', email, name: '', config: {} }), box = (r: 'inbox' | 'trash' | 'archive' | 'junk') => s.role(id, r).id;
    return { id, box, ids: s.upsert(box('inbox'), Array.from({ length: mail }, (_, i) => ({ remoteId: `${email}-${i}`, messageId: `<${i}-${email}>`, subject: `Letter ${i}`, from: { name: 'Ann', address: 'ann@example.com' }, to: [], received: 1000 + i, size: 1, isRead: false, flag: 0 as const, hasAttachments: false }))) }; };
  return { s, add, at: (id: number) => s.folder(s.message(id)!.folderId).role };
}

test('each action can be undone on its own, in any order', t => {
  const { s, add, at } = open(t), [a, b, c] = add('me@example.com').ids as [number, number, number];
  const first = s.remove([a])!, second = s.archive([b, c])!;
  assert.equal(s.undoable(), 'Archive 2 messages');
  assert.deepEqual(s.undo(first), { id: first, label: 'Delete 1 message' }); assert.deepEqual([a, b, c].map(at), ['inbox', 'archive', 'archive'], 'the notice about the first one undoes the first one');
  assert.equal(s.undo(first), null, 'once'); assert.deepEqual(s.undo(), { id: second, label: 'Archive 2 messages' }); assert.deepEqual([a, b, c].map(at), ['inbox', 'inbox', 'inbox']);
  assert.deepEqual([s.undo(), s.undoable()], [null, null]);
});

test('nothing goes for good unless someone was asked about it', t => {
  const { s, add, at } = open(t), { ids, box, id } = add('me@example.com'), [a, b, c, d] = ids as [number, number, number, number];
  s.remove([a]); assert.equal(at(a), 'trash');
  // As when Delete is pressed twice before the list has caught up, or another device was quicker.
  assert.equal(s.remove([a]), null); assert.equal(at(a), 'trash', 'a second time changes nothing'); s.remove([a, b]); assert.deepEqual([a, b].map(at), ['trash', 'trash']);
  s.remove([a, c], 'needed'); assert.equal(s.message(a), null, 'asked about, and it can go nowhere else'); assert.equal(at(c), 'trash', 'this one still had somewhere to go');
  s.remove([d], true); assert.equal(s.message(d), null);
  const e = ids[4]!; s.db.run("INSERT INTO outbox(message_id,account_id,state,send_after,envelope) VALUES(?,?,'queued',0,'{}')", e, id);
  assert.throws(() => s.remove([e]), /still waiting to be sent/); assert.ok(s.message(e)); s.remove([e], 'needed'); assert.equal(s.message(e), null);
  assert.deepEqual(s.foldersOf(ids).sort(), [box('inbox'), box('trash')].sort()); assert.deepEqual(s.foldersOf([a]), []);
});

test('undoing an earlier move leaves nothing behind that would move the message again', t => {
  const { s, add, at } = open(t), [a, b] = add('me@example.com').ids as [number, number];
  const first = s.archive([a])!; s.remove([a, b]); s.setFlag([a], 1);
  s.undo(first); assert.deepEqual([a, b].map(at), ['inbox', 'trash']);
  assert.equal(s.undo()!.label, 'Flag 1 message', 'a flag has nothing to do with where a message is');
  assert.equal(s.undo()!.label, 'Delete 2 messages'); assert.deepEqual([a, b].map(at), ['inbox', 'inbox']);
});

test('categories can be undone, for any number of messages at once', t => {
  const { s, add } = open(t, 1200), { ids } = add('me@example.com'), cats = (i: number) => s.message(ids[i]!)!.categories;
  s.categorize([ids[0]!], 'Red'); s.categorize(ids, 'Blue');
  assert.deepEqual([cats(0), cats(1199)], [['Red', 'Blue'], ['Blue']]); assert.equal(s.undoable(), 'Categorize 1,200 messages');
  s.categorize(ids, 'Blue'); assert.deepEqual([cats(0), cats(1199)], [['Red'], []], 'all of them have it, so it comes off'); s.undo(); assert.deepEqual(cats(1199), ['Blue']);
  s.categorize([ids[0]!], null); assert.equal(s.undoable(), 'Clear the categories on 1 message'); s.undo();
  s.undo(); assert.deepEqual([cats(0), cats(1199)], [['Red'], []]); s.undo(); assert.deepEqual(cats(0), []); assert.equal(s.undoable(), null);
});

test('one action over several accounts is one thing to undo', t => {
  const { s, add, at } = open(t), x = add('me@example.com'), y = add('also-me@example.com'), all = [x.ids[0]!, y.ids[0]!];
  for (const act of [() => s.remove(all), () => s.archive(all), () => s.junk(all, true)]) { const n = act(); assert.ok(n); assert.ok(all.every(i => at(i) !== 'inbox')); s.undo(n!); assert.deepEqual(all.map(at), ['inbox', 'inbox']); }
  s.saveBodies([{ id: all[0]!, raw: Buffer.from('Subject: Letter 0\r\n\r\nText') }]);
  // Into another account: a copy there, and the original in Deleted Items. Undoing takes away the copy.
  const n = s.move(all, y.box('archive'))!, there = () => s.folder(y.box('archive')).total; assert.equal(there(), 2); s.undo(n); assert.deepEqual([there(), ...all.map(at)], [0, 'inbox', 'inbox']);
});

test('what a rule does is never undone in place of what the person did', t => {
  const { s, add, at } = open(t), x = add('me@example.com'), [a, b, c] = x.ids as [number, number, number], rules = new Rules(s);
  const rule = rules.save({ name: 'Letters', enabled: true, stop: false, conditions: { from: 'ann@example.com' }, actions: { moveTo: x.box('archive'), category: 'Red', markRead: true, flag: true } } as Parameters<Rules['save']>[0]);
  s.remove([a]); rules.apply([b]); rules.run(rule.id, x.box('inbox')); assert.deepEqual([b, c].map(at), ['archive', 'archive']);
  assert.equal(s.undo()!.label, 'Delete 1 message'); assert.deepEqual([a, b, c].map(at), ['inbox', 'archive', 'archive']); assert.equal(s.undo(), null);
});

test('undo skips what can\'t be brought back, and says so if a folder has gone', t => {
  const { s, add, at } = open(t), x = add('me@example.com'), [a, b] = x.ids as [number, number], work = s.createFolder(x.id, null, 'Work').id;
  s.setRead([a], true); s.setFlag([b], 1); s.remove([b], true); assert.equal(s.undoable(), 'Mark 1 message as read', 'the flagged one no longer exists');
  s.move([a], work); s.archive([a]); s.db.run('DELETE FROM folders WHERE id=?', work);
  assert.throws(() => s.undo(), /has been deleted since/); assert.equal(at(a), 'archive');
  assert.equal(s.undo()!.label, 'Move 1 message'); assert.equal(at(a), 'inbox');
});

test('folders and copies are undone by their own notice too, whatever came after', async t => {
  const { s, add, at } = open(t), x = add('me@example.com'), [a, b] = x.ids as [number, number], work = s.createFolder(x.id, null, 'Work').id, old = s.createFolder(x.id, null, 'Old').id, inTrash = (f: number) => s.folder(f).parentId === x.box('trash'), all = () => s.folder(work).total;
  s.move([a], work); const gone = (await s.deleteFolder(work))!; assert.ok(inTrash(work));
  const copied = s.copy([b], old); s.remove([b]);
  assert.equal(s.undo(gone)!.label, 'Delete the folder Work'); assert.ok(!inTrash(work)); assert.equal(all(), 1); assert.equal(s.undo(gone), null);
  assert.equal(s.folder(old).total, 1); s.undo(copied); assert.equal(s.folder(old).total, 0); assert.equal(at(b), 'trash', 'the copy has gone, and nothing else changed');
  // An earlier place for a folder wins over what happened to it later, so that isn't offered again.
  const first = s.moveFolder(work, old)!; s.moveFolder(work, null); s.undo(first); assert.equal(s.folder(work).parentId, null); assert.equal(s.undoable(), 'Delete 1 message');
  await s.deleteFolder(work); await s.deleteFolder(work); assert.equal(s.undoable(), 'Delete 1 message', 'a folder that is gone for good');
  s.undo(); assert.equal(at(b), 'inbox');
});
