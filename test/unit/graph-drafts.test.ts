import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Composer } from '../../src/engine/compose.ts';
import { parseMail } from '../../src/engine/mime.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { connect, type Connected } from '../support/graph-server.ts';

// Drafts are written on more than one device. Whatever was written on another one has to survive what is done here.

const to = [{ name: 'Ann', address: 'ann@fabrikam.com' }];
async function down(c: Connected) { for (let m; (m = c.store.wanted(c.account, 1)[0]);) c.store.saveBodies([{ id: m.id, raw: await c.provider.fetchBody(m) }]); }
async function settle(c: Connected) { await c.sync(); await c.sync(); await down(c); }
/** A draft that is on the server and here, and closed. */
async function start(t: TestContext) {
  const c = await connect(t), composer = new Composer(c.store); await c.sync();
  const { id } = await composer.create({ accountId: c.account, mode: 'new', to });
  await write(composer, id, 'v0'); await composer.close(id); await settle(c);
  assert.equal(c.server.in('drafts').length, 1);
  return { c, composer, id, key: c.server.in('drafts')[0]!.key };
}
async function write(composer: Composer, id: number, what: string) { composer.save({ ...await composer.load(id), subject: what, html: `<p>text of ${what}</p>` }); }
const there = (c: Connected, folder = 'drafts') => c.server.in(folder).map(m => m.props.subject as string).sort();
const here = (c: Connected, folder = 'drafts') => c.in(folder).map(m => m.subject).sort();
const text = async (c: Connected, id: number) => (await parseMail(c.store.raw(id)!)).html ?? (await parseMail(c.store.raw(id)!)).text;
const notes = (c: Connected) => c.store.vault.events.filter(e => e.level === 'problem').map(e => e.text);

test('opening a draft and closing it again sends nothing', async t => {
  const { c, composer, id } = await start(t);
  c.server.requests = [];
  const d = await composer.load(id); await composer.close(id);
  assert.equal(c.store.pendingOps(c.account), 0);
  assert.ok(!('base' in d), 'what it was opened from is no business of the window');
  await composer.load(id); composer.attach(id, [{ name: 'a.txt', mime: 'text/plain', data: Buffer.from('a') }]); composer.detach(id, composer.save(await composer.load(id)).attachments[0]!.id); await composer.close(id);
  assert.equal(c.store.pendingOps(c.account), 0, 'nor does changing it back');
  await c.sync();
  assert.equal(c.server.seen(/^(POST \/me|DELETE|PATCH)/).length, 0);
  assert.equal(c.store.message(id)!.bodyState, 1);
  assert.deepEqual(composer.unfinished(), []);
});

test('a draft finished on a phone while it is open here, and closed here as it was, keeps what the phone wrote', async t => {
  for (const heard of [true, false]) {
    const { c, composer, id, key } = await start(t);
    await composer.load(id);
    c.server.write(key, 'finished on the phone', 'a long evening of writing');
    if (heard) await settle(c);
    await composer.close(id); await settle(c);
    assert.deepEqual([there(c), here(c)], [['finished on the phone'], ['finished on the phone']]);
    assert.match(String(await text(c, id)), /a long evening of writing/);
    assert.deepEqual(notes(c), []);
  }
});

test('a draft changed here and on a phone is kept in both versions, and it is plain which is which', async t => {
  const { c, composer, id, key } = await start(t);
  await write(composer, id, 'v1 written here');
  c.server.write(key, 'v1 from the phone', 'a long evening of writing');
  await settle(c); await composer.close(id); await settle(c);
  assert.deepEqual([there(c), here(c)], [['v1 from the phone', 'v1 written here'], ['v1 from the phone', 'v1 written here']]);
  const other = c.msg(key)!;
  assert.match(String(await text(c, id)), /text of v1 written here/); assert.match(String(await text(c, other.id)), /a long evening/);
  assert.deepEqual([c.store.message(id)!.categories, other.categories], [['From this computer'], []]);
  assert.deepEqual(c.server.in('drafts').map(m => [m.props.subject, m.props.categories]).sort(), [['v1 from the phone', []], ['v1 written here', ['From this computer']]]);
  assert.equal(notes(c).length, 1); assert.match(notes(c)[0]!, /“v1 written here”.*both versions.*“From this computer”/is);
  // From here on they are two drafts like any other.
  await write(composer, id, 'v2 written here'); await composer.close(id); await write(composer, other.id, 'v2 of the other'); await composer.close(other.id); await settle(c);
  assert.deepEqual([there(c), here(c)], [['v2 of the other', 'v2 written here'], ['v2 of the other', 'v2 written here']]);
  assert.deepEqual(c.store.message(id)!.categories, ['From this computer'], 'still marked');
  assert.equal(notes(c).length, 1);
});

