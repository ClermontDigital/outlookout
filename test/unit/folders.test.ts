// Moving, renaming and deleting folders, and what follows them: the mail inside, rules, favourites, labels and changes still waiting for the server.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { summarize } from '../../src/engine/mime.ts';
import { Rules } from '../../src/engine/rules.ts';
import { MailStore, type RemoteFolder, type RemoteMessage } from '../../src/engine/store/mailstore.ts';
import { Cabinet } from '../../src/engine/store/keys.ts';
import { INDEXES, KEY } from '../support/mailbox.ts';

type T = { after(fn: () => void): void };
const temp = (t: T) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-folders-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const mail = (n: number, extra: Partial<RemoteMessage> = {}): RemoteMessage => ({ remoteId: `r${n}`, messageId: `<m${n}@example.com>`, subject: `Subject ${n}`, from: { name: 'Ann', address: 'ann@example.com' }, to: [], received: Date.now() - n * 60_000, size: 1000, isRead: true, flag: 0, hasAttachments: false, ...extra });
const raw = (n: number) => Buffer.from(`From: ann@example.com\r\nSubject: Subject ${n}\r\nMessage-ID: <m${n}@example.com>\r\n\r\nBody ${n}`);
const until = async (what: () => unknown) => { for (const t = Date.now(); !await what();) { if (Date.now() - t > 10_000) throw new Error(`waited too long for ${what}`); await new Promise(r => setTimeout(r, 10)); } };
/** Jobs, with Bridge and in that Drawings, and mail in each. */
function start(t: T, kind: 'local' | 'imap' | 'graph' = 'local') {
  const s = new MailStore(temp(t)), id = kind === 'local' ? s.localId() : s.addAccount({ kind, email: 'me@example.com', name: 'Me', config: {} });
  const role = (r: 'inbox' | 'trash' | 'junk') => s.role(id, r).id, make = (name: string, parent: number | null = null) => s.createFolder(id, parent, name).id; let n = 0;
  const put = (f: number, count = 1) => { const ids = s.db.tx(() => Array.from({ length: count }, () => s.insert(id, f, { ...mail(++n), remoteId: kind === 'local' ? null : `r${n}` }))); s.saveBodies(ids.map(i => ({ id: i, raw: raw(Number(s.message(i)!.subject.split(' ')[1])) }))); return ids; };
  const jobs = make('Jobs'), bridge = make('Bridge', jobs), drawings = make('Drawings', bridge), a = put(jobs, 2), b = put(bridge, 3), c = put(drawings, 1);
  const paths = () => s.folders(id).filter(f => !f.role).map(f => s.folderPath(f.id).join('/')).sort(), ops = () => s.db.all<{ kind: string; payload: string }>("SELECT kind, payload FROM ops WHERE kind LIKE 'folder%' ORDER BY id").map(o => ({ kind: o.kind, ...JSON.parse(o.payload) }));
  return { s, id, role, make, put, jobs, bridge, drawings, a, b, c, paths, ops };
}

test('a deleted folder is in Deleted Items with all that was in it, and Undo puts it back', async t => {
  const { s, id, role, jobs, bridge, drawings, a, b, c, paths } = start(t); s.setFavorite(bridge, true);
  await s.deleteFolder(jobs);
  assert.deepEqual(paths(), ['Deleted Items/Jobs', 'Deleted Items/Jobs/Bridge', 'Deleted Items/Jobs/Bridge/Drawings']); assert.equal(s.folder(jobs).parentId, role('trash'));
  assert.deepEqual([a, b, c].flat().map(m => s.message(m)!.folderId), [jobs, jobs, bridge, bridge, bridge, drawings]); assert.equal(s.folder(role('trash')).total, 0);
  assert.equal(s.folder(bridge).favorite, false, 'a deleted folder is no favourite');
  assert.equal(s.undo()?.label, 'Delete the folder Jobs'); assert.deepEqual(paths(), ['Jobs', 'Jobs/Bridge', 'Jobs/Bridge/Drawings']); assert.equal(s.folder(bridge).favorite, true);
  // Out again by hand, to somewhere else.
  await s.deleteFolder(jobs); s.moveFolder(jobs, role('inbox')); assert.equal(s.folderPath(drawings).join('/'), 'Inbox/Jobs/Bridge/Drawings'); assert.equal(s.stats().messages, 6);
  await assert.rejects(s.deleteFolder(role('inbox')), /built in/); assert.throws(() => s.moveFolder(role('inbox'), jobs), /built in/); assert.equal(s.folders(id).filter(f => f.role === 'inbox').length, 1); s.close();
});

