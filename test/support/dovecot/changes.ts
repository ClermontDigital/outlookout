import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ImapFlow } from 'imapflow';
import { Composer } from '../../../src/engine/compose.ts';
import { summarize } from '../../../src/engine/mime.ts';
import { MailError } from '../../../src/engine/provider.ts';
import { app, matches, newUser, truth, type App } from './app.ts';
import { startDovecot, type Flavour, type Seed } from './server.ts';

const START = Date.now() - 86_400_000;
/** Messages arrive in the order of the number in their subject, and keep that time wherever they are. */
const many = (n: number, over: (i: number) => Seed = () => ({})) => Array.from({ length: n }, (_, i): Seed => { const x = { subject: `m${i + 1}`, id: `m${i + 1}`, ...over(i) }; return { date: START + Number(/\d+$/.exec(x.subject)?.[0] ?? 0) * 60_000, ...x }; });
const ids = (a: App, folder: string, ...subjects: string[]) => subjects.map(s => a.find(folder, s).id);

/** Everything a person can do to their mail, on a given kind of server. */
export async function changes(flavour: Flavour) {
  const s = await startDovecot(flavour), skip = typeof s === 'string' ? s : false, server = s as Exclude<typeof s, string>, top = flavour === 'basic' ? 'INBOX.' : '', at = (...names: string[]) => names.join(flavour === 'basic' ? '.' : '/');
  after(() => skip || server.stop());
  /** A folder made anew, so everything in it gets other numbers. A server being put back from a backup drops its connections first; without that it may still take a change for the old folder. */
  const replace = async (c: ImapFlow, folder: string) => { server.wire.cut(); await c.mailboxDelete(folder); await c.mailboxCreate(folder); };
  const begin = async (t: { after(fn: () => unknown): void }, n = 12, folders: Record<string, number | Seed[]> = { Work: 0 }, over?: (i: number) => Seed) => {
    const u = newUser(); await server.seed(u, 'INBOX', many(n, over));
    for (const [f, k] of Object.entries(folders)) await server.seed(u, f, typeof k !== 'number' ? k : many(k, i => ({ subject: `${f}${i + 1}`, id: `${f}${i + 1}` })));
    const a = app(t, server, u), c = await server.other(u); await a.sync();
    const real = async (f: string) => ((await truth(c))[f === 'INBOX' ? f : top + f] ?? []).map(x => x.replace(/^\d+ /, ''));
    return { a, c, u, real, settle: async () => { await a.sync(); await a.sync(); await matches(a, c); } };
  };

  test('read, flagged, complete, replied, forwarded and categories reach the server', { skip }, async t => {
    const { a, c, settle } = await begin(t), [m1, m2, m3] = ids(a, 'Inbox', 'm1', 'm2', 'm3') as [number, number, number];
    a.store.setRead([m1, m2, m3], true); a.store.setRead([m2], false); a.store.setFlag([m1], 1); a.store.setFlag([m3], 1); a.store.setFlag([m3], 2);
    a.store.setCategoriesOf([m1], ['Blue category', 'Größe ✓']); a.store.setAnswered(m2, 'answered'); a.store.setAnswered(m3, 'forwarded'); await a.flush();
    await c.mailboxOpen('INBOX'); const f = new Map<number, string[]>(); for await (const m of c.fetch('1:3', { uid: true, flags: true })) f.set(m.uid, [...m.flags!].filter(x => x !== '\\Recent').sort());
    assert.deepEqual([f.get(1), f.get(2), f.get(3)], [['Blue_20category', 'Gr_C3_B6_C3_9Fe_20_E2_9C_93', '\\Flagged', '\\Seen'], ['\\Answered'], ['$Complete', '$Forwarded', '\\Seen']]);
    a.store.setCategoriesOf([m1], ['Red category']); await settle();
    assert.deepEqual(JSON.parse(a.find('Inbox', 'm1').categories), ['Red category']); assert.equal(a.find('Inbox', 'm3').flag, 2);
  });

  test('moving one message and hundreds', { skip }, async t => {
    const { a, real, settle } = await begin(t, 700, { Work: 2 }), work = a.folder('Work').id, before = a.find('Inbox', 'm5').id;
    a.store.move(ids(a, 'Inbox', 'm5'), work); await a.flush(); assert.equal(a.find('Work', 'm5').id, before); assert.ok(a.find('Work', 'm5').uid);
    a.arrived = []; const some = a.rows('Inbox').slice(0, flavour === 'full' ? 600 : 60).map(r => r.id); a.store.move(some, work); await settle();
    assert.equal((await real('Work')).length, some.length + 3); assert.deepEqual(a.arrived, [], 'mail moved here is not new'); assert.ok(a.store.message(some[0]!), 'and keeps its place');
  });

  test('marks added elsewhere to mail moved into a folder that has never been read', { skip }, async t => {
    const { a, c, settle } = await begin(t, 5, { Work: 3 }), work = a.folder('Work').id; a.store.setFolderState(work, { complete: false, modseq: null, cursor: null, uidvalidity: null }); a.store.db.run('UPDATE folders SET synced_at=NULL WHERE id=?', work); a.store.db.run('DELETE FROM messages WHERE folder_id=?', work);
    a.store.move(ids(a, 'Inbox', 'm2'), work); await a.flush(); await c.mailboxOpen(`${top}Work`); assert.ok(await c.messageFlagsAdd('4', ['\\Seen', '\\Flagged', 'Red_20category'], { uid: true })); await settle(); assert.deepEqual(JSON.parse(a.find('Work', 'm2').categories), ['Red category']);
  });

  test('deleting goes to the bin, emptying the bin is for good, and marks left by another program are not acted on', { skip }, async t => {
    const { a, c, real, settle } = await begin(t); await c.mailboxOpen('INBOX'); await c.messageFlagsAdd('9', ['\\Deleted'], { uid: true });
    a.store.remove(ids(a, 'Inbox', 'm1', 'm2', 'm3')); await a.sync(); assert.deepEqual((await real('Trash')).sort(), ['m1 unread', 'm2 unread', 'm3 unread']);
    a.store.remove(ids(a, 'Trash', 'm1'), 'needed'); a.store.remove(ids(a, 'Inbox', 'm4'), true); await a.flush(); assert.deepEqual((await real('Trash')).sort(), ['m2 unread', 'm3 unread']);
    await c.mailboxOpen('INBOX'); assert.equal((await c.search({ deleted: true }, { uid: true }) as number[]).includes(9), true, 'still there for the program that marked it');
    await a.store.emptyFolder(a.role('trash').id); await settle(); assert.deepEqual(await real('Trash'), []); assert.equal((await real('INBOX')).length, 7);
  });

  test('a day of work without a connection is replayed', { skip }, async t => {
    const { a, c, real, settle } = await begin(t, 20, { Work: 2, Later: 0 }); server.wire.up = false; server.wire.cut(); t.after(() => { server.wire.up = true; });
    await assert.rejects(a.sync(), (e: { kind: string }) => e.kind === 'offline');
    const work = a.folder('Work').id, later = a.folder('Later').id, [m1, m2, m3, m4, m5] = ids(a, 'Inbox', 'm1', 'm2', 'm3', 'm4', 'm5') as [number, number, number, number, number];
    a.store.setRead([m1], true); a.store.move([m1], work); a.store.move([m1], later); a.store.setFlag([m1], 1);
    a.store.remove([m2]); a.store.remove([m2], 'needed'); a.store.move([m3], work); a.store.undo(); a.store.archive([m4]);
    const fresh = a.store.createFolder(a.id, null, 'Fresh'), inside = a.store.createFolder(a.id, fresh.id, 'Inside'); a.store.move([m5], inside.id); a.store.renameFolder(fresh.id, 'Fresher');
    const brief = a.store.createFolder(a.id, null, 'Brief'); a.store.move(ids(a, 'Inbox', 'm6'), brief.id); await a.store.deleteFolder(brief.id);
    await c.append('INBOX', 'Subject: meanwhile\r\nMessage-ID: <mw@example.com>\r\n\r\nx'); await c.mailboxOpen('INBOX'); await c.messageDelete('7', { uid: true }); a.store.move(ids(a, 'Inbox', 'm7'), work);
    await a.reopen(); server.wire.up = true; await settle();
    assert.deepEqual(await real('Later'), ['m1 read flagged']); assert.deepEqual((await real('Work')).sort(), ['Work1 unread', 'Work2 unread']); assert.deepEqual(await real('Archive'), ['m4 unread']);
    assert.deepEqual(await real(at('Fresher', 'Inside')), ['m5 unread']); assert.deepEqual([await real('Trash'), await real(at('Trash', 'Brief'))], [[], ['m6 unread']]);
    const inbox = await real('INBOX'); assert.ok(inbox.includes('m3 unread') && inbox.includes('meanwhile unread') && !inbox.includes('m2 unread')); assert.equal(inbox.length, 20 - 6 + 1);
  });

  test('a folder renamed on a phone while mail was on its way out of it', { skip }, async t => {
    const { a, c, real, settle } = await begin(t, 3, { Work: 8, Other: 1 }), other = a.folder('Other').id, [w1, w2, w3, w4] = ids(a, 'Work', 'Work1', 'Work2', 'Work3', 'Work4') as [number, number, number, number];
    a.store.setFlag([w1], 1); a.store.move([w1, w2, w3], other); a.store.setRead([w2], true); a.store.remove([w4]); await c.mailboxRename(`${top}Work`, `${top}Projects`); await settle();
    assert.deepEqual((await real('Other')).sort(), ['Other1 unread', 'Work1 unread flagged', 'Work2 read', 'Work3 unread']); assert.equal((await real('Projects')).length, 4); assert.deepEqual(await real('Trash'), ['Work4 unread']);
    assert.deepEqual([w1, w2, w3, w4].map(i => a.store.message(i)?.folderId), [other, other, other, a.role('trash').id], 'the same messages as before');
  });

  test('a folder deleted on a phone while mail was on its way out of it, or into it', { skip }, async t => {
    const { a, c, real, settle } = await begin(t, 3, { Work: 30, Other: 1, Later: 1 }), other = a.folder('Other').id, m1 = a.find('Inbox', 'm1').id;
    a.store.move(a.rows('Work').map(r => r.id), other); a.store.move([m1], a.folder('Later').id); a.store.setFlag([m1], 1); await c.mailboxDelete(`${top}Work`); await c.mailboxDelete(`${top}Later`); await settle();
    assert.deepEqual(await real('Other'), ['Other1 unread']); assert.deepEqual((await real('INBOX')).sort(), ['m1 unread flagged', 'm2 unread', 'm3 unread']); assert.equal(a.find('Inbox', 'm1').id, m1); assert.equal(a.refused.length, 1);
  });

  test('a copy the full mailbox refused stays here when the server renumbers its folder', { skip }, async t => {
    const { a, c, settle } = await begin(t, 1, { Work: 0, Sent: 2 }), sent = a.role('sent');
    const id = a.store.insert(a.id, sent.id, { subject: 'Contract', from: { name: 'Me', address: 'me@example.com' }, to: [], messageId: '<contract@example.com>', received: START, size: 1, isRead: true, flag: 0, hasAttachments: false });
    a.store.saveBodies([{ id, raw: Buffer.from('From: Me <me@example.com>\r\nSubject: Contract\r\nMessage-ID: <contract@example.com>\r\n\r\nThe only copy.\r\n') }]);
    await replace(c, sent.remoteId!); await a.sync(); await a.sync(); assert.deepEqual(a.subjects('Sent'), ['Contract']); assert.match(String(a.store.raw(id)), /The only copy/);
    a.store.move([id], a.folder('Work').id); await settle(); assert.ok(a.find('Work', 'Contract').uid, 'and moving it is another chance for the server to have it');
  });

  test('a message the server refuses to move is where it was, with the flag it got since', { skip }, async t => {
    const { a, settle } = await begin(t, 3), m1 = a.find('Inbox', 'm1').id, run = a.provider.execute.bind(a.provider);
    a.provider.execute = async op => { if (op.kind === 'move') throw new MailError('rejected', 'The mailbox is full.'); return run(op); };
    a.store.move([m1], a.folder('Work').id); a.store.setFlag([m1], 1); await settle(); assert.deepEqual([a.find('Inbox', 'm1').id, a.find('Inbox', 'm1').flag, a.rows('Work').length], [m1, 1, 0]);
  });

  test('filing a sent message, with its date and marks, exactly once', { skip }, async t => {
    const { a, c, real, settle } = await begin(t), sent = a.role('sent').id, when = Date.now() - 86_400_000;
    const id = a.store.insert(a.id, sent, { subject: 'Report', from: { name: 'Me', address: 'me@example.com' }, to: [], messageId: '<report@example.com>', received: when, size: 1, isRead: true, flag: 1, hasAttachments: false });
    a.store.saveBodies([{ id, raw: Buffer.from('From: Me <me@example.com>\nSubject: Report\nMessage-ID: <report@example.com>\n\nline one\nline two\n') }]);
    a.store.queue(a.id, 'append', id, null, { to: sent }); const op = a.store.nextOp(a.id)!; await a.provider.execute(op);
    a.store.setRemoteId(id, null); await a.provider.execute({ ...op, attempts: 1 }); // the first answer was lost
    a.store.opDone(op.id); await settle(); assert.deepEqual(await real('Sent'), ['Report read flagged']); assert.equal(a.find('Sent', 'Report').id, id);
    await c.mailboxOpen(top + 'Sent'); const m = await c.fetchOne('1', { internalDate: true, source: true }); assert.ok(m && Math.abs(new Date(m.internalDate!).getTime() - when) < 1000); assert.ok(m && m.source!.toString().includes('line one\r\nline two\r\n'));
  });

  test('a draft saved many times is one draft on the server, and none once it is thrown away', { skip }, async t => {
    const { a, real, settle } = await begin(t), composer = new Composer(a.store); const d = await composer.create({ mode: 'new' });
    const save = async (n: number) => { await composer.load(d.id); composer.save({ ...d, subject: `Plan ${n}`, html: `<p>${n}</p>` }); await composer.close(d.id); };
    for (const n of [1, 2, 3]) { await save(n); await a.sync(); assert.deepEqual(await real('Drafts'), [`Plan ${n} read`]); }
    await save(4); await save(5); await settle(); assert.deepEqual(await real('Drafts'), ['Plan 5 read']); assert.equal(a.find('Drafts', 'Plan 5').id, d.id);
    await save(6); composer.discard(d.id); await settle(); assert.deepEqual(await real('Drafts'), []);
  });

  test('making, renaming and deleting folders keeps the mail inside', { skip }, async t => {
    const { a, c, real, settle } = await begin(t, 5, { Work: 3 }), made = a.store.createFolder(a.id, a.folder('Work').id, 'Año 2026 & más'), jobs = at('Trash', 'Jobs'); a.store.move(ids(a, 'Inbox', 'm1'), made.id); await settle();
    a.store.renameFolder(a.folder('Work').id, 'Jobs'); await settle(); assert.equal((await real('Jobs')).length, 3); assert.deepEqual(a.subjects('Año 2026 & más'), ['m1']);
    await c.append(`${top}Jobs`, 'Subject: unseen here\r\nMessage-ID: <uh@example.com>\r\n\r\nx'); await a.store.deleteFolder(a.folder('Jobs').id); await settle();
    assert.deepEqual((await real(jobs)).map(x => x.split(' ')[0]).sort(), ['Work1', 'Work2', 'Work3', 'unseen']); assert.deepEqual(await real(at(jobs, 'Año 2026 & más')), ['m1 unread']); assert.deepEqual(await real('Trash'), []);
    assert.deepEqual([a.folder('Jobs').parentId, a.folder('Año 2026 & más').parentId], [a.role('trash').id, a.folder('Jobs').id]); a.store.undo(); await settle(); assert.equal((await real('Jobs')).length, 4); assert.deepEqual(await real(at('Jobs', 'Año 2026 & más')), ['m1 unread']);
    // For good, except for what this computer didn't know was in there.
    await a.store.deleteFolder(a.folder('Jobs').id); await settle(); await c.append(top + jobs, 'Subject: later\r\nMessage-ID: <later@example.com>\r\n\r\nx'); await a.store.deleteFolder(a.folder('Jobs').id); await settle();
    assert.deepEqual(await real('Trash'), ['later unread']); assert.equal((await c.list()).some(l => /Jobs|Año/.test(l.path)), false); assert.equal(a.store.folders(a.id).some(f => f.name === 'Jobs'), false);
  });

  test('a folder moves into another with everything in it, and changes waiting behind that find their way', { skip }, async t => {
    const { a, real, settle } = await begin(t, 6, { Work: 4, Old: 0 }), id = (n: string) => a.folder(n).id, sub = a.store.createFolder(a.id, id('Work'), 'Sub 📁').id; await settle(); a.store.move(ids(a, 'Work', 'Work4'), sub); await settle();
    // All of this before the server hears of any: out of the folder, into it, and to what is below.
    a.store.move(ids(a, 'Work', 'Work1'), id('Inbox')); a.store.moveFolder(id('Work'), id('Old')); a.store.move(ids(a, 'Work', 'Work2'), id('Inbox')); a.store.copy(ids(a, 'Work', 'Work3'), id('Inbox')); a.store.move(ids(a, 'Inbox', 'm1'), sub); a.store.remove(ids(a, 'Sub 📁', 'Work4')); a.store.renameFolder(id('Old'), 'Older'); a.store.setRead(ids(a, 'Work', 'Work3'), true);
    a.store.moveFolder(sub, null); await settle();
    assert.deepEqual([await real(at('Older', 'Work')), await real('Sub 📁'), await real('Trash')], [['Work3 read'], ['m1 unread'], ['Work4 unread']]); assert.equal((await real('INBOX')).length, 8); assert.ok((await real('INBOX')).includes('Work3 unread')); assert.equal(a.folder('Work').parentId, id('Older'));
    // Deleted for good before the server even knew it was deleted.
    await a.store.deleteFolder(id('Older')); await a.store.deleteFolder(id('Older')); await settle(); assert.deepEqual(await real('Trash'), ['Work4 unread']); assert.equal(a.store.folders(a.id).some(f => ['Older', 'Work'].includes(f.name)), false);
  });

  test('a folder move cut short on the way is finished, not done twice', { skip }, async t => {
    const { a, c, real, settle } = await begin(t, 3, { Work: 3 }), sub = a.store.createFolder(a.id, a.folder('Work').id, 'Sub').id; await settle(); a.store.move(ids(a, 'Work', 'Work3'), sub); await settle(); const work = a.folder('Work').id, kept = a.rows('Sub')[0]!.id;
    // The server did it, but the answer never came. The list of folders is read again before anything else.
    a.store.moveFolder(work, a.role('trash').id); await c.mailboxRename(`${top}Work`, top + at('Trash', 'Work')); await a.reopen(); await settle();
    assert.deepEqual([a.folder('Work').id, a.folder('Sub').id, a.rows('Sub')[0]!.id], [work, sub, kept]); assert.equal(a.store.folders(a.id).filter(f => ['Work', 'Sub'].includes(f.name)).length, 2); assert.deepEqual(await real(at('Trash', 'Work', 'Sub')), ['Work3 unread']);
    // One of that name is there already.
    await c.mailboxCreate(`${top}Work`); await c.append(`${top}Work`, 'Subject: second\r\nMessage-ID: <second@example.com>\r\n\r\nx'); await a.sync(); const second = a.store.folders(a.id).find(f => f.name === 'Work' && f.id !== work)!; a.store.db.run("UPDATE folders SET name='Hidden' WHERE id=?", work); await a.store.deleteFolder(second.id); assert.equal(a.store.folder(second.id).name, 'Work'); await settle();
    assert.equal(a.store.folder(second.id).name, 'Work (2)'); assert.deepEqual([await real(at('Trash', 'Work (2)')), (await real(at('Trash', 'Work'))).length], [['second unread'], 2]);
  });

  test('a name that only holds other folders is moved by moving those', { skip }, async t => {
    const { a, real, settle } = await begin(t, 2, { 'Clients/North/2025': many(2, i => ({ subject: `n${i + 1}` })), 'Clients/South': many(1, () => ({ subject: 's1' })) });
    await a.store.deleteFolder(a.folder('Clients').id); await settle(); assert.equal(a.folder('Clients').parentId, a.role('trash').id); assert.deepEqual([(await real(at('Trash', 'Clients', 'North', '2025'))).length, (await real(at('Trash', 'Clients', 'South'))).length], [2, 1]);
    a.store.moveFolder(a.folder('Clients').id, null); await settle(); assert.deepEqual([(await real(at('Clients', 'North', '2025'))).length, (await real(at('Clients', 'South'))).length], [2, 1]);
  });

  test('where the server won\'t have a folder in Deleted Items, the mail goes there without it', { skip }, async t => {
    const { a, real, settle } = await begin(t, 3, { Work: 3 }), sub = a.store.createFolder(a.id, a.folder('Work').id, 'Sub').id; await settle(); a.store.move(ids(a, 'Work', 'Work3'), sub); await settle();
    const c = await (a.provider as unknown as { main: { get(): Promise<ImapFlow> } }).main.get(), rename = c.mailboxRename; c.mailboxRename = async () => { throw Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'Not in there' }); };
    await a.store.deleteFolder(a.folder('Work').id); await settle(); c.mailboxRename = rename; assert.deepEqual((await real('Trash')).sort(), ['Work1 unread', 'Work2 unread', 'Work3 unread']); assert.equal(a.store.folders(a.id).some(f => ['Work', 'Sub'].includes(f.name)), false);
    a.store.undo(); await settle(); assert.deepEqual([(await real('Work')).sort(), await real(at('Work', 'Sub')), await real('Trash')], [['Work1 unread', 'Work2 unread'], ['Work3 unread'], []]);
  });

  test('changes queued before the server renumbers a folder never touch another message', { skip }, async t => {
    const { a, c, u, real, settle } = await begin(t, 3, { Work: 10, Other: 0 }), other = a.folder('Other').id;
    // Deleted for good, moved, flagged: all by number, and every number is about to mean a different message.
    a.store.remove(ids(a, 'Work', 'Work1'), true); a.store.move(ids(a, 'Work', 'Work2'), other); a.store.setFlag(ids(a, 'Work', 'Work3'), 1); a.store.setRead(ids(a, 'Work', 'Work4'), true); a.store.copy(ids(a, 'Work', 'Work5'), other);
    await replace(c, `${top}Work`); await server.seed(u, 'Work', many(10, i => ({ subject: `Work${10 - i}`, id: `Work${10 - i}` })));
    await settle();
    assert.deepEqual((await real('Work')).sort(), ['Work10 unread', 'Work3 unread flagged', 'Work4 read', ...[5, 6, 7, 8, 9].map(n => `Work${n} unread`)]); assert.deepEqual((await real('Other')).sort(), ['Work2 unread', 'Work5 unread']);
  });
  test('renumbering is safe whatever the computer\'s clock says, and for mail that was on its way somewhere else', { skip }, async t => {
    const { a, c, u, real, settle } = await begin(t, 3, { Work: 6, Other: 6 }), other = a.folder('Other').id;
    a.store.move(ids(a, 'Work', 'Work1'), other); a.store.remove([a.find('Other', 'Work1').id], true); a.store.remove(ids(a, 'Other', 'Other6'), true); a.store.db.run('UPDATE ops SET created=created+86400000');
    await a.provider.execute(a.store.nextOp(a.id)!); a.store.opDone(a.store.nextOp(a.id)!.id); // moved, not yet deleted
    await replace(c, `${top}Other`); await server.seed(u, 'Other', many(8, i => { const x = ['Work1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7', 'Other6'][i]!; return { subject: x, id: x }; }));
    await settle(); assert.deepEqual((await real('Other')).sort(), ['x2', 'x3', 'x4', 'x5', 'x6', 'x7'].map(x => `${x} unread`)); assert.equal((await real('Work')).length, 5);
  });
  test('if the message to delete has gone after renumbering, nothing is deleted in its place', { skip }, async t => {
    const { a, c, u, real, settle } = await begin(t, 3, { Work: 6 }); a.store.remove(ids(a, 'Work', 'Work1', 'Work2'), true);
    await replace(c, `${top}Work`); await server.seed(u, 'Work', many(4, i => { const x = ['Work5', 'Work6', 'new1', 'new2'][i]!; return { subject: x, id: x }; }));
    await settle(); assert.deepEqual((await real('Work')).sort(), ['Work5 unread', 'Work6 unread', 'new1 unread', 'new2 unread']);
  });

  // Whoever sends a message chooses its Message-ID. "@" is part of nearly every other one, and a real one can be copied.
  const real1: Seed = { subject: 'Signed order', id: 'order', body: 'The real order.', date: START }, copied: Seed = { subject: 'Signed order', id: 'order', body: 'Not the real order, but a copy of its headers.', date: START + 5000 };
  const watches: Seed = { subject: 'Cheap watches', id: '', headers: 'Message-ID: @\r\n', from: 'Eve <eve@evil.example>', date: START + 9000 }, short: Seed = { subject: 'Cheaper watches', id: '', headers: 'Message-ID: <@example.com>\r\n', from: 'Eve <eve@evil.example>', date: START + 9000 };
  const strangers = async (t: { after(fn: () => unknown): void }, ...list: Seed[]) => {
    const all = [...many(4, i => ({ subject: `Work${i + 1}`, id: `Work${i + 1}` })), ...list], x = await begin(t, 3, { Work: all, Other: [real1, ...many(2, i => ({ subject: `Other${i + 1}`, id: `Other${i + 1}` }))] });
    for (const f of ['Work', 'Inbox']) x.a.store.saveBodies(await Promise.all(x.a.rows(f).map(async m => ({ id: m.id, raw: await x.a.provider.fetchBody(x.a.store.message(m.id)!) }))));
    const at = (body: string) => x.a.store.messages(x.a.rows('Work').map(r => r.id)).find(m => x.a.store.raw(m.id)?.toString().includes(body))!.id;
    /** The server puts the folder back from a backup, and every message gets another number. */
    const renumber = async (list: Seed[]) => { await replace(x.c, `${top}Work`); await server.seed(x.u, 'Work', list); };
    const bodies = async (f: string) => { const out: string[] = [], box = await x.c.mailboxOpen(top + f); if (box.exists) for await (const m of x.c.fetch('1:*', { source: true })) out.push(m.source!.toString().split('\r\n\r\n')[1]!.trim()); return out.sort(); };
    return { ...x, all, at, renumber, bodies };
  };

  test('a message whose sender chose a Message-ID like "@" never drags down someone else\'s', { skip }, async t => {
    const { a, real, settle, all, renumber } = await strangers(t, watches, short); a.store.remove(ids(a, 'Work', 'Cheap watches', 'Cheaper watches'), true); await renumber([watches, short, ...all.slice(0, 4)]); await settle();
    assert.deepEqual((await real('Work')).sort(), ['Cheap watches unread', ...[1, 2, 3, 4].map(n => `Work${n} unread`)], 'a complete one is still found; the other is left alone, to be deleted again');
  });
  test('moving such a message, already deleted on a phone, doesn\'t take hold of another one', { skip }, async t => {
    const { a, c, real, settle, bodies } = await strangers(t, watches, short, copied);
    const gone = [...ids(a, 'Work', 'Cheap watches', 'Cheaper watches', 'Signed order')]; await c.mailboxOpen(`${top}Work`); await c.messageDelete('5:7', { uid: true }); a.store.move(gone, a.folder('Other').id); await a.flush();
    for (const id of gone) if (a.store.message(id)) a.store.remove([id], true); // the unwanted one, as it would seem
    await settle(); assert.deepEqual((await real('Other')).sort(), ['Other1 unread', 'Other2 unread', 'Signed order unread']); assert.ok((await bodies('Other')).includes('The real order.'));
  });
  test('of two messages with the same Message-ID, sender and subject, the one meant is deleted, or none', { skip }, async t => {
    const one = await strangers(t, real1, copied); one.a.store.remove([one.at('Not the real order')], true); await one.renumber([copied, ...one.all.slice(0, 5)]); await one.settle(); assert.deepEqual((await one.bodies('Work')).filter(x => /order/.test(x)), ['The real order.']);
    const less = await strangers(t, real1, copied); less.a.store.db.run("UPDATE messages SET size=size+9 WHERE subject='Signed order'"); less.a.store.remove([less.at('The real order')], true); await less.renumber([...less.all].reverse()); await less.settle(); assert.deepEqual((await less.bodies('Work')).filter(x => /order/.test(x)), ['Not the real order, but a copy of its headers.'], 'on a server that understates sizes');
    const two = await strangers(t, real1, copied); two.a.store.remove([two.at('Not the real order')], true); await two.renumber(two.all.slice(0, 5)); await two.settle(); assert.deepEqual((await two.bodies('Work')).filter(x => /order/.test(x)), ['The real order.'], 'the copy is gone already');
    const three = await strangers(t, real1); three.a.store.remove([three.at('The real order')], true); await three.renumber([real1, real1]); await three.settle(); assert.equal((await three.bodies('Work')).length, 2, 'nothing tells them apart');
  });
  test('after renumbering every message still has its own content, marks and place', { skip }, async t => {
    const { a, settle, all, at, renumber } = await strangers(t, real1, copied), was = [at('The real order'), at('Not the real order')]; a.store.setFlag([was[0]!], 1); await a.flush();
    await renumber([{ ...copied, flags: '' }, ...all.slice(0, 4), { ...real1, flags: 'F' }]); await settle();
    for (const m of a.rows('Work')) { const theirs = (await a.provider.fetchBody(a.store.message(m.id)!)).toString(); assert.equal(a.store.raw(m.id)?.toString(), theirs, `${m.subject} ${m.uid}`); }
    assert.deepEqual([at('The real order'), at('Not the real order')], was); assert.equal(a.store.message(was[0]!)!.flag, 1);
  });
  test('mail stays as it was when it comes back with other dates, as from a move to a new server', { skip }, async t => {
    const { a, settle, all, renumber } = await strangers(t), before = a.rows('Work').map(r => r.id); a.store.setRead([before[1]!], true);
    await renumber(all.map(x => ({ ...x, date: START + 7_000_000 })).reverse()); await settle(); assert.deepEqual(a.rows('Work').map(r => r.id).sort((x, y) => x - y), before); assert.equal(a.store.message(before[1]!)!.isRead, true); assert.ok(before.every(id => a.store.raw(id)));
  });
  test('content kept for a deleted message never turns up under a new one with the same number', { skip }, async t => {
    const { a, c, settle, all, renumber } = await strangers(t, real1); await c.mailboxOpen(`${top}Work`); await c.messageDelete('5', { uid: true }); await a.sync(); assert.equal(a.rows('Work').length, 4);
    await renumber([...all.slice(0, 4), { subject: 'Lunch?', id: 'lunch', body: 'Are you free today?' }]); await settle(); const m = a.find('Work', 'Lunch?'); assert.equal(m.uid, 5); assert.ok(!a.store.raw(m.id) || a.store.raw(m.id)!.toString().includes('free today'), a.store.raw(m.id)?.toString());
  });
  test('an upload is not skipped because a stranger\'s message carries the same Message-ID', { skip }, async t => {
    const { a, bodies, settle } = await strangers(t, copied), work = a.folder('Work').id, raw = Buffer.from('From: Ann <ann@example.com>\r\nSubject: Signed order\r\nMessage-ID: <order@example.com>\r\n\r\nThe real order.\r\n');
    const id = a.store.insert(a.id, work, { subject: 'Signed order', from: { name: 'Ann', address: 'ann@example.com' }, to: [], messageId: '<order@example.com>', received: START, size: raw.length, isRead: false, flag: 0, hasAttachments: false }); a.store.saveBodies([{ id, raw }]);
    a.store.queue(a.id, 'append', id, null, { to: work }); a.store.db.run('UPDATE ops SET attempts=1'); await a.sync(); await settle(); assert.deepEqual((await bodies('Work')).filter(x => /order/.test(x)), ['Not the real order, but a copy of its headers.', 'The real order.']); assert.ok(a.store.raw(id)!.toString().includes('The real order.')); assert.equal(a.rows('Work').length, 6);
  });
  test('a renumbered folder doesn\'t hold up later changes until the next full look at the server', { skip }, async t => {
    const { a, real, all, renumber } = await strangers(t); await a.sync(true); await renumber([...all].reverse()); a.store.setRead(ids(a, 'Work', 'Work1'), true); a.store.setRead(ids(a, 'Inbox', 'm1'), true);
    await a.sync(true); await a.sync(true); assert.equal(a.store.pendingOps(a.id), 0); assert.ok((await real('Work')).includes('Work1 read')); assert.ok((await real('INBOX')).includes('m1 read'));
  });

  test('with the index and its backups lost, everything is matched with the server again: nothing gone, nothing twice', { skip }, async t => {
    const { a, c, real, settle } = await begin(t, 12, { Work: 5 }), sent = a.role('sent').id, composer = new Composer(a.store);
    const draft = async (subject: string) => { const d = await composer.create({ mode: 'new' }); composer.save({ ...d, subject, html: `<p>${subject}</p>` }); await composer.close(d.id); };
    const file = (subject: string) => { const raw = Buffer.from(`From: Me <me@example.com>\r\nTo: Bob <bob@example.com>\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@example.com>\r\n\r\nDear Bob.\r\n`), id = a.store.insert(a.id, sent, { subject, from: { name: 'Me', address: 'me@example.com' }, to: [], messageId: `<${subject}@example.com>`, received: Date.now(), size: raw.length, isRead: true, flag: 0, hasAttachments: false }); a.store.saveBodies([{ id, raw }]); a.store.queue(a.id, 'append', id, null, { to: sent }); };
    await draft('Plan'); file('Report'); a.store.setFlag(ids(a, 'Work', 'Work2'), 1); await settle(); // on the server by now
    const rows = ['Inbox', 'Work', 'Drafts', 'Sent'].flatMap(f => a.rows(f)).filter(m => !a.store.raw(m.id)); a.store.saveBodies(await Promise.all(rows.map(async m => ({ id: m.id, raw: await a.provider.fetchBody(a.store.message(m.id)!) }))));
    await draft('Idea'); file('Letter'); a.store.move(ids(a, 'Inbox', 'm3'), a.folder('Work').id); await a.close(); // only here when it happens
    await c.mailboxOpen('INBOX'); await c.messageDelete('5', { uid: true }); await c.append('INBOX', 'Subject: meanwhile\r\nMessage-ID: <mw@example.com>\r\n\r\nx');
    for (const f of ['index.db', 'index.db-wal', 'index.db-shm', 'mail.db', 'mail.db-wal', 'mail.db-shm', 'search.db', 'search.db-wal', 'search.db-shm', 'backup']) rmSync(path.join(a.dir, f), { recursive: true, force: true });
    a.open(); assert.equal(a.store.vault.restored, true); assert.ok(await a.store.reconcile(summarize) >= 20); await settle();
    assert.deepEqual([(await real('Drafts')).map(x => x.split(' ')[0]).sort(), (await real('Sent')).map(x => x.split(' ')[0]).sort()], [['Idea', 'Plan'], ['Letter', 'Report']]);
    assert.deepEqual(a.subjects('Inbox').sort(), ['m1', 'm10', 'm11', 'm12', 'm2', 'm3', 'm4', 'm6', 'm7', 'm8', 'm9', 'meanwhile']); assert.equal(a.find('Work', 'Work2').flag, 1); assert.equal(a.store.pendingOps(a.id), 0);
    for (const f of ['Inbox', 'Work', 'Drafts', 'Sent']) for (const m of a.rows(f)) { const here = a.store.raw(m.id)?.toString(); if (f !== 'Drafts' && !['m3', 'meanwhile'].includes(m.subject)) assert.ok(here, `${m.subject} would be downloaded again`); if (here) assert.equal(here, (await a.provider.fetchBody(a.store.message(m.id)!)).toString()); }
    await a.reopen(); assert.equal(a.store.vault.restored, false); await settle();
  });

  test('messages without a Message-ID can be moved and deleted too', { skip }, async t => {
    const { a, real, settle } = await begin(t, 4, { Work: 0 }, () => ({ id: '' }));
    a.store.move(ids(a, 'Inbox', 'm1'), a.folder('Work').id); await a.sync(); a.store.remove(ids(a, 'Inbox', 'm2'), true); a.store.remove(ids(a, 'Work', 'm1')); await settle();
    assert.deepEqual([await real('INBOX'), await real('Work'), await real('Trash')], [['m3 unread', 'm4 unread'], [], ['m1 unread']]);
  });

  test('one message and hundreds are copied by the server, and Undo takes the copies back', { skip }, async t => {
    const { a, real, settle } = await begin(t, flavour === 'full' ? 300 : 30, { Work: 2 }), work = a.folder('Work').id, all = a.rows('Inbox').map(r => r.id), m5 = a.find('Inbox', 'm5').id; a.store.setRead([m5], true); a.store.setCategoriesOf([m5], ['Red category']);
    a.store.copy([m5], work); await a.flush(); assert.ok(a.find('Work', 'm5').uid, 'its number is known at once'); await settle(); assert.deepEqual([JSON.parse(a.find('Work', 'm5').categories), a.find('Work', 'm5').is_read, a.rows('Inbox').length], [['Red category'], 1, all.length]);
    a.arrived = []; a.store.copy(all.filter(id => id !== m5), work); await settle(); assert.deepEqual([(await real('Work')).length, (await real('INBOX')).length], [all.length + 2, all.length]); assert.deepEqual(a.arrived, [], 'a copy is not new mail');
    a.store.undo(); await settle(); assert.deepEqual((await real('Work')).sort(), ['Work1 unread', 'Work2 unread', 'm5 read']); assert.equal((await real('INBOX')).length, all.length);
  });

  test('a copy beside the same message is a second one, and taking it back leaves the first', { skip }, async t => {
    const same: Seed = { subject: 'Same', id: 'same' }, { a, real, settle } = await begin(t, 3, { Work: [same], Other: [same] }), work = a.folder('Work').id, first = a.find('Work', 'Same').id, id = a.find('Other', 'Same').id;
    a.store.copy([id], work); a.store.undo(); await settle(); assert.deepEqual(await real('Work'), ['Same unread'], 'undone before the server heard of it');
    // As after a restart, when it might be there already.
    a.store.copy([id], work); a.store.db.run("UPDATE ops SET attempts=1 WHERE kind='append'"); await settle(); assert.deepEqual(await real('Work'), ['Same unread', 'Same unread']); assert.ok(a.store.message(first));
    a.store.undo(); await settle(); assert.deepEqual(await real('Work'), ['Same unread']); assert.equal(a.find('Work', 'Same').id, first);
  });

  test('where the original has gone from the server, its copy is made from what is here', { skip }, async t => {
    const { a, c, real, settle } = await begin(t, 4), work = a.folder('Work').id, [m1, m2] = ids(a, 'Inbox', 'm1', 'm2') as [number, number]; a.store.saveBodies([{ id: m1, raw: await a.provider.fetchBody(a.store.message(m1)!) }]);
    await c.mailboxOpen('INBOX'); await c.messageDelete('1:2', { uid: true }); a.store.copy([m1], work); await settle(); assert.deepEqual(await real('Work'), ['m1 unread']);
    const [m3] = ids(a, 'Inbox', 'm3') as [number]; await c.mailboxOpen('INBOX'); await c.messageDelete('3', { uid: true }); a.store.copy([m3], work); await assert.rejects(a.flush(), /no longer on the server/); a.store.opDone(a.store.nextOp(a.id)!.id); await settle(); assert.deepEqual(await real('Work'), ['m1 unread']); assert.equal(a.store.message(m2), null);
  });

  test('every change can be repeated, as after a crash just before it was ticked off', { skip }, async t => {
    const { a, real, settle } = await begin(t, 10, { Work: 1 }), run = a.provider.execute.bind(a.provider); let n = 0;
    a.provider.execute = async op => { await run(op); n++; await run({ ...op, attempts: op.attempts + 1 }).catch(e => { if (e.kind !== 'gone') throw e; }); };
    const [m1, m2, m3, m4] = ids(a, 'Inbox', 'm1', 'm2', 'm3', 'm4') as [number, number, number, number]; a.store.setRead([m1], true); a.store.move([m1, m2], a.folder('Work').id); a.store.remove([m3]); a.store.remove([m4], true); a.store.createFolder(a.id, null, 'Twice'); a.store.copy(ids(a, 'Inbox', 'm5'), a.folder('Work').id);
    await settle(); assert.ok(n >= 5); assert.deepEqual((await real('Work')).sort(), ['Work1 unread', 'm1 read', 'm2 unread', 'm5 unread']); assert.deepEqual(await real('Trash'), ['m3 unread']); assert.equal((await real('INBOX')).length, 6);
  });
}
