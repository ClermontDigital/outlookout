import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MailError } from '../../src/engine/provider.ts';
import { connect } from '../support/graph-server.ts';

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d+Z/, 'Z');
const kind = (k: string) => (e: unknown) => e instanceof MailError && e.kind === k;
const DELTA = /GET .*\/messages\/delta/;

test('first download: every folder, newest mail first, nothing announced as new', async t => {
  const c = await connect(t), { server } = c;
  const work = server.addFolder('Work'), deep = server.addFolder('2027', server.addFolder('Clients', work.id).id);
  server.addFolder('Hidden', null, { hidden: true }); server.addFolder('Unread anywhere', null, { search: true });
  for (let i = 0; i < 25; i++) server.addFolder(`Extra ${i}`, work.id);
  for (let i = 0; i < 230; i++) server.add('inbox', { receivedDateTime: ago(i + 1), subject: `Inbox ${i}` });
  const k = server.add(deep.id, { isRead: true, flag: { flagStatus: 'flagged' }, importance: 'high', categories: ['Red category'], hasAttachments: true, bodyPreview: 'Line one\r\nline two', ccRecipients: [{ emailAddress: { name: 'Cc', address: 'cc@x.co' } }], receivedDateTime: ago(5) });
  server.messages.get(k)!.ext.set('Integer 0x1081', '103');
  await c.sync();
  const names = c.store.folders(c.account).filter(f => f.remoteId).map(f => f.name);
  assert.equal(names.filter(n => n.startsWith('Extra')).length, 25);
  for (const n of ['Hidden', 'Unread anywhere', 'Outbox', 'Sync Issues', 'Search Folders']) assert.ok(!names.includes(n), n);
  assert.deepEqual(['inbox', 'drafts', 'sent', 'trash', 'junk', 'archive'].map(r => c.folder(r).name), ['Inbox', 'Drafts', 'Sent Items', 'Deleted Items', 'Junk Email', 'Archive']);
  assert.deepEqual(c.store.folderPath(c.folder('2027').id), ['Work', 'Clients', '2027']);
  assert.deepEqual([c.in('inbox').length, c.in('inbox')[0]!.subject, c.in('inbox').at(-1)!.subject], [230, 'Inbox 0', 'Inbox 229']);
  const m = c.msg(k)!;
  assert.deepEqual([m.isRead, m.flag, m.importance, m.categories, m.hasAttachments, m.preview, m.size, m.isAnswered, m.fromAddr, m.messageId], [true, 1, 2, ['Red category'], true, 'Line one line two', 4321, true, 'ann@fabrikam.com', `<${k}@fabrikam.com>`]);
  assert.equal(c.store.recipients(m.id).cc[0]!.address, 'cc@x.co');
  assert.ok(c.arrived.length > 0 && c.arrived.every(a => a.first));
  assert.ok(c.store.folders(c.account).filter(f => f.remoteId).every(f => f.complete));
  assert.ok(server.peak <= 4, `${server.peak} requests at once`);
  assert.ok(server.requests.every(r => /IdType="ImmutableId"/.test(r.headers.prefer ?? '')), 'every request asks for lasting ids');
  assert.match(server.seen(DELTA)[0]!.path, /orderby=receivedDateTime/);
});

test('looking again fetches nothing twice and leaves quiet folders alone', async t => {
  const c = await connect(t), { server } = c;
  for (let i = 0; i < 20; i++) server.add(server.addFolder(`F${i}`).id);
  server.add('inbox');
  await c.sync();
  const before = c.store.stats();
  for (let i = 0; i < 3; i++) { server.requests = []; c.arrived = []; await c.sync(); assert.equal(server.seen(DELTA).length, 2, 'the Inbox and Drafts'); assert.deepEqual(c.arrived, []); }
  assert.deepEqual(c.store.stats(), before);
  server.requests = []; await c.sync(true); assert.equal(server.requests.length, 2);
  const k = server.add('F7'), n = server.add('inbox');
  server.requests = []; await c.sync();
  assert.equal(server.seen(DELTA).length, 3);
  assert.deepEqual(c.arrived.map(a => [a.folder, a.first, a.ids]), [['Inbox', false, [c.msg(n)!.id]], ['F7', false, [c.msg(k)!.id]]]);
});

test('closed part way through: carries on from the same page, with no duplicates', async t => {
  const c = await connect(t), { server } = c;
  for (let i = 0; i < 950; i++) server.add('inbox', { receivedDateTime: ago(i) });
  c.stopIn = 4;
  await assert.rejects(c.sync(), kind('offline'));
  const had = c.in('inbox').length, asked = server.seen(DELTA).length;
  assert.ok(had >= 300 && had < 950, `${had}`);
  assert.equal(c.in('inbox')[0]!.id, c.msg('k10')!.id, 'the newest came first');
  const gone = [...server.messages.keys()][900]!, late = server.add('inbox');
  server.remove(gone);
  c.reopen(); await c.sync();
  assert.ok(server.seen(DELTA).length - asked <= 9 + 6, 'did not start again'); // the other six folders are read once each
  await c.sync(true); // what changed during the first round is reported in the next
  assert.equal(c.in('inbox').length, 950); assert.ok(c.msg(late)); assert.equal(c.msg(gone), null);
  assert.equal(new Set(c.in('inbox').map(m => m.id)).size, 950);
});

test('repeated and empty pages, which Microsoft warns about, change nothing', async t => {
  const c = await connect(t), { server } = c; server.untidy = true;
  for (let i = 0; i < 350; i++) server.add('inbox', { receivedDateTime: ago(i) });
  await c.sync(); assert.equal(c.in('inbox').length, 350);
  for (let i = 0; i < 150; i++) server.add('inbox');
  c.arrived = []; await c.sync(true);
  assert.equal(c.in('inbox').length, 500); assert.equal(c.arrived.flatMap(a => a.ids).length, 150);
});