test('deleting two folders of the same name keeps both, and each gets its own name back', async t => {
  const { s, make, role, jobs, bridge, paths } = start(t), other = make('bridge');
  await s.deleteFolder(bridge); await s.deleteFolder(other); assert.deepEqual(paths().filter(p => p.startsWith('Del')), ['Deleted Items/Bridge', 'Deleted Items/Bridge/Drawings', 'Deleted Items/bridge (2)']);
  s.undo(); assert.deepEqual([s.folder(other).name, s.folder(other).parentId], ['bridge', null]); s.undo(); assert.equal(s.folder(bridge).parentId, jobs);
  // The place it came from has been taken since.
  await s.deleteFolder(bridge); make('Bridge', jobs); const keep = s.undo.bind(s); keep(); assert.equal(s.folder(bridge).name, 'Bridge (2)'); assert.equal(role('trash') > 0, true); s.close();
});

test('in Deleted Items a folder is deleted for good, with its subfolders; what arrives or is taken out meanwhile is not', async t => {
  const { s, id, role, put, jobs, bridge, drawings, a, b, paths } = start(t); const more = put(bridge, 900), last = more.at(-1)!, safe = s.createFolder(id, null, 'Safe').id;
  await s.deleteFolder(jobs); const deleting = s.deleteFolder(jobs); await new Promise(r => setImmediate(r));
  s.move([last], safe); s.moveFolder(drawings, safe); const late = s.insert(id, bridge, { ...mail(5000), remoteId: null }), sub = s.createFolder(id, bridge, 'Made since').id, inside = s.insert(id, sub, { ...mail(5001), remoteId: null }); await deleting;
  assert.deepEqual(paths(), ['Safe', 'Safe/Drawings']); assert.deepEqual([a[0]!, b[0]!, more[0]!].map(m => s.message(m)), [null, null, null]); assert.equal(s.message(last)!.folderId, safe); assert.equal(s.folder(drawings).total, 1);
  assert.deepEqual([late, inside].map(m => s.message(m)?.folderId), [role('trash'), role('trash')], 'nobody was asked about those'); assert.equal(s.stats().messages, 4); s.close();
});

test('emptying Deleted Items takes the folders in it along; emptying another folder leaves its subfolders alone', async t => {
  const { s, role, make, put, jobs, bridge, a, paths } = start(t); put(role('trash'), 2); await s.deleteFolder(bridge); const junk = make('Kept', role('junk')); put(junk); put(role('junk'));
  await s.emptyFolder(role('junk')); assert.deepEqual([s.folder(role('junk')).total, s.folder(junk).total], [0, 1]);
  await s.emptyFolder(role('trash')); assert.deepEqual(paths(), ['Jobs', 'Junk Email/Kept']); assert.equal(s.folder(role('trash')).total, 0); assert.equal(s.stats().messages, 3); assert.ok(s.message(a[0]!));
  // Mail in a folder that is itself in Deleted Items is as deleted as mail beside it.
  await s.deleteFolder(jobs); s.remove([a[0]!]); assert.ok(s.message(a[0]!), 'not without asking'); s.remove([a[0]!], 'needed'); assert.equal(s.message(a[0]!), null); s.close();
});

test('a folder can\'t go into itself, another account or somewhere it would share its name', t => {
  const { s, id, role, make, jobs, bridge, drawings } = start(t), away = s.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config: {} });
  for (const [to, why] of [[jobs, /into itself/], [drawings, /its own subfolders/], [s.role(away, 'inbox').id, /within its own account/], [role('trash') && s.role(id, 'outbox').id, /Outbox/]] as const) assert.throws(() => s.moveFolder(jobs, to), why);
  make('Bridge'); assert.throws(() => s.moveFolder(bridge, null), /already a folder called Bridge/); assert.throws(() => s.createFolder(id, s.role(away, 'inbox').id, 'X'), /another account/); assert.equal(s.folder(bridge).parentId, jobs);
  s.moveFolder(drawings, null); assert.equal(s.folder(drawings).parentId, null); s.undo(); assert.equal(s.folder(drawings).parentId, bridge); s.moveFolder(drawings, bridge); s.close();
});

test('a folder can\'t be renamed to a name used beside it, but its capitals can be changed', t => {
  const { s, make, jobs } = start(t); make('Council'); make('Ærø');
  for (const n of ['Council', ' council ', 'ærø']) assert.throws(() => s.renameFolder(jobs, n), /already a folder called/); assert.throws(() => s.renameFolder(jobs, 'a\nb'), /can't be used/); assert.throws(() => s.renameFolder(jobs, 'x'.repeat(201)), /can't be used/);
  s.renameFolder(jobs, 'JOBS'); assert.equal(s.folder(jobs).name, 'JOBS'); s.close();
});