test('a draft that was open when the app stopped is finished at the next start with the same care', async t => {
  for (const typed of [false, true]) {
    const { c, composer, id, key } = await start(t);
    if (typed) await write(composer, id, 'typed here'); else await composer.load(id);
    c.server.write(key, 'from the phone', 'a long evening of writing');
    // Outlookout stops without closing the window, and starts again.
    c.reopen();
    const next = new Composer(c.store);
    assert.deepEqual(next.unfinished(), [id]);
    for (const x of next.unfinished()) await next.close(x);
    assert.equal(c.store.pendingOps(c.account), typed ? 1 : 0);
    await settle(c);
    assert.deepEqual([there(c), here(c)], typed ? [['from the phone', 'typed here'], ['from the phone', 'typed here']] : [['from the phone'], ['from the phone']]);
  }
});

test('a flag or a read mark set on another device is not a change to a draft', async t => {
  const { c, composer, id, key } = await start(t);
  await write(composer, id, 'v1');
  c.server.change(key, { isRead: false, flag: { flagStatus: 'flagged' }, categories: ['Red category'] });
  await composer.close(id); await settle(c);
  assert.deepEqual([there(c), here(c)], [['v1'], ['v1']]);
  assert.deepEqual(notes(c), []);
});

test('a draft edited twice, or edited and then deleted, before the connection returns', async t => {
  const { c, composer, id } = await start(t);
  for (const v of ['v1', 'v2']) { await write(composer, id, v); await composer.close(id); }
  c.server.requests = [];
  await settle(c);
  assert.deepEqual([there(c), here(c)], [['v2'], ['v2']]);
  assert.equal(c.server.seen(/POST \/me\/messages$/).length, 1, 'only the last version goes');
  await write(composer, id, 'v3'); await composer.close(id);
  c.store.remove([id]); await settle(c);
  assert.deepEqual([there(c), there(c, 'deleteditems'), here(c), here(c, 'trash')], [[], ['v3'], [], ['v3']]);
  assert.deepEqual([c.refused, notes(c)], [[], []]);
});

test('a draft opened again while its last version is on its way', async t => {
  const { c, composer, id } = await start(t);
  await write(composer, id, 'v1'); await composer.close(id);
  await write(composer, id, 'v2'); // open, and v1 goes meanwhile
  await c.flush(); assert.deepEqual(there(c), ['v1']);
  await composer.close(id); await settle(c);
  assert.deepEqual([there(c), here(c)], [['v2'], ['v2']]);
  assert.deepEqual(notes(c), []);
});

test('an upload whose answer never came is found again, and a change made to it on a phone meanwhile is kept', async t => {
  const { c, composer, id } = await start(t);
  await write(composer, id, 'v1'); await composer.close(id);
  c.server.fail(/POST \/me\/messages$/, 'lose');
  await assert.rejects(c.sync());
  const made = c.server.in('drafts').find(m => m.props.subject === 'v1')!;
  c.server.write(made.key, 'v1 and more from the phone', 'a long evening of writing');
  c.reopen(); await settle(c);
  assert.deepEqual([there(c), here(c)], [['v1 and more from the phone'], ['v1 and more from the phone']]);
  await write(composer, id, 'v2'); await composer.close(id); await settle(c);
  assert.deepEqual([there(c), here(c)], [['v2'], ['v2']]);
});