test('mail moved elsewhere keeps its content and is not announced again', async t => {
  const c = await connect(t), { server } = c, k = server.add('inbox'); server.addFolder('Kept');
  await c.sync(); const raw = await c.body(k);
  c.arrived = []; server.requests = [];
  server.move(k, 'Kept'); await c.sync();
  const m = c.msg(k)!;
  assert.deepEqual([m.folderId, m.bodyState, c.in('inbox').length], [c.folder('Kept').id, 1, 0]);
  assert.deepEqual(c.store.raw(m.id), raw); assert.deepEqual(c.arrived, []);
  assert.equal(server.seen(/\$value/).length, 0);
  // Found in its new folder before the old one is looked at.
  server.move(k, 'inbox'); await c.sync(true);
  assert.deepEqual([c.msg(k)!.folderId, c.msg(k)!.bodyState], [c.folder('inbox').id, 1]);
  await c.sync(); assert.equal(c.store.stats().messages, 1);
});

test('read and flag changes made elsewhere arrive, even when only the change is mentioned', async t => {
  const c = await connect(t), { server } = c, k = server.add('inbox', { subject: 'Same', categories: ['A'] });
  await c.sync(); const id = c.msg(k)!.id;
  server.change(k, { isRead: true }); server.change(k, { flag: { flagStatus: 'complete' } });
  await c.sync(true);
  const m = c.msg(k)!;
  assert.deepEqual([m.id, m.isRead, m.flag, m.subject, m.categories], [id, true, 2, 'Same', ['A']]);
  server.change(k, { subject: 'New subject' }); await c.sync(true); await c.sync(true);
  assert.equal(c.msg(k)!.subject, 'New subject');
});

test('changed here and there at once: ours wins, theirs is not lost', async t => {
  const c = await connect(t), { server } = c, k = server.add('inbox');
  await c.sync();
  c.store.setFlag([c.msg(k)!.id], 1);
  server.change(k, { flag: { flagStatus: 'complete' }, categories: ['Blue'] });
  c.store.opRetry(c.store.nextOp(c.account)!.id, 'busy', 60_000);
  await c.sync(true); // ours is still waiting to go
  assert.deepEqual([c.msg(k)!.flag, c.msg(k)!.categories], [1, []]);
  c.store.db.run('UPDATE ops SET next_at=0');
  await c.sync(true);
  assert.deepEqual([c.msg(k)!.flag, c.msg(k)!.categories], [1, ['Blue']]);
  assert.equal(server.messages.get(k)!.props.flag.flagStatus, 'flagged');
});

test('Microsoft says which messages belong together, whatever their subject and ids', async t => {
  const c = await connect(t), { server } = c, talk = { conversationId: 'AAQkAD-talk=' };
  const first = server.add('inbox', { ...talk, subject: 'Plans', receivedDateTime: ago(30) }), mine = server.add('sentitems', { ...talk, subject: 'Something else now', receivedDateTime: ago(20) }), other = server.add('inbox', { subject: 'Plans', receivedDateTime: ago(10) });
  await c.sync();
  const rows = () => c.store.page({ folder: c.folder('inbox').id, filter: 'all', sort: 'date', desc: true, conversations: true, others: true }, 0, 10).map(m => [m.id, m.conversation?.ids, m.conversation?.others]), id = (k: string) => c.msg(k)!.id;
  assert.deepEqual(rows(), [[id(other), undefined, undefined], [id(first), undefined, undefined]], 'nobody has asked for conversations yet'); c.store.setSettings({ conversations: true }); while (c.store.gather());
  assert.deepEqual(rows(), [[id(other), undefined, undefined], [id(first), [id(first)], 1]], 'but what Microsoft said is still known');
  const answer = server.add('inbox', { ...talk, subject: 'RE: Plans' }); await c.sync();
  assert.deepEqual(rows(), [[id(answer), [id(answer), id(first)], 1], [id(other), undefined, undefined]]); assert.ok(c.msg(mine));
});

test('the days of a follow-up go to Microsoft 365 and come from it, whatever time zone the mailbox is in', async t => {
  const c = await connect(t), { server } = c, k = server.add('inbox'), other = server.add('inbox'), local = (n: number) => new Date(2027, 2, n).getTime();
  const has = () => { const m = c.msg(k)!; return [m.flag, m.flagStart, m.flagDue]; }, sent = () => server.messages.get(k)!.props.flag;
  await c.sync(); const id = c.msg(k)!.id;
  c.store.setFlag([id], 1); await c.sync(true); assert.deepEqual(server.seen(/PATCH/).at(-1)!.body, { flag: { flagStatus: 'flagged' } });
  c.store.setFlag([id], 1, { flagStart: local(9), flagDue: local(12) }); await c.sync(true);
  assert.deepEqual(sent(), { flagStatus: 'flagged', startDateTime: { dateTime: '2027-03-08T14:00:00.0000000', timeZone: 'UTC' }, dueDateTime: { dateTime: '2027-03-11T14:00:00.0000000', timeZone: 'UTC' } }); // midnight in Sydney
  await c.sync(true); assert.deepEqual(has(), [1, local(9), local(12)]);
  // A due day alone, which the server refuses, and then none.
  c.store.setFlag([id], 1, { flagStart: null, flagDue: local(15) }); await c.sync(true); assert.equal(sent().startDateTime.dateTime.slice(0, 10), '2027-03-14');
  c.store.setFlag([id], 1, { flagStart: null, flagDue: null }); await c.sync(true); assert.deepEqual(sent(), { flagStatus: 'flagged' }); await c.sync(true); assert.deepEqual(has(), [1, null, null]);
  assert.deepEqual(c.refused, []);
  // And what is done in Outlook.
  const utc = (d: string) => ({ dateTime: `2027-03-${d}.0000000`, timeZone: 'UTC' });
  server.change(k, { flag: { flagStatus: 'flagged', startDateTime: utc('19T00:00:00'), dueDateTime: utc('19T00:00:00') } });
  server.change(other, { flag: { flagStatus: 'flagged', startDateTime: utc('20T14:00:00'), dueDateTime: utc('21T14:00:00') } });
  await c.sync(true); assert.deepEqual([has(), c.msg(other)!.flagDue], [[1, local(19), local(19)], local(22)]);
  c.store.setFlag([id], 2); await c.sync(true); assert.deepEqual(sent(), { flagStatus: 'complete' }); await c.sync(true); assert.deepEqual(has(), [2, local(19), local(19)]);
  c.store.setFlag([id], 1); await c.sync(true); assert.equal(sent().dueDateTime.dateTime.slice(0, 10), '2027-03-18', 'opened again with the days it had');
  c.store.setFlag([id], 0); await c.sync(true); assert.deepEqual([sent(), has()], [{ flagStatus: 'notFlagged' }, [0, null, null]]);
});