test('labels on stored mail follow a folder that is moved or renamed, so a rebuild puts everything back', async t => {
  const dir = temp(t); let s = new MailStore(dir); const id = s.localId(), jobs = s.createFolder(id, null, 'Jobs').id, bridge = s.createFolder(id, jobs, 'Bridge').id, old = s.createFolder(id, null, 'Old').id;
  const ids = s.db.tx(() => Array.from({ length: 450 }, (_, n) => s.insert(id, n < 50 ? jobs : bridge, { ...mail(n), remoteId: null }))); s.saveBodies(ids.map((i, n) => ({ id: i, raw: raw(n) })));
  const labels = async () => { const all = new Set<string>(); for await (const page of s.content.walk(1)) for (const b of page) all.add(b.origin.path!.join('/')); return [...all].sort(); };
  s.moveFolder(jobs, old); await until(async () => (await labels()).join() === 'Old/Jobs,Old/Jobs/Bridge'); s.renameFolder(old, 'Years ago'); await until(async () => (await labels()).join() === 'Years ago/Jobs,Years ago/Jobs/Bridge');
  await s.deleteFolder(bridge); s.close(); // before it got round to all of them
  s = new MailStore(dir); await s.finishLabels(); assert.deepEqual(await labels(), ['Deleted Items/Bridge', 'Years ago/Jobs']); assert.equal(s.kv('relabel'), null);
  s.close(); for (const f of [...INDEXES.flatMap(f => [f, `${f}-wal`, `${f}-shm`]), 'search.db', 'backups']) rmSync(path.join(dir, f), { recursive: true, force: true });
  const c = new Cabinet(dir, KEY); c.write('profile', JSON.stringify({ ...JSON.parse(c.read('profile')!), folders: [] }));
  s = new MailStore(dir); assert.equal(await s.reconcile(summarize), 450); const at = (name: string) => s.folders().filter(f => f.name === name).map(f => `${s.folderPath(f.id).join('/')} ${f.total}`);
  assert.deepEqual([at('Jobs'), at('Bridge')], [['Years ago/Jobs 50'], ['Deleted Items/Bridge 400']]); s.close();
});

const list = (...f: [string, string | null, RemoteFolder['role']?][]): RemoteFolder[] => [['INBOX', null, 'inbox'] as const, ['Trash', null, 'trash'] as const, ...f].map(([remoteId, parentRemoteId, role]) => ({ remoteId, parentRemoteId, name: remoteId.split('/').at(-1)!, role: role ?? null }));
test('a folder moved here stays where it was put while the server still lists it at the old place', async t => {
  const { s, id, role, jobs, bridge, drawings, ops, paths } = start(t, 'graph'); s.db.run('DELETE FROM ops'); s.syncFolders(id, list()); for (const [f, r] of [[jobs, 'J'], [bridge, 'B'], [drawings, 'D']] as const) s.setFolderState(f, { remoteId: r });
  const server = [['J', null], ['B', 'J'], ['D', 'B']] as [string, string | null][]; s.syncFolders(id, list(...server)); s.moveFolder(drawings, null); await s.deleteFolder(bridge); await s.deleteFolder(jobs);
  assert.deepEqual(ops(), [{ kind: 'folder-move', folderId: drawings, parentId: null, name: 'D' }, { kind: 'folder-move', folderId: bridge, parentId: role('trash'), name: 'B' }, { kind: 'folder-move', folderId: jobs, parentId: role('trash'), name: 'J' }]);
  s.syncFolders(id, list(...server)); assert.deepEqual(paths(), ['D', 'Trash/B', 'Trash/J']); assert.equal(s.stats().messages, 6);
  // The server has refused one of them.
  s.db.run('DELETE FROM ops WHERE id=(SELECT MAX(id) FROM ops)'); s.syncFolders(id, list(...server)); assert.deepEqual(paths(), ['D', 'J', 'Trash/B']); s.close();
});
test('when somebody else moves or deletes folders at the same time, nothing goes round in circles and nothing is lost', t => {
  const { s, id, role, jobs, bridge, drawings, c, make, put, paths } = start(t, 'graph'), other = make('Other'), mine = make('New here', bridge), own = put(mine)[0]!; s.db.run("DELETE FROM ops WHERE payload NOT LIKE ?", `%:${mine}}`); s.syncFolders(id, list());
  for (const [f, r] of [[jobs, 'J'], [bridge, 'B'], [drawings, 'D'], [other, 'O']] as const) s.setFolderState(f, { remoteId: r }); s.db.run('UPDATE messages SET remote_id=NULL WHERE id=?', c[0]!);
  s.moveFolder(jobs, other); s.syncFolders(id, list(['J', null], ['B', 'J'], ['D', 'B'], ['O', 'B'])); assert.deepEqual(paths(), ['Jobs', 'Jobs/B', 'Jobs/B/D', 'Jobs/B/New here', 'Jobs/B/O']);
  // Bridge has gone, with a folder in it that the server never had, and mail deeper down that it never had.
  s.db.run("DELETE FROM ops WHERE kind='folder-move'"); s.syncFolders(id, list(['J', null], ['O', 'J'])); assert.deepEqual(paths(), ['J', 'J/O', 'New here']);
  assert.equal(s.message(c[0]!)!.folderId, role('inbox')); assert.equal(s.message(own)!.folderId, mine); s.close();
});