test('an upload whose answer never came, and the draft is changed again before the next try: only the newest version is left', async t => {
  // Its answer is lost, or what comes right after it, or half of its files are up.
  const cases: [string, RegExp, 'lose' | 'drop', boolean][] = [['the answer', /POST \/me\/messages$/, 'lose', false], ['what comes after', /\$batch/, 'drop', false], ['a large file', /PUT \/upload/, 'drop', true]];
  for (const [what, match, how, large] of cases) for (const phone of [false, true]) {
    const { c, composer, id } = await start(t);
    if (large) { await composer.load(id); composer.attach(id, [{ name: 'big.bin', mime: 'application/octet-stream', data: randomBytes(4 * 2 ** 20) }]); }
    await write(composer, id, 'v1'); c.server.fail(match, how, Infinity); await composer.close(id); await c.sync().catch(() => {}); c.server.faults = [];
    const v1 = c.server.in('drafts').find(m => m.props.subject === 'v1')!; assert.ok(v1, `${what}: v1 got there`);
    if (phone) c.server.write(v1.key, 'v1 from the phone', 'a long evening of writing');
    await write(composer, id, 'v2'); await composer.close(id); await settle(c); await settle(c);
    const left = phone ? ['v1 from the phone', 'v2'] : ['v2']; assert.deepEqual([there(c), here(c), there(c, 'deleteditems')], [left, left, large && !phone ? ['v1'] : []], `${what}${phone ? ', and it was changed on a phone' : ''}`);
    assert.equal(notes(c).length, phone ? 1 : 0, notes(c).join()); if (phone) assert.match(notes(c)[0]!, /Both versions are in Drafts/);
    if (large) assert.deepEqual(c.server.in('drafts').find(m => m.props.subject === 'v2')!.files.map(f => f.name), ['big.bin']); assert.match(String(await text(c, id)), /text of v2/);
  }
});

test('a draft on its way up, and what a phone does with it meanwhile: sent from there it stays sent, and a file changed there stays changed', async t => {
  const small = (name: string) => ({ name, mime: 'text/plain', data: Buffer.from(name) });
  for (const [what, large] of [['sent', true], ['sent', false], ['without its file', false], ['with another file', false]] as const) {
    const { c, composer, id } = await start(t); await composer.load(id); composer.attach(id, [large ? { name: 'prices.pdf', mime: 'application/pdf', data: randomBytes(4 * 2 ** 20) } : small('prices.pdf')]); await write(composer, id, 'v1');
    c.server.fail(large ? /PUT \/upload/ : /POST \/me\/messages$/, large ? 'drop' : 'lose', Infinity); await composer.close(id); await c.sync().catch(() => {}); c.server.faults = [];
    const v1 = c.server.in('drafts').find(m => m.props.subject === 'v1')!; if (what === 'sent') { c.server.change(v1.key, { isDraft: false }); c.server.move(v1.key, 'sentitems'); } else { v1.inside = []; v1.files = what === 'with another file' ? [{ ...small('new prices.pdf'), inline: false, cid: null } as never] : []; c.server.change(v1.key, {}); }
    await write(composer, id, 'v2'); await composer.close(id); await settle(c); await settle(c);
    assert.deepEqual([there(c), there(c, 'sentitems'), there(c, 'deleteditems')], what === 'sent' ? [['v2'], ['v1'], []] : [['v1', 'v2'], [], []], `${what} ${large}`); assert.equal(notes(c).length, what === 'sent' ? 0 : 1);
  }
});

test('an upload whose answer never came, and then the draft is sent or thrown away: nothing of it is left', async t => {
  for (const what of ['sent', 'thrown away'] as const) for (const phone of [false, true]) {
    const { c, composer, id } = await start(t); await write(composer, id, 'v1'); c.server.fail(/POST \/me\/messages$/, 'lose'); await composer.close(id); await c.sync().catch(() => {}); const v1 = c.server.in('drafts').find(m => m.props.subject === 'v1')!; assert.ok(v1);
    if (phone) c.server.write(v1.key, 'v1 from the phone', 'a long evening of writing');
    if (what === 'sent') { await write(composer, id, 'v2'); await composer.send(id); } else { await composer.load(id); composer.discard(id); }
    c.reopen(); await settle(c); await settle(c); assert.deepEqual([there(c), here(c)], phone ? [['v1 from the phone'], ['v1 from the phone']] : [[], []], `${what} ${phone}`); if (phone) assert.match(notes(c).join(), /also changed on another device/); else assert.deepEqual(notes(c), []);
  }
});