test('a day of work offline is sent in order when the connection returns', async t => {
  const c = await connect(t), { server } = c, [a, b, d, e] = [1, 2, 3, 4].map(() => server.add('inbox')) as [string, string, string, string];
  server.addFolder('Old name'); const doomed = server.addFolder('Doomed'), inside = server.add('Doomed');
  await c.sync();
  server.fail(/./, 'drop', Infinity);
  const id = (k: string) => c.msg(k)!.id;
  c.store.setRead([id(a)], true); c.store.setRead([id(a)], false); c.store.setFlag([id(a)], 1); c.store.setCategoriesOf([id(a)], ['Red']);
  const made = c.store.createFolder(c.account, c.folder('inbox').id, 'Projects'), sub = c.store.createFolder(c.account, made.id, 'Alpha');
  c.store.move([id(b)], sub.id); c.store.renameFolder(c.folder('Old name').id, 'New name');
  c.store.archive([id(b)]); c.store.move([id(b)], sub.id);
  c.store.remove([id(d)]); c.store.remove([id(e)], true); c.store.setAnswered(id(a), 'answered');
  c.store.deleteFolder(c.folder('Doomed').id);
  await assert.rejects(c.sync(), kind('offline'));
  assert.ok(c.store.pendingOps(c.account) >= 14, 'nothing was dropped');
  server.faults = []; await c.sync();
  assert.equal(c.store.pendingOps(c.account), 0); assert.deepEqual(c.refused, []);
  const p = server.messages.get(a)!;
  assert.deepEqual([p.props.isRead, p.props.flag.flagStatus, p.props.categories, p.ext.get('Integer 0x1081')], [false, 'flagged', ['Red'], '102']);
  assert.deepEqual(server.in('Alpha').map(m => m.key), [b]); assert.equal(server.folder('Alpha').parent, server.folder('Projects').id); assert.equal(server.folder('Projects').parent, server.folder('inbox').id);
  assert.deepEqual(server.in('deleteditems').map(m => m.key), [d]); assert.ok(!server.messages.has(e)); assert.ok(server.folder('New name')); assert.equal(doomed.parent, server.folder('deleteditems').id); assert.deepEqual(server.in('Doomed').map(m => m.key), [inside]);
  await c.sync();
  assert.deepEqual([c.store.stats().messages, c.msg(b)!.folderId, c.msg(d)!.folderId, c.msg(a)!.flag], [4, c.folder('Alpha').id, c.folder('trash').id, 1]);
  assert.equal(c.store.folders(c.account).filter(f => ['Projects', 'Alpha', 'New name'].includes(f.name)).length, 3);
});

test('hundreds of changes travel twenty at a time, and one bad one does not spoil the rest', async t => {
  const c = await connect(t), { server } = c, keys = Array.from({ length: 65 }, () => server.add('inbox'));
  await c.sync(); server.requests = [];
  server.remove(keys[7]!);
  c.store.setRead(keys.map(k => c.msg(k)!.id), true);
  server.fail(new RegExp(`PATCH .*${keys[30]}=`), { status: 429, headers: { 'Retry-After': '0' }, body: { error: { code: 'ApplicationThrottled' } } });
  server.fail(new RegExp(`PATCH .*${keys[40]}=`), { status: 500, body: { error: { code: 'ErrorInternalServerError' } } });
  await c.sync(true);
  assert.ok(server.in('inbox').every(m => m.props.isRead)); assert.equal(c.store.pendingOps(c.account), 0);
  assert.ok(server.requests.filter(r => !r.batched).length < 15, `${server.requests.filter(r => !r.batched).length} requests`);
  await c.sync(true); await c.sync(true); assert.equal(c.msg(keys[7]!), null); assert.equal(c.in('inbox').length, 64);
});

test('slows down when told to, for exactly as long as told', async t => {
  const c = await connect(t), { server } = c; for (let i = 0; i < 150; i++) server.add('inbox');
  server.throttle(/messages\/delta/, 1); server.throttle(/mailFolders\/inbox/, 0.3); server.throttle(/calendarView/, 0.2, 2);
  const began = Date.now(); await c.sync();
  assert.ok(Date.now() - began >= 1600, `${Date.now() - began} ms`); assert.equal(server.early, 0);
  assert.equal(c.in('inbox').length, 150); assert.equal(server.faults.reduce((n, f) => n + f.times, 0), 0);
  server.throttle(/messages\/delta/, 600);
  await assert.rejects(c.sync(true), (e: MailError) => e.kind === 'retry' && e.retryAfter === 600_000);
});

test('many downloads at once: four at a time, and all of them pause when one is told to', async t => {
  const c = await connect(t), { server } = c, keys = Array.from({ length: 24 }, () => server.add('inbox'));
  await c.sync(); server.latency = 15; server.requests = [];
  const all = () => Promise.all(keys.map(k => c.provider.fetchBody(c.msg(k)!)));
  assert.equal((await all()).filter(b => /full text of/.test(b.toString())).length, 24);
  assert.equal(server.peak, 4); assert.equal(server.requests.length, 24, 'none had to be repeated');
  server.throttle(new RegExp(`${keys[5]}=.*value`), 0.4); await all();
  assert.equal(server.early, 0, 'asked again too soon');
  server.expireAccess(); await all(); assert.equal(server.refreshes, 1, 'renewed the sign-in once, not once each');
});

test('an expired sign-in is renewed once; a withdrawn one asks the person', async t => {
  const c = await connect(t), { server } = c; server.add('inbox');
  await c.sync(); assert.equal(server.refreshes, 0);
  server.expireAccess(); server.add('inbox'); await c.sync();
  assert.equal(server.refreshes, 1); assert.equal(c.in('inbox').length, 2); assert.equal(c.secret.refreshToken, server.refresh);
  server.expireAccess(); server.revoked = true;
  await assert.rejects(c.sync(), (e: MailError) => e.kind === 'auth' && /sign in/i.test(e.message)); assert.equal(server.refreshes, 2);
  assert.equal(c.in('inbox').length, 2);
});