test('where the server keeps no folders in Deleted Items, the mail goes there and Undo makes the folders again', async t => {
  const { s, id, role, put, jobs, bridge, drawings, a, b, c, paths, ops } = start(t, 'imap'), all = [a, b, c].flat(), rules = new Rules(s), rule = rules.save({ name: 'Bridge', enabled: true, stop: false, conditions: { from: 'ann' }, actions: { moveTo: bridge } });
  put(jobs, 700); s.setFlatTrash(id, true); s.db.run('DELETE FROM ops'); s.setFavorite(bridge, true); const safe = s.createFolder(id, null, 'Safe').id;
  const deleting = s.deleteFolder(jobs); await new Promise(r => setImmediate(r)); s.move([b[0]!], safe); const late = s.insert(id, drawings, mail(5000)); await deleting; assert.deepEqual(paths(), ['Safe']); assert.equal(s.folder(role('trash')).total, 706);
  assert.deepEqual(ops().map(o => o.kind).filter(k => k === 'folder-delete').length, 3); assert.equal(s.undo()?.label, 'Delete the folder Jobs'); assert.deepEqual(paths(), ['Jobs', 'Jobs/Bridge', 'Jobs/Bridge/Drawings', 'Safe']);
  assert.deepEqual([...all, late].map(m => s.message(m)!.folderId), [jobs, jobs, safe, bridge, bridge, drawings, drawings]); assert.equal(s.folder(role('trash')).total, 0); assert.equal(s.folder(bridge).favorite, true); assert.ok(rules.list().some(r => r.id === rule.id && r.actions.moveTo === bridge)); s.close();
});

test('a rule whose folder was deleted leaves mail alone and says so, and works again when the folder is back', async t => {
  const { s, id, role, jobs, bridge } = start(t), rules = new Rules(s), rule = (moveTo: number, name = 'Bridge') => rules.save({ name, enabled: true, stop: true, conditions: { from: 'ann' }, actions: { moveTo, markRead: true, flag: true } }), arrive = () => s.insert(id, role('inbox'), { ...mail(3000), remoteId: null, isRead: false });
  const r = rule(bridge), said = () => s.vault.events.filter(e => /“Bridge” doesn’t sort mail/.test(e.text)).length;
  await s.deleteFolder(jobs); const m = arrive(); assert.deepEqual(rules.apply([m]), [m]); rules.apply([arrive()]); assert.deepEqual([s.message(m)!.folderId, s.message(m)!.isRead, s.message(m)!.flag, said()], [role('inbox'), false, 0, 1]);
  assert.throws(() => rules.run(r.id, role('inbox')), /has been deleted/); assert.throws(() => rule(bridge, 'Another'), /has been deleted/); rules.save({ ...r, position: 9 }); assert.throws(() => rules.save({ ...rules.save({ ...r, enabled: false }), enabled: true }), /has been deleted/);
  s.db.run('UPDATE rules SET enabled=1'); s.undo(); assert.deepEqual(rules.apply([m]), []); assert.equal(s.message(m)!.folderId, bridge); s.moveFolder(bridge, null); const n = arrive(); rules.apply([n]); assert.equal(s.message(n)!.folderId, bridge);
  rule(role('trash'), 'To the bin'); await s.deleteFolder(bridge); await s.deleteFolder(bridge); const o = arrive(); assert.deepEqual(rules.apply([o]), []); assert.equal(s.message(o)!.folderId, role('trash'), 'a rule may still use Deleted Items itself'); s.close();
});