test('a draft that can’t be read here any more keeps what had arrived of it', async t => {
  const { c, composer, id } = await start(t); await write(composer, id, 'v1'); c.server.fail(/POST \/me\/messages$/, 'lose'); await composer.close(id); await c.sync().catch(() => {}); assert.deepEqual(there(c), ['v0', 'v1']);
  const raw = c.store.raw.bind(c.store); c.store.raw = i => i === id ? null : raw(i); c.reopen(); await c.sync(); assert.deepEqual([there(c), there(c, 'deleteditems')], [['v0', 'v1'], []]);
});

test('sending or discarding a draft leaves what was written in it on a phone', async t => {
  for (const how of ['sent', 'discarded'] as const) {
    const { c, composer, id, key } = await start(t);
    await write(composer, id, 'v1');
    c.server.write(key, 'from the phone', 'a long evening of writing');
    if (how === 'sent') await composer.send(id); else composer.discard(id);
    await settle(c);
    assert.deepEqual([there(c), here(c)], [['from the phone'], ['from the phone']]);
    assert.equal(notes(c).length, 1); assert.match(notes(c)[0]!, how === 'sent' ? /also changed on another device.*is the one that was sent/ : /also changed on another device/);
  }
  const { c, composer, id } = await start(t);
  await write(composer, id, 'v1'); await composer.send(id); await settle(c);
  assert.deepEqual([there(c), here(c), notes(c)], [[], [], []], 'without a change elsewhere it goes, as before');
});

test('a draft sent from a phone while it is open here', async t => {
  for (const typed of [false, true]) for (const heard of [false, true]) {
    const { c, composer, id, key } = await start(t);
    await composer.load(id);
    c.server.write(key, 'as the phone sent it', 'a long evening of writing');
    c.server.change(key, { isDraft: false }); c.server.move(key, 'sentitems');
    if (heard) await settle(c);
    if (typed) await write(composer, id, 'typed here');
    await composer.close(id); await settle(c); await settle(c);
    assert.deepEqual([there(c, 'sentitems'), here(c, 'sent')], [['as the phone sent it'], ['as the phone sent it']], 'what was sent is not touched');
    assert.match(String(await text(c, c.msg(key)!.id)), /a long evening/);
    assert.deepEqual([there(c), here(c)], typed ? [['typed here'], ['typed here']] : [[], []]);
    assert.deepEqual([c.refused, notes(c)], [[], []]);
  }
});

test('undoing a send puts the draft back on the server too, though nothing in it changed', async t => {
  const { c, composer, id } = await start(t);
  await composer.load(id); await composer.send(id); await c.sync();
  assert.deepEqual(there(c), []);
  await composer.recall(id); await composer.close(id); await settle(c);
  assert.deepEqual([there(c), here(c)], [['v0'], ['v0']]);
});

test('drafts from before their versions were written down are read once more', async t => {
  const { c, composer, id } = await start(t);
  c.store.db.run("DELETE FROM kv WHERE key LIKE 'graph:%:draft:%'");
  await settle(c);
  await write(composer, id, 'v1'); await composer.close(id); await settle(c);
  assert.deepEqual([there(c), notes(c)], [['v1'], []]);
  assert.equal(c.store.db.all("SELECT 1 FROM kv WHERE key LIKE 'graph:%:draft:%'").length, 1, 'nothing is left of versions that are gone');
  c.server.requests = []; await settle(c);
  assert.equal(c.server.seen(/value/).length, 0);
});

test('with other kinds of account too, closing a draft as it was changes nothing', async t => {
  const c = await connect(t), store: MailStore = c.store, account = store.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config: {} });
  const composer = new Composer(store), { id } = await composer.create({ accountId: account, mode: 'new', to });
  await write(composer, id, 'v0'); await composer.close(id);
  const op = store.nextOp(account)!; store.opDone(op.id); store.setRemoteId(id, '1:7', 7);
  await composer.load(id); await composer.close(id);
  assert.equal(store.pendingOps(account), 0);
  await write(composer, id, 'v1'); await composer.close(id);
  assert.equal(store.pendingOps(account), 1);
});