test('when the server forgets our place, everything is checked but nothing is downloaded again', async t => {
  const c = await connect(t), { server } = c, keys = Array.from({ length: 250 }, (_, i) => server.add('inbox', { receivedDateTime: ago(i) }));
  await c.sync(); await c.body(keys[0]!); await c.body(keys[240]!);
  const ids = new Map(keys.map(k => [k, c.msg(k)!.id])); server.addFolder('Other');
  server.forgetTokens(); server.remove(keys[3]!); server.move(keys[240]!, 'Other'); server.change(keys[5]!, { isRead: true }); const fresh = server.add('inbox');
  c.arrived = []; await c.sync();
  assert.equal(c.in('inbox').length, 249); assert.equal(c.msg(keys[3]!), null); assert.equal(c.msg(keys[5]!)!.isRead, true);
  assert.deepEqual([c.msg(keys[0]!)!.id, c.msg(keys[0]!)!.bodyState, c.msg(keys[240]!)!.bodyState, c.msg(keys[240]!)!.folderId], [ids.get(keys[0]!), 1, 1, c.folder('Other').id]);
  assert.deepEqual(c.arrived.filter(a => !a.first).flatMap(a => a.ids), [c.msg(fresh)!.id]);
  // Closed while checking: starts checking again instead of trusting half a list.
  server.forgetTokens(); server.remove(keys[200]!); c.stopIn = 2; await assert.rejects(c.sync()); c.reopen(); await c.sync();
  assert.equal(c.msg(keys[200]!), null); assert.equal(c.in('inbox').length, 248);
});

test('the connection dropping never removes mail or folders', async t => {
  const c = await connect(t), { server } = c, f = server.addFolder('Work'); server.addFolder('Inner', f.id); server.add('Inner'); server.add('inbox');
  await c.sync();
  for (const where of [/GET \/me\/mailFolders\?/, /childFolders/, /messages\/delta/, /\$batch/]) {
    server.fail(where, 'drop', 5); await c.sync().catch(e => assert.ok(kind('offline')(e) || kind('retry')(e), String(e))); server.faults = [];
    server.fail(where, { status: 500, body: { error: { code: 'ErrorInternalServerError' } } }, 50); const p = c.provider; setTimeout(() => void p.close(), 300); await c.sync().catch(() => {}); server.faults = []; c.reopen();
    assert.equal(c.store.stats().messages, 2); assert.ok(c.folder('Inner'));
  }
  server.fail(/./, 'drop', 1); await c.sync(); // a single hiccup isn't worth mentioning
});

test('one wrong answer from the server never empties a folder or removes one', async t => {
  const c = await connect(t), { server } = c, work = server.addFolder('Work'), inner = server.addFolder('Inner', work.id), deep = server.addFolder('Deep', inner.id); server.add(deep.id);
  for (let i = 0; i < 1500; i++) server.add(work.id, { receivedDateTime: ago(i) });
  await c.sync(); const ids = () => ['Work', 'Inner', 'Deep'].map(n => c.folder(n).id), before = ids();
  const empty = (r: any) => ({ ...r, body: { ...r.body, value: [] } });
  server.fail(new RegExp(`GET /me/mailFolders/${work.id}/childFolders`), empty); await c.sync();
  assert.deepEqual(ids(), before); assert.equal(c.store.stats().messages, 1501);
  server.fail(/GET \/me\/mailFolders\?/, r => ({ ...r, body: { ...r.body, value: r.body.value.filter((f: any) => f.id !== work.id) } })); await c.sync();
  assert.deepEqual(ids(), before); assert.equal(c.store.stats().messages, 1501);
  server.forgetTokens(); server.change([...server.messages.values()].find(m => m.folder === work.id)!.key, { isRead: true });
  server.fail(new RegExp(`${work.id}/messages/delta\\?\\$select`), r => ({ ...r, body: { value: [], '@odata.deltaLink': r.body['@odata.nextLink'].replace(/skiptoken=.*/, 'deltatoken=nonsense') } }));
  await assert.rejects(c.sync(), kind('retry')); assert.equal(c.store.stats().messages, 1501);
  await c.sync(); assert.equal(c.store.stats().messages, 1501); assert.ok(c.store.folders(c.account).filter(f => f.remoteId).every(f => f.complete));
  server.dropFolder('Deep'); await c.sync(); assert.throws(() => c.folder('Deep')); assert.equal(c.store.stats().messages, 1500); // really gone
});

test('a change the server can never take is refused in the end; one it is only too busy for never is', async t => {
  const c = await connect(t), { server } = c, k = server.add('inbox'), f = server.addFolder('Plans'); server.addFolder('Taken'); await c.sync();
  const fault = (status: number) => ({ status, headers: { 'Retry-After': '0' }, body: { error: { code: 'ErrorInternalServerError' } } });
  const tries = async (n: number) => { const op = c.store.nextOp(c.account)!, out: string[] = []; for (let i = 0; i < n; i++) out.push(await c.provider.execute(op).then(() => 'done', (e: MailError) => e.kind)); server.faults = []; return out; };
  c.store.setRead([c.msg(k)!.id], true);
  server.fail(/./, fault(500), Infinity); assert.ok((await tries(12)).every(x => x === 'retry'), 'the whole server is in trouble');
  server.fail(/PATCH/, fault(503), Infinity); assert.ok((await tries(12)).every(x => x === 'retry'), 'busy');
  server.fail(/PATCH/, fault(500), Infinity); assert.deepEqual(await tries(10), [...Array(9).fill('retry'), 'rejected']);
  assert.deepEqual(await tries(1), ['done'], 'and it still goes if the server changes its mind'); c.store.opDone(c.store.nextOp(c.account)!.id);
  server.fail(/PATCH/, fault(501)); c.store.setRead([c.msg(k)!.id], false); assert.deepEqual(await tries(1), ['rejected']); c.store.opDone(c.store.nextOp(c.account)!.id);
  c.store.renameFolder(c.folder('Plans').id, 'Different'); server.fail(new RegExp(`PATCH /me/mailFolders/${f.id}`), { status: 409, body: { error: { code: 'ErrorFolderExists' } } }); assert.deepEqual(await tries(1), ['rejected']);
});

test('background downloads leave part of Microsoft\'s allowance for the person', async t => {
  const c = await connect(t), { server } = c, keys = Array.from({ length: 12 }, () => server.add('inbox')); await c.sync();
  Object.assign(c.provider, { spare: 2, spareAt: Date.now() });
  const began = Date.now(); await Promise.all(keys.map(k => c.provider.fetchBody(c.msg(k)!))); const took = Date.now() - began;
  assert.ok(took >= 900 && took < 2500, `${took} ms`);
  Object.assign(c.provider, { spare: -50, spareAt: Date.now() }); setTimeout(() => void c.provider.close(), 50); await assert.rejects(c.provider.fetchBody(c.msg(keys[0]!)!), kind('offline'));
});

test('a folder that cannot be read does not hold up the others', async t => {
  const c = await connect(t), { server } = c, bad = server.addFolder('Bad'); server.add('Bad'); server.addFolder('Fine'); const k = server.add('Fine');
  server.fail(new RegExp(`mailFolders/${bad.id}/messages/delta`), { status: 403, body: { error: { code: 'ErrorAccessDenied' } } }, Infinity);
  const about = () => c.store.vault.events.filter(e => /“Bad”/.test(e.text)).length;
  await c.sync(); assert.ok(c.msg(k)); assert.equal(about(), 1, 'and the person hears of it');
  for (let i = 0; i < 3; i++) { server.requests = []; server.add('Bad'); await c.sync(); assert.equal(server.seen(new RegExp(`${bad.id}/messages`)).length, 0, 'it is left be for a while'); }
  c.reopen(); await c.sync(); assert.equal(about(), 1, 'once');
  server.faults = []; c.reopen(); await c.sync(); assert.equal(c.in('Bad').length, 4);
  // The Inbox is another matter.
  server.fail(/mailFolders\/[^/]+\/messages/, { status: 403, body: { error: { code: 'ErrorAccessDenied' } } }, Infinity);
  await assert.rejects(c.sync(true), kind('rejected'));
});

test('a server that keeps losing our place is asked again only after a pause, and new mail still comes in', async t => {
  const expired = { status: 410, body: { error: { code: 'SyncStateNotFound', message: 'The sync state generation is not found.' } } };
  for (const match of [/messages\/delta/, /messages\/delta.*(skiptoken|deltatoken)/i]) {
    const c = await connect(t), { server } = c; for (let i = 0; i < 300; i++) server.add('inbox', { receivedDateTime: ago(i) }); server.addFolder('Work');
    await c.sync(); await c.sync();
    server.fail(match, expired, Infinity); server.requests = [];
    const k = server.add('inbox'), w = server.add('Work');
    await assert.rejects(c.sync(true), kind('retry')); assert.ok(server.requests.length < 15, `${server.requests.length}`);
    assert.ok(c.msg(k), 'new mail is there all the same');
    for (let i = 0; i < 5; i++) await assert.rejects(c.sync(), kind('retry'));
    assert.ok(server.requests.length < 60, `${server.requests.length}`);
    server.faults = []; (c.provider as any).resting.clear();
    await c.sync(); await c.sync(true); assert.ok(c.msg(w)); assert.equal(c.in('inbox').length, 301);
  }
});

test('which folder is which is only settled by a clear answer', async t => {
  const busy = { status: 503, headers: { 'Retry-After': '0' }, body: { error: { code: 'ServiceUnavailable' } } }, broken = { status: 500, body: { error: { code: 'InternalServerError' } } };
  for (const [name, role, fault, times] of [['inbox', 'inbox', broken, 1], ['inbox', 'inbox', broken, 3], ['deleteditems', 'trash', busy, 6], ['sentitems', 'sent', busy, 6], ['drafts', 'drafts', broken, 3], ['archive', 'archive', busy, 6]] as const) {
    const c = await connect(t), { server, store } = c, a = server.add(name), b = server.add('inbox'); await c.sync();
    const id = c.folder(role).id;
    c.reopen(); server.fail(new RegExp(`mailFolders/${name}\\?`), fault, times);
    if (times === 1) await c.sync(); else { await assert.rejects(c.sync(), kind('retry')); assert.deepEqual(server.faults.map(f => f.times), [0]); await c.sync(); }
    assert.deepEqual([c.folder(role).id, c.folder(role).remoteId, c.msg(a)!.folderId], [id, server.folder(name).id, id], name);
    store.remove([c.msg(b)!.id]); await c.sync(); await c.sync(true);
    assert.deepEqual([server.in('deleteditems').some(m => m.key === b), c.msg(b)!.folderId], [true, c.folder('trash').id]);
    assert.equal(store.folders(c.account).filter(f => f.role === role).length, 1);
  }
});

test('an Archive folder made later is recognised, whatever it is called, and so is one asked for here meanwhile', async t => {
  const c = await connect(t), { server, store } = c; server.folders.delete(server.folder('archive').id);
  const [a, b] = [server.add('inbox'), server.add('inbox')]; await c.sync();
  // Filed here first, while the server is out of reach; made there meanwhile by another device.
  store.archive([c.msg(a)!.id]); const mine = c.folder('archive').id; assert.equal(c.folder('archive').remoteId, null);
  const made = server.addFolder('Archiv', null, { known: 'archive' }), old = server.add('archive');
  await c.sync(); await c.sync();
  assert.deepEqual([c.folder('archive').id, c.folder('archive').remoteId, store.folders(c.account).filter(f => /archiv/i.test(f.name)).length], [mine, made.id, 1]);
  assert.deepEqual(server.in('archive').map(m => m.key).sort(), [a, old].sort()); assert.deepEqual(c.in('archive').length, 2);
  store.archive([c.msg(b)!.id]); await c.sync(); assert.equal(server.in('archive').length, 3);
  // The same, but it was known here as an ordinary folder before it became the Archive.
  const d = await connect(t); d.server.folders.delete(d.server.folder('archive').id); const f = d.server.addFolder('Old mail'), k = d.server.add('Old mail'); await d.sync();
  assert.equal(d.folder('Old mail').role, null); f.known = 'archive'; await d.sync();
  assert.deepEqual([d.folder('archive').name, d.msg(k)!.folderId], ['Old mail', d.folder('archive').id]);
});

test('a second Deleted Items left by an earlier mix-up is joined with the real one, and what went missing in it is found', async t => {
  const c = await connect(t), { server, store } = c, a = server.add('inbox'), b = server.add('deleteditems'); await c.sync();
  // As it was left: the server's folder has lost its role, there is one of our own, and mail moved into that never left the Inbox there.
  store.db.run('UPDATE folders SET role=NULL WHERE id=?', c.folder('trash').id); const own = store.role(c.account, 'trash').id;
  store.db.run('UPDATE messages SET folder_id=? WHERE id=?', own, c.msg(a)!.id);
  await c.sync(); await c.sync();
  assert.equal(store.folders(c.account).filter(f => /deleted/i.test(f.name)).length, 1);
  assert.deepEqual([c.in('trash').map(m => m.id), c.in('inbox').map(m => m.id)], [[c.msg(b)!.id], [c.msg(a)!.id]]);
});

test('mail filed into a folder that isn\'t on the server yet: the folder is made, or the mail stays visibly where it is', async t => {
  const full = { status: 507, body: { error: { code: 'ErrorQuotaExceeded' } } };
  for (const again of [false, true]) {
    const c = await connect(t), { server, store } = c, keys = [1, 2, 3].map(() => server.add('inbox')), other = server.add('inbox'); await c.sync();
    server.fail(/POST \/me\/mailFolders$/, full, again ? Infinity : 1);
    const top = store.createFolder(c.account, null, 'Clients').id, sub = store.createFolder(c.account, top, 'Invoices').id;
    if (!again) await c.flush(); // the outer one was refused, but making the inner one has made both
    store.setRead([c.msg(other)!.id], true); store.move(keys.map(k => c.msg(k)!.id), sub); await c.sync(); await c.sync();
    assert.equal(server.messages.get(other)!.props.isRead, true, 'what was waiting along with it went through');
    for (const k of keys) assert.equal(server.folders.get(server.messages.get(k)!.folder)!.name, store.folder(c.msg(k)!.folderId).name);
    assert.equal(c.msg(keys[0]!)!.folderId, again ? c.folder('inbox').id : sub); assert.equal(store.pendingOps(c.account), 0);
    assert.equal(c.refused.filter(r => r.startsWith('move')).length, again ? 3 : 0);
  }
  // Deleted on another device just as mail was filed into it here.
  const c = await connect(t), { server, store } = c, k = server.add('inbox'); server.addFolder('Going'); await c.sync();
  store.move([c.msg(k)!.id], c.folder('Going').id); const op = store.nextOp(c.account)!; store.db.run('DELETE FROM folders WHERE id=?', c.folder('Going').id); assert.ok(op);
  await c.sync(); await c.sync(); assert.equal(c.msg(k)!.folderId, c.folder('inbox').id);
});

test('changes that leave the counts as they were show up too', async t => {
  const c = await connect(t), { server, store } = c; for (const f of ['Work', 'Old', 'Open']) server.addFolder(f);
  const [a, b, x, o] = [server.add('Work'), server.add('Old'), server.add('Old'), server.add('Open')], d = server.add('drafts', { isDraft: true, subject: 'v0' }); await c.sync();
  // At once: drafts, and the folder on screen.
  store.view(c.folder('Open').id);
  server.change(o, { flag: { flagStatus: 'flagged' } }); server.write(d, 'v1', 'more'); await c.sync(true); await c.sync(true);
  assert.deepEqual([c.msg(o)!.flag, c.msg(d)!.subject], [1, 'v1']);
  // The others in turn, at the next full pass that finds them a minute old.
  server.move(a, 'Old'); server.move(b, 'Work'); server.change(x, { flag: { flagStatus: 'flagged' } });
  store.db.run('UPDATE folders SET synced_at=synced_at-120000'); await c.sync();
  assert.deepEqual([c.in('Work').map(m => m.id), c.in('Old').map(m => m.id).sort(), c.msg(x)!.flag], [[c.msg(b)!.id], [c.msg(a)!.id, c.msg(x)!.id].sort(), 1]);
});

test('hundreds of folders: asked about in turn, within what Microsoft allows', async t => {
  const c = await connect(t), { server, store } = c; for (let i = 0; i < 450; i++) server.add(server.addFolder(`F${i}`).id);
  await c.sync(); for (let i = 0; i < 12; i++) store.view(c.folder(`F${i}`).id);
  // Half an hour: a round every 20 seconds, a full pass every five minutes.
  server.requests = []; const keys = server.in('F300').concat(server.in('F400')).map(m => m.key); for (const k of keys) server.change(k, { flag: { flagStatus: 'flagged' } });
  // Every write on its own waits for the disk, which adds up to minutes on a slow one.
  let most = 0, writes = 0; const run = store.db.run; store.db.run = (...a) => { if (!store.db.raw.isTransaction) writes++; return run.apply(store.db, a); };
  for (let pass = 0; pass < 6; pass++) {
    const before = server.requests.length;
    store.db.run('UPDATE folders SET synced_at=synced_at-300000'); await c.sync();
    for (let i = 0; i < 3; i++) await c.sync(true);
    most = Math.max(most, server.requests.length - before);
  }
  assert.ok(most < 300, `${most} requests in one full pass and three rounds`); assert.ok(writes < 300, `${writes} separate writes in six passes with next to nothing new`);
  assert.deepEqual(keys.map(k => c.msg(k)!.flag), [1, 1]);
  assert.ok(store.folders(c.account).every(f => !f.remoteId || Date.now() - f.syncedAt! < 20 * 60_000), 'none has been left out');
  assert.ok(server.peak <= 4);
});

test('a copy with the same Message-ID, from a mailing list say, is never taken for ours', async t => {
  const c = await connect(t), { server, store } = c, folder = server.addFolder('List'), when = '2026-03-01T10:00:00Z', from = { name: 'Ann', address: 'ann@example.com' };
  const their = server.add('List', { internetMessageId: '<plans@example.com>', subject: 'Plans', from: { emailAddress: from }, receivedDateTime: '2026-03-01T10:00:09Z' }); await c.sync();
  const copy = (received = Date.parse(when)) => { const f = c.folder('List').id, id = store.insert(c.account, f, { subject: 'Plans', from, to: [], messageId: '<plans@example.com>', received, size: 100, isRead: true, flag: 0, hasAttachments: false }); store.saveBodies([{ id, raw: Buffer.from('From: ann@example.com\r\nSubject: Plans\r\nMessage-ID: <plans@example.com>\r\n\r\nWithout the footer.') }]); store.queue(c.account, 'append', id, null, { to: f }); return id; };
  // Copied from another account, with the server's own copy in the same folder; the first try never got there.
  const mine = copy(); server.fail(new RegExp(`POST /me/mailFolders/${folder.id}/messages`), 'drop'); await assert.rejects(c.sync()); await c.sync(); await c.sync();
  assert.equal(server.in('List').length, 2); assert.deepEqual(c.in('List').map(m => m.id).sort(), [c.msg(their)!.id, mine].sort());
  // Not known here yet, and listed while ours is still waiting.
  const late = server.add('List', { internetMessageId: '<plans@example.com>', subject: 'Plans', from: { emailAddress: from }, receivedDateTime: '2026-03-01T10:00:20Z' }), two = copy();
  store.db.run('UPDATE ops SET next_at=?', Date.now() + 60_000); await c.sync(); assert.equal(store.message(two)!.remoteId, null); assert.ok(c.msg(late)); store.db.run('UPDATE ops SET next_at=0');
  await c.sync(); assert.equal(server.in('List').length, 4);
  // One of ours that did get there is still found, and not added twice.
  const three = copy(Date.parse('2026-03-02T10:00:00Z')); server.fail(new RegExp(`POST /me/mailFolders/${folder.id}/messages`), 'lose'); await assert.rejects(c.sync()); await c.sync(); await c.sync();
  assert.equal(server.in('List').length, 5); assert.equal(c.in('List').length, 5); assert.ok(store.message(three)!.remoteId);
  // Deleted here before we heard: only ours goes, and it can still be got back.
  const four = copy(Date.parse('2026-03-03T10:00:00Z')); server.fail(new RegExp(`POST /me/mailFolders/${folder.id}/messages`), 'lose'); await assert.rejects(c.flush()); store.remove([four], true); await c.sync();
  assert.equal(server.in('List').length, 5); assert.equal(server.in('deleteditems').length, 1);
});

test('folders renamed, moved and deleted elsewhere', async t => {
  const c = await connect(t), { server } = c, a = server.addFolder('A'), b = server.addFolder('B'), x = server.addFolder('X', a.id); server.add('X'); server.add('B');
  await c.sync(); const id = c.folder('X').id;
  x.name = 'Y'; x.parent = b.id; server.dropFolder('A'); await c.sync();
  assert.deepEqual([c.folder('Y').id, c.folder('Y').parentId, c.in('Y').length], [id, c.folder('B').id, 1]); assert.throws(() => c.folder('A'));
});

test('a folder is moved with everything in it, to Deleted Items and back, and for good', async t => {
  const c = await connect(t), { server } = c, bin = server.folder('deleteditems').id; const jobs = server.addFolder('Jobs'), bridge = server.addFolder('Bridge', jobs.id), old = server.addFolder('Old'), k = server.add('Bridge');
  await c.sync(); const id = c.folder('Bridge').id;
  c.store.moveFolder(id, c.folder('Old').id); await c.sync(); assert.equal(bridge.parent, old.id); c.store.undo(); await c.sync(); assert.equal(bridge.parent, jobs.id);
  c.store.moveFolder(id, null); await c.sync(); assert.equal(bridge.parent, null); c.store.moveFolder(id, c.folder('Jobs').id);
  await c.store.deleteFolder(c.folder('Jobs').id); await c.sync(); assert.deepEqual([jobs.parent, bridge.parent, server.in('Bridge').map(m => m.key)], [bin, jobs.id, [k]]);
  c.store.undo(); await c.sync(); assert.deepEqual([jobs.parent, c.folder('Jobs').parentId, c.in('Bridge').length], [null, null, 1]);
  await c.store.deleteFolder(c.folder('Jobs').id); await c.store.deleteFolder(c.folder('Bridge').id); await c.sync(); assert.ok(!server.folders.has(bridge.id) && !server.messages.has(k)); assert.equal(jobs.parent, bin);
  const late = server.add('Jobs'); await c.store.emptyFolder(c.folder('trash').id); await c.sync(); assert.deepEqual([server.folders.has(jobs.id), server.messages.has(late)], [false, false]); assert.deepEqual(c.refused, []); assert.equal(c.store.folders(c.account).some(f => ['Jobs', 'Bridge'].includes(f.name)), false);
});
test('a folder move that was cut short, or meets a folder of the same name, ends with one of each', async t => {
  const c = await connect(t), { server } = c, bin = server.folder('deleteditems').id; const jobs = server.addFolder('Jobs'); server.add('Jobs'); await c.sync(); const id = c.folder('Jobs').id;
  // Deleted Items has one already, made elsewhere since. And the answer to the move is lost.
  server.addFolder('Jobs', bin); const op = async () => { const o = c.store.nextOp(c.account)!; await c.provider.execute(o); await c.provider.execute({ ...o, attempts: 1 }); c.store.opDone(o.id); };
  await c.store.deleteFolder(id); await op(); assert.deepEqual([jobs.name, jobs.parent, c.store.folder(id).name], ['Jobs (2)', bin, 'Jobs (2)']); c.store.undo(); await op(); assert.deepEqual([jobs.name, jobs.parent], ['Jobs', null]); await c.sync(); assert.equal(c.store.folder(id).name, 'Jobs');
  // Moved by hand to where there is one: the server says no, and it is shown where it still is.
  const old = server.addFolder('Old'); await c.sync(); server.addFolder('jobs', old.id); c.store.moveFolder(id, c.folder('Old').id); await c.sync(); assert.match(c.refused.join(), /already a folder with that name/); await c.sync(); assert.deepEqual([jobs.name, jobs.parent, c.store.folder(id).parentId, c.in('Jobs').length], ['Jobs', null, null, 1]);
});

test('a copy is made by the server, once, and taken back by Undo', async t => {
  const c = await connect(t), { server } = c, work = server.addFolder('Work'), [a, b] = [server.add('inbox'), server.add('inbox')]; await c.sync(); const to = c.folder('Work').id, ids = [a, b].map(k => c.msg(k)!.id), upto = server.requests.length;
  c.store.copy(ids, to); await c.sync(); assert.deepEqual([server.in('Work').length, server.in('inbox').length, c.in('Work').length], [2, 2, 2]); assert.deepEqual(server.requests.slice(upto).filter(r => r.method === 'POST').map(r => r.path.split('/').at(-1)), ['copy', 'copy'], 'nothing is sent from here');
  const mine = c.store.db.all<{ id: number }>('SELECT id FROM messages WHERE folder_id=? ORDER BY id', to).map(m => m.id); assert.ok(mine.every(id => c.store.message(id)!.remoteId)); c.store.setRead([mine[0]!], true); await c.sync(); assert.deepEqual([server.in('Work').filter(m => m.props.isRead).length, server.messages.get(a)!.props.isRead], [1, false]);
  c.store.undo(); c.store.undo(); await c.sync(); assert.deepEqual([server.in('Work').length, c.in('Work').length, server.in('inbox').length, server.in('deleteditems').length], [0, 0, 2, 0]);
  // The answer is lost on the way: asked again, it finds the one it made.
  c.store.copy([ids[0]!], to); const op = c.store.nextOp(c.account)!; server.fail(/POST .*\/copy/, 'drop'); await c.provider.execute(op).catch(() => {}); await c.provider.execute({ ...op, attempts: 1 }); c.store.opDone(op.id); await c.sync(); assert.deepEqual([server.in('Work').length, c.in('Work').length], [1, 1]);
  assert.deepEqual(c.refused, []); assert.ok(work);
});
test('a copy beside the same message, taken back before the server heard of it, leaves the one that was there', async t => {
  const c = await connect(t), { server } = c; server.addFolder('Work'); const same = { internetMessageId: '<same@fabrikam.com>' }, a = server.add('inbox', same), there = server.add('Work', same); await c.sync(); const to = c.folder('Work').id, id = c.msg(a)!.id;
  c.store.copy([id], to); c.store.undo(); await c.sync(); assert.deepEqual(server.in('Work').map(m => m.key), [there]); assert.equal(c.in('Work').length, 1);
  // Asked twice, the one that was there isn't taken for the copy.
  c.store.copy([id], to); const op = c.store.nextOp(c.account)!; server.fail(/POST .*\/copy/, { status: 503, body: { error: { code: 'ErrorServerBusy' } } }); await c.provider.execute(op).catch(() => {}); await c.provider.execute({ ...op, attempts: 1 }); c.store.opDone(op.id); await c.sync(); assert.deepEqual([server.in('Work').length, c.in('Work').length], [2, 2]);
  c.store.undo(); await c.sync(); assert.deepEqual(server.in('Work').map(m => m.key), [there]); assert.equal(c.in('Work').length, 1);
});
test('where the original has gone from the server, the copy is made from what is here, or said not to be', async t => {
  const c = await connect(t), { server } = c; server.addFolder('Work'); const [a, b] = [server.add('inbox'), server.add('inbox')]; await c.sync(); const to = c.folder('Work').id, [x, y] = [a, b].map(k => c.msg(k)!) as [NonNullable<ReturnType<typeof c.msg>>, NonNullable<ReturnType<typeof c.msg>>];
  c.store.saveBodies([{ id: x.id, raw: Buffer.from('From: ann@fabrikam.com\r\nSubject: Kept\r\nMessage-ID: <kept@fabrikam.com>\r\n\r\nHere') }]); c.store.copy([x.id, y.id], to); server.remove(a); server.remove(b); await c.sync();
  assert.deepEqual([server.in('Work').length, c.in('Work').length, server.in('inbox').length], [1, 1, 0]); assert.match(c.refused.join(), /no longer on the server/); assert.equal(c.refused.length, 1);
});
test('works with mailboxes that lack the optional parts', async t => {
  const c = await connect(t), { server } = c; server.noExtended = server.noPermanentDelete = server.noAnswered = true; server.folders.delete(server.folder('archive').id);
  const [k, d] = [server.add('inbox'), server.add('inbox')];
  await c.sync(); assert.equal(c.in('inbox').length, 2);
  c.store.setAnswered(c.msg(k)!.id, 'forwarded'); c.store.archive([c.msg(k)!.id]); c.store.remove([c.msg(d)!.id], true); await c.sync();
  assert.deepEqual(c.refused, []); assert.deepEqual(server.in('Archive').map(m => m.key), [k]); assert.equal(server.in('inbox').length, 0);
  await c.sync(); assert.equal(c.msg(k)!.folderId, c.folder('archive').id); assert.equal(c.store.folders(c.account).filter(f => f.name === 'Archive').length, 1);
});

test('a waiting account wakes when told and stops when closed', async t => {
  const c = await connect(t), stop = new AbortController(), began = Date.now();
  setTimeout(() => stop.abort(), 50); await c.provider.wait(25_000, stop.signal);
  const w = c.provider.wait(25_000, new AbortController().signal); setTimeout(() => void c.provider.close(), 50); await w;
  assert.ok(Date.now() - began < 2000); await assert.rejects(c.provider.sync(true), kind('offline'));
});

test('twenty thousand messages in one folder', async t => {
  const c = await connect(t), { server } = c;
  for (let i = 0; i < 20_000; i++) server.add('inbox', { receivedDateTime: ago(i), isRead: i % 3 > 0 });
  const began = Date.now(); await c.sync(); const took = Date.now() - began;
  assert.equal(c.store.stats().messages, 20_000); assert.equal(server.seen(DELTA).filter(r => decodeURIComponent(r.path).includes(server.folder('inbox').id)).length, 200);
  t.diagnostic(`${took} ms`); assert.ok(took < 45_000, `${took} ms`);
  assert.ok(c.statuses.some(s => s.progress && s.progress.total === 20_000 && s.progress.done > 0));
  const again = Date.now(); server.add('inbox'); await c.sync(true); assert.ok(Date.now() - again < 1000); assert.equal(c.store.stats().messages, 20_001);
});
