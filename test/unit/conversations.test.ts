import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Composer } from '../../src/engine/compose.ts';
import { createEngine } from '../../src/engine/engine.ts';
import { summarize } from '../../src/engine/mime.ts';
import { Db } from '../../src/engine/store/db.ts';
import { MailStore, type RemoteMessage } from '../../src/engine/store/mailstore.ts';
import { migrate } from '../../src/engine/store/schema.ts';
import { MOST, topic } from '../../src/engine/store/threads.ts';
import type { MessageFilter, MessageQuery, MessageRow } from '../../src/shared/types.ts';
import { older } from '../support/older.ts';
import { INDEX, INDEXES, lockOf } from '../support/mailbox.ts';

type T = { after(fn: () => void): void };
/** What is open goes first: Windows removes no folder with a file in it that is in use. */
const stores = new Map<string, MailStore[]>();
const temp = (t: T) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-conv-')); t.after(() => { for (const s of stores.get(d) ?? []) try { s.close(); } catch { /* closed by the test */ } stores.delete(d); rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }); return d; };
const opened = (t: T, dir = temp(t), on = true) => { const s = new MailStore(dir); stores.set(dir, [...stores.get(dir) ?? [], s]); if (on) begin(s); return s; };
/** With the view on, and everything that is there put into conversations. */
const begin = (s: MailStore) => { s.setSettings({ conversations: true }); while (s.gather()); assert.ok(s.grouping.ready); };
const crash = (s: MailStore) => { s.careful.close(); s.content.close(); s.db.close(); s.vault.release(); };
const account = (s: MailStore, kind: 'imap' | 'graph' = 'imap', email = 'me@contoso.com') => { const id = s.addAccount({ kind, email, name: 'Me', config: {} }); return { id, inbox: s.role(id, 'inbox').id, sent: s.role(id, 'sent').id, trash: s.role(id, 'trash').id, junk: s.role(id, 'junk').id, drafts: s.role(id, 'drafts').id }; };
const NOW = Date.now(), who = (name: string) => ({ name, address: `${name.toLowerCase()}@contoso.com` });
/** Message `id`, `at` minutes after a fixed moment, answering `to` and mentioning `refs`. */
const mail = (id: string, at: number, extra: Partial<RemoteMessage> = {}): RemoteMessage => ({ remoteId: `r-${id}`, messageId: `<${id}@contoso.com>`, subject: 'Budget', from: who('Ann'), to: [who('Me')], received: NOW - 5 * 86_400_000 + at * 60_000, size: 1000, isRead: true, flag: 0, hasAttachments: false, preview: 'text', ...extra });
const ref = (...ids: string[]) => ids.map(i => `<${i}@contoso.com>`), reply = (id: string, at: number, chain: string[], extra: Partial<RemoteMessage> = {}) => mail(id, at, { subject: 'RE: Budget', inReplyTo: ref(chain.at(-1)!)[0], references: ref(...chain), ...extra });
const q = (folder: number | 'inboxes', extra: Partial<MessageQuery> = {}): MessageQuery => ({ folder, filter: 'all', sort: 'date', desc: true, conversations: true, others: true, ...extra });
const page = (s: MailStore, q: MessageQuery) => s.page(q, 0, 1000);
const shuffle = <X>(a: X[], n: number) => { const out = [...a]; let r = n * 7919 + 1; for (let i = out.length - 1; i > 0; i--) { r = (r * 48271) % 2147483647; const j = r % (i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; } return out; };
/** Which messages are together, by their Message-IDs. */
const sets = (s: MailStore, where = '1') => [...Map.groupBy(s.db.all<{ t: string; k: string }>(`SELECT account_id || ' ' || g.thread t, message_id k FROM messages m JOIN grouped g ON g.id=m.id WHERE ${where} ORDER BY message_id`), r => r.t).values()].map(g => g.map(r => r.k.replace(/[<>]|@.*/g, '')).join(' ')).sort();

const FITS: Record<MessageFilter, (m: MessageRow) => boolean> = { all: () => true, unread: m => !m.isRead, flagged: m => m.flag === 1, attachments: m => m.hasAttachments, important: m => m.importance === 2 };
const TOGETHER = '(SELECT m.*, g.thread t FROM messages m LEFT JOIN grouped g ON g.id=m.id)';
/** Everything a list of conversations says, against working it all out from the messages themselves. */
function verify(s: MailStore, folders: (number | 'inboxes')[], open: number[] = []) {
  const kept = s.db.all('SELECT folder_id, filter, thread, received, id, n FROM conversations ORDER BY folder_id, filter, thread');
  const real = (['1', 'is_read=0', 'flag=1', 'has_attachments=1', 'importance=2']).flatMap((w, filter) => s.db.all(`SELECT folder_id, ${filter} filter, t thread, received, id, n FROM (SELECT folder_id, t, received, id, COUNT(*) OVER (PARTITION BY folder_id, t) n, ROW_NUMBER() OVER (PARTITION BY folder_id, t ORDER BY received DESC, id DESC) k FROM ${TOGETHER} WHERE ${w}) WHERE k=1`)).sort((a, b) => a.folder_id - b.folder_id || a.filter - b.filter || a.thread - b.thread);
  assert.deepEqual(kept, real, 'what the database keeps');
  assert.deepEqual(s.db.all('SELECT folder_id, filter, n FROM conversation_counts WHERE n>0 ORDER BY 1, 2'), s.db.all('SELECT folder_id, filter, COUNT(*) n FROM conversations GROUP BY 1, 2 ORDER BY 1, 2'));
  assert.equal(s.db.get<{ n: number }>('SELECT COUNT(*) n FROM names WHERE thread NOT IN (SELECT thread FROM grouped)')!.n, 0, 'no names of conversations that are gone');
  const says = (of: string) => s.db.all(`SELECT id, folder_id, received, is_read, flag, importance, has_attachments, categories FROM ${of} ORDER BY id`); assert.deepEqual(says('grouped'), says('messages'), 'every message is in one, as it is now');
  for (const folder of folders) for (const filter of Object.keys(FITS) as MessageFilter[]) for (const desc of [true, false]) for (const others of [true, false]) {
    const query = q(folder, { filter, desc, others, open }), flat = page(s, { ...query, conversations: false }), rows = page(s, query), layout = s.layout(query), of = new Map(s.db.all<{ id: number; t: number }>('SELECT id, thread t FROM grouped').map(r => [r.id, r.t]));
    const newest = desc ? flat : flat.toReversed(), want = [...Map.groupBy(newest, m => of.get(m.id)!).values()], got = rows.filter(r => !r.within);
    assert.deepEqual((desc ? got : got.toReversed()).map(r => r.conversation?.ids ?? [r.id]), want.map(g => g.map(m => m.id)), `${folder} ${filter} ${desc}`);
    for (const r of got) if (r.conversation) { const all = want.find(g => g[0]!.id === r.id)!, c = r.conversation; assert.deepEqual([c.unread, c.flagged.length, c.attachments, c.important], [all.filter(m => !m.isRead).length, all.filter(m => m.flag === 1).length, all.filter(m => m.hasAttachments).length, all.filter(m => m.importance === 2).length]); }
    assert.equal(layout.total, rows.length); assert.equal(layout.conversations, want.length); assert.equal(layout.groups.reduce((n, g) => n + g.count, 0), rows.length); assert.equal(layout.groups.reduce((n, g) => n + g.conversations!, 0), want.length);
    assert.deepEqual(layout.opened, rows.flatMap((r, row) => r.conversation?.open ? [{ row, lines: r.conversation.ids.length + r.conversation.others }] : []));
    let i = 0; for (const g of layout.groups) for (let k = 0; k < g.count; k++, i++) if (!rows[i]!.within) assert.ok(g.key === 'older' || rows[i]!.received >= new Date(new Date().setHours(0, 0, 0, 0)).getTime() - 70 * 86_400_000);
    rows.forEach((r, i) => assert.equal(s.locate(query, r.id, !r.within), i, 'its own line'));
    for (const g of want) for (const m of g) { const i = s.locate(query, m.id), r = rows[i]!; assert.ok(r.within ? r.id === m.id : r.conversation?.open !== true && (r.conversation?.ids ?? [r.id]).includes(m.id)); }
    for (const [a, n] of [[0, 1], [1, 3], [Math.floor(rows.length / 2), 4], [Math.max(0, rows.length - 2), 9]] as const) {
      assert.deepEqual(s.page(query, a, n), rows.slice(a, a + n), 'any part of it is the same as that part of all of it');
      assert.deepEqual(s.ids(query, a, n).sort(), [...new Set(rows.slice(a, a + n).flatMap(r => r.within ? r.within.elsewhere ? [] : [r.id] : r.conversation?.ids ?? [r.id]))].sort());
    }
  }
}

test('one row for each conversation, whatever happens to the mail, for every filter and in both directions', t => {
  const s = opened(t), a = account(s), b = account(s, 'graph', 'me@fabrikam.com'), folders = [a.inbox, a.sent, a.trash, 'inboxes'] as const;
  let r = 5; const rnd = (n: number) => (r = (r * 48271) % 2147483647) % n, made: { id: string; chain: string[]; subject: string }[] = [];
  const next = (k: number, x: Partial<RemoteMessage> = {}) => {
    const up = made.length && rnd(3) ? made[rnd(made.length)]! : null, m = { id: `m${k}`, chain: up ? [...up.chain, up.id] : [], subject: up && rnd(9) ? up.subject : `Topic ${k}` }; made.push(m);
    return mail(m.id, rnd(60_000) - 55_000, { subject: `${up ? 'RE: ' : ''}${m.subject}`, inReplyTo: up ? ref(up.id)[0] : null, references: rnd(2) ? ref(...m.chain) : [], isRead: !rnd(2), flag: rnd(3) as 0 | 1 | 2, hasAttachments: !rnd(3), importance: rnd(3) as 0 | 1 | 2, from: who(`P${rnd(5)}`), ...x });
  };
  for (let k = 0; k < 90; k++) s.upsert([a.inbox, a.inbox, a.sent][rnd(3)]!, [next(k)]);
  for (let k = 0; k < 30; k++) s.upsert([b.inbox, b.sent][rnd(2)]!, [next(500 + k, { conversation: `AAQk${k % 7}` })]);
  verify(s, [...folders]);
  const any = (n: number) => shuffle(s.db.all<{ id: number }>('SELECT id FROM messages').map(m => m.id), rnd(1000)).slice(0, n);
  for (let k = 0; k < 40; k++) {
    const what = rnd(9), ids = any(1 + rnd(12));
    if (what === 0) s.setRead(ids, !!rnd(2)); else if (what === 1) s.setFlag(ids, rnd(3) as 0 | 1 | 2); else if (what === 2) s.remove(ids); else if (what === 3) s.undo(); else if (what === 4) s.categorize(ids, 'Blue category');
    else if (what === 5) s.move(ids.filter(i => s.message(i)!.accountId === a.id), a.inbox); else if (what === 6) s.remove(ids.slice(0, 3), true); else if (what === 7) s.upsert(a.inbox, [next(1000 + k)]); else s.db.run('UPDATE messages SET received=received+? WHERE id=?', (rnd(9) - 4) * 86_400_000, ids[0]!);
    if (k % 10 === 9) verify(s, [...folders], page(s, q('inboxes')).filter(m => m.conversation).map(m => m.conversation!.id).filter((_, i) => i % 2));
  }
  assert.ok(page(s, q(a.inbox)).some(m => (m.conversation?.ids.length ?? 0) > 2), 'there was something to group'); assert.deepEqual(s.db.check('full'), []);
});

test('a chain is one conversation in whatever order it arrives, also when each message only names the one it answers', t => {
  const s = opened(t), all = Array.from({ length: 9 }, (_, i) => `c${i}`);
  for (let n = 0; n < 12; n++) {
    const a = account(s, 'imap', `me${n}@contoso.com`), up = (i: number) => n % 2 ? i - 1 : (i - 1) >> 1; // a line, or a tree
    s.upsert(a.inbox, shuffle(all, n).map(id => { const i = Number(id.slice(1)); return mail(`${id}`, i, { remoteId: `${n}-${id}`, subject: i ? 'Re: Budget' : 'Budget', inReplyTo: i ? ref(all[up(i)]!)[0] : null, references: n % 3 || !i ? [] : ref(all[up(i)]!) }); }));
    assert.deepEqual(sets(s, `account_id='${a.id}'`), [all.join(' ')], `order ${n}`);
  }
});

test('two answers to a message nobody has are together, and so is that message when it comes', t => {
  const s = opened(t), a = account(s);
  s.upsert(a.inbox, [reply('x1', 5, ['lost']), reply('x2', 9, ['lost'])]); assert.deepEqual(sets(s), ['x1 x2']);
  s.upsert(a.sent, [mail('lost', 1)]); assert.deepEqual(sets(s), ['lost x1 x2']);
  assert.deepEqual(page(s, q(a.inbox))[0]!.conversation, { id: s.threads.of(1), ids: [2, 1], others: 1, people: ['Ann'], open: false, unread: 0, flagged: [], done: [], attachments: 0, important: 0, categories: {} });
});

test('another subject is another conversation, whatever the language of the prefix or the name of the mailing list', t => {
  for (const x of ['Budget', 'RE: Budget', 'Re[2]: FW: budget', 'AW:WG:Budget', '[Team] Re: Budget', 'Re: [Team]  Budget ', '回复：Budget', 'Automatic reply: Budget']) assert.equal(topic(x), 'budget', x);
  assert.equal(topic('RE: '), topic('')); assert.equal(topic('Re: Question:'), topic('Question:')); assert.notEqual(topic('Budget 2027'), topic('Budget'));
  const s = opened(t), a = account(s);
  s.upsert(a.inbox, [mail('a', 1), reply('b', 2, ['a']), reply('c', 3, ['a', 'b'], { subject: 'Cheap pills' }), reply('d', 4, ['a', 'b', 'c'], { subject: 'RE: Cheap pills' }), reply('e', 5, ['a', 'b'])]);
  assert.deepEqual(sets(s), ['a b e', 'c d'], 'a stranger who knows an id can\'t hide among other mail');
});

test('conversations stay within an account, and a copy in another one joins what it answers there', async t => {
  const s = opened(t), a = account(s), b = account(s, 'imap', 'me@fabrikam.com'), raw = Buffer.from('From: ann@contoso.com\r\nSubject: RE: Budget\r\nMessage-ID: <b@contoso.com>\r\nIn-Reply-To: <a@contoso.com>\r\nReferences: <a@contoso.com>\r\n\r\nHello');
  s.upsert(a.inbox, [mail('a', 1), reply('b', 2, ['a'])]); s.upsert(b.inbox, [mail('a', 1, { remoteId: 'other' })]); assert.deepEqual(sets(s), ['a', 'a b']);
  s.saveBodies([{ id: 2, raw }]); s.move([2], b.inbox); assert.deepEqual([sets(s, `account_id='${b.id}'`), sets(s, `account_id='${a.id}'`)], [['a b'], ['a b']], 'the original is in Deleted Items there');
  s.copy([2], a.inbox); assert.deepEqual(sets(s, `account_id='${a.id}'`), ['a b b']); verify(s, [a.inbox, b.inbox, 'inboxes']);
});

test('a shared mailbox has conversations of its own, which aren’t in All Inboxes and go when it is closed', async t => {
  const s = opened(t), a = account(s, 'graph'), id = s.addAccount({ kind: 'graph', email: 'info@contoso.com', name: 'Info', config: { sharedFrom: a.id } }), inbox = s.role(id, 'inbox').id, sent = s.role(id, 'sent').id;
  const c = (id: string, at: number, x: Partial<RemoteMessage> = {}) => mail(id, at, { conversation: 'AAQ1', ...x }), unread = (f: number) => s.folders().find(x => x.id === f)!.unread, of = (f: number | 'inboxes', x: Partial<MessageQuery> = {}) => page(s, q(f, x)).map(m => [m.accountId === a.id ? 'mine' : 'shared', m.conversation?.ids.length ?? 1, m.conversation?.others ?? 0]);
  // The same mail went to both, and is one conversation in each.
  s.upsert(a.inbox, [c('a', 1), c('b', 2, { isRead: false })]); s.upsert(inbox, [c('a', 1), c('b', 2, { isRead: false }), c('d', 4, { isRead: false }), c('z', 5, { conversation: 'AAQ2' })]); s.upsert(sent, [c('e', 3)]);
  const all = [a.inbox, inbox, sent, 'inboxes'] as const; verify(s, [...all]); assert.deepEqual([of(inbox), of(a.inbox), of('inboxes')], [[['shared', 1, 0], ['shared', 3, 1]], [['mine', 2, 0]], [['mine', 2, 0]]]); assert.deepEqual([unread(inbox), unread(a.inbox)], [2, 1]);
  const whole = page(s, q(inbox))[1]!.conversation!; verify(s, [...all], [whole.id]); s.setRead(whole.ids, true); assert.deepEqual([unread(inbox), unread(a.inbox)], [0, 1]); assert.deepEqual([of(inbox, { filter: 'unread' }), of('inboxes', { filter: 'unread' })], [[], [['mine', 1, 0]]]); verify(s, [...all]);
  await s.removeAccount(id); verify(s, [a.inbox, 'inboxes']); assert.deepEqual(of('inboxes'), [['mine', 2, 0]]);
  for (const table of ['conversations', 'conversation_counts']) assert.equal(s.db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${table} WHERE n>0 AND folder_id NOT IN (SELECT id FROM folders)`)!.n, 0, table);
});

test('nobody can make a conversation endless, or new mail slow, by giving everything the same id', t => {
  const s = opened(t), a = account(s), same = (k: number) => mail('same', k % 5000, { remoteId: `n${k}`, inReplyTo: ref('same')[0], references: Array(500).fill('<same@contoso.com>') });
  const changes = () => s.db.get<{ n: number }>('SELECT total_changes() n')!.n, work: number[] = [];
  for (let k = 0; k < 1300; k++) { const was = changes(); s.upsert(a.inbox, [same(k)]); work.push(changes() - was); }
  const sizes = s.db.all<{ n: number }>('SELECT n FROM conversations WHERE folder_id=? AND filter=0', a.inbox).map(r => r.n); assert.deepEqual([Math.max(...sizes), sizes.length], [MOST, Math.ceil(1300 / MOST)]);
  assert.ok(Math.max(...work) <= 8, `rows written for one new message: ${Math.max(...work)}`);
  // Two long ones that turn out to belong together stay apart if they would be too long as one.
  const long = (x: string, n: number) => Array.from({ length: n }, (_, i) => mail(`${x}${i}`, i, { inReplyTo: ref(`${x}top`)[0] }));
  const d = account(s, 'imap', 'me@tailspin.example'); s.upsert(d.inbox, [...long('p', 200), ...long('q', 100), mail('ptop', 999, { inReplyTo: ref('q5')[0] })]); assert.deepEqual(sets(s, `account_id='${d.id}'`).map(x => x.split(' ').length).sort((x, y) => x - y), [101, 200]);
  // Many ids in one message: only the first and the newest count, and it joins two conversations at most.
  const b = account(s, 'imap', 'me@fabrikam.com'); s.upsert(b.inbox, Array.from({ length: 60 }, (_, i) => mail(`v${i}`, i, { remoteId: `v${i}` }))); const was = changes();
  s.upsert(b.inbox, [reply('evil', 99, Array.from({ length: 60 }, (_, i) => `v${i}`))]); assert.ok(changes() - was < 40); assert.deepEqual(sets(s, `account_id='${b.id}'`).filter(x => x.includes(' ')), ['evil v59']);
});

test('Microsoft 365 says itself which conversation a message is in', async t => {
  const s = opened(t), a = account(s, 'graph'), c = (id: string, at: number, conversation: string, x: Partial<RemoteMessage> = {}) => mail(id, at, { conversation, ...x });
  s.upsert(a.inbox, [c('a', 1, 'AAQ1'), c('b', 2, 'AAQ1', { subject: 'Quite another subject' }), c('z', 3, 'AAQ2')]); assert.deepEqual(sets(s), ['a b', 'z']);
  // Written here, so only the ids say where it belongs, until the server lists it.
  const mine = s.insert(a.id, a.sent, { ...reply('m', 4, ['a']), subject: 'RE: Budget' }), fresh = s.insert(a.id, a.sent, mail('n', 5, { subject: 'New' })); assert.deepEqual(sets(s), ['a b m', 'n', 'z']);
  s.upsert(a.sent, [c('m', 4, 'AAQ1', { subject: 'RE: Budget' }), c('n', 5, 'AAQ3', { subject: 'New' })]); assert.deepEqual([s.message(mine)!.remoteId, s.message(fresh)!.remoteId], ['r-m', 'r-n']);
  s.upsert(a.inbox, [c('o', 6, 'AAQ3', { subject: 'Anything' })]); assert.deepEqual(sets(s), ['a b m', 'n o', 'z']);
  // It answers something that isn't here; once the server has said where it belongs, so does the next answer to that.
  s.insert(a.id, a.sent, { ...reply('u', 8, ['away']), subject: 'RE: Far' }); s.upsert(a.sent, [c('u', 8, 'AAQ2', { subject: 'RE: Far' })]); s.insert(a.id, a.sent, { ...reply('w', 9, ['away']), subject: 'RE: Far' }); assert.deepEqual(sets(s), ['a b m', 'n o', 'u w z']); s.db.run("DELETE FROM messages WHERE message_id IN ('<u@contoso.com>','<w@contoso.com>')");
  s.upsert(a.inbox, [c('b', 2, 'AAQ9')]); assert.deepEqual(sets(s), ['a m', 'b', 'n o', 'z'], 'and it can change its mind'); s.upsert(a.inbox, [c('p', 7, 'AAQ9')]); assert.deepEqual(sets(s), ['a m', 'b p', 'n o', 'z']);
  s.upsert(a.inbox, Array.from({ length: MOST + 20 }, (_, i) => c(`l${i}`, i, 'AAQ1'))); const before = sets(s); s.upsert(a.inbox, Array.from({ length: MOST + 20 }, (_, i) => c(`l${i}`, i, 'AAQ1'))); assert.deepEqual(sets(s), before, 'read again, nothing moves');
  verify(s, [a.inbox, a.sent]);
});

test('what the list from the server left out is learnt when the message itself arrives', t => {
  const s = opened(t), a = account(s), told: number[] = []; s.upsert(a.inbox, [mail('a', 1)]); s.upsert(a.sent, [mail('c', 3)]); s.onChange = c => told.push(...c.conversations ?? []);
  s.saveBodies([{ id: 2, raw: Buffer.from('Subject: RE: Budget\r\nMessage-ID: <c@contoso.com>\r\nReferences: <a@contoso.com>\r\n\t<b@contoso.com>\r\n\r\nHi') }]);
  assert.deepEqual(sets(s), ['a c']); assert.ok(told.length, 'and the list hears of it');
});

test('a reply is in the conversation while it is written, when it is saved, when it is sent, and not when it goes from another account', async t => {
  const s = opened(t), a = s.localId(), inbox = s.role(a, 'inbox').id, b = account(s, 'imap', 'me@fabrikam.com'), c = new Composer(s); s.setKv('demo', '1');
  const raw = Buffer.from('From: Ann <ann@contoso.com>\r\nTo: me@contoso.com\r\nSubject: Budget\r\nMessage-ID: <a@contoso.com>\r\n\r\nHello'), id = s.insert(a, inbox, { ...mail('a', 1), remoteId: null }); s.saveBodies([{ id, raw }]);
  const with_ = (x: number) => s.threads.of(x) === s.threads.of(id), names = () => s.db.get<{ n: number }>('SELECT COUNT(*) n FROM names')!.n;
  let d = await c.create({ mode: 'reply', sourceId: id }); assert.ok(with_(d.id)); const { attachments: _, savedAt: _s, ...plain } = d;
  c.save({ ...plain, html: '<p>One</p>' }); await c.close(d.id); assert.ok(with_(d.id)); const n = names();
  for (let i = 0; i < 3; i++) { await c.load(d.id); c.save({ ...plain, html: `<p>More ${i}</p>` }); await c.close(d.id); } assert.equal(names(), n, 'saving again and again leaves nothing behind');
  await c.load(d.id); await c.send(d.id); assert.ok(with_(d.id)); assert.equal(page(s, q(inbox))[0]!.conversation!.others, 1);
  d = await c.create({ mode: 'reply', sourceId: id }); c.save({ ...plain, id: d.id, accountId: b.id, html: '<p>Two</p>' }); assert.ok(!with_(d.id)); await c.close(d.id); assert.ok(!with_(d.id)); verify(s, [inbox, b.drafts]);
  const e = await c.create({ mode: 'new' }); assert.ok(!with_(e.id));
});

test('messages in other folders are named, except copies and what was thrown away, and are never among those acted on', t => {
  const s = opened(t), a = account(s), all = s.createFolder(a.id, null, 'All Mail'), all_ = typeof all === 'number' ? all : (all as { id: number }).id;
  s.upsert(a.inbox, [mail('a', 1), reply('c', 3, ['a'], { from: who('Cy') })]); s.upsert(a.sent, [reply('b', 2, ['a'], { from: who('Me') })]); s.upsert(all_, [mail('a', 1, { remoteId: 'x1' }), reply('b', 2, ['a'], { remoteId: 'x2' })]); s.upsert(a.trash, [reply('t', 4, ['a'])]); s.upsert(a.junk, [reply('j', 5, ['a'])]);
  const [row] = page(s, q(a.inbox)), id = row!.conversation!.id, rows = page(s, q(a.inbox, { open: [id] }));
  assert.deepEqual([row!.conversation!.ids.length, row!.conversation!.others, row!.conversation!.people], [2, 1, ['Cy', 'Me', 'Ann']]); assert.deepEqual(rows.slice(1).map(r => [r.fromName, r.within!.elsewhere]), [['Cy', false], ['Me', true], ['Ann', false]]);
  assert.deepEqual(s.ids(q(a.inbox, { open: [id] }), 0, 9).length, 2); assert.equal(page(s, q(a.inbox, { others: false }))[0]!.conversation!.others, 0);
  assert.equal(s.locate(q(a.inbox, { open: [id] }), rows[2]!.id), 2, 'one from Sent Items is found where it is shown'); assert.equal(s.locate(q(a.inbox), rows[2]!.id), -1);
  assert.deepEqual(page(s, q(a.sent))[0]!.conversation!.people, ['Me'], 'in Sent Items, whom it was sent to');
});

test('a message that is being read stays where it was in a list it no longer fits, and nothing around it moves', t => {
  const s = opened(t), a = account(s), b = account(s, 'imap', 'me@fabrikam.com'); let n = 0;
  for (const box of [a.inbox, b.inbox, a.sent]) s.upsert(box, Array.from({ length: 30 }, (_, i) => { const x = `${box === b.inbox ? 'b' : 'a'}${i % 9}`, m = mail(`${x}-${n++}`, (i * 37) % 50, { subject: x, references: [`<${x}>`], isRead: i % 4 === 0 }); return m; }));
  for (const folder of [a.inbox, 'inboxes'] as const) for (const desc of [true, false]) for (const others of [true, false]) {
    const plain = q(folder, { filter: 'unread', desc, others }), ids = page(s, { ...plain, conversations: false }).map(m => m.id), threads = [...new Set(ids.map(i => s.threads.of(i)!))];
    for (const id of ids.filter((_, i) => i % 5 === 0)) for (const open of [[], [s.threads.of(id)!], threads]) {
      const look = (query: MessageQuery) => { const rows = page(s, query), n = rows.length; return { rows: rows.map(({ isRead: _, conversation: c, ...r }) => ({ ...r, c: c && { ...c, unread: 0 } })), layout: s.layout(query), at: ids.map(i => [s.locate(query, i), s.locate(query, i, true)]), parts: [0, n >> 1, n - 2].map(o => [s.page(query, Math.max(0, o), 3).map(r => r.id), s.ids(query, Math.max(0, o), 3)]) }; };
      const was = look({ ...plain, open }); s.setRead([id], true); assert.deepEqual(look({ ...plain, open, keep: id }), was); s.setRead([id], false); assert.deepEqual(look({ ...plain, open, keep: id }), was, 'and it changes nothing for one that fits');
    }
  }
});

/** What the version before this left behind: every message with the one key that had then. */
function before(dir: string) { const s = new MailStore(dir), refs = s.db.all<{ id: number; k: string | null }>('SELECT id, message_id k FROM messages'); crash(s); return { db: older(path.join(dir, INDEX), 5), refs }; }
function old(t: T, n: number) {
  const dir = temp(t), s = opened(t, dir), a = account(s), g = account(s, 'graph', 'me@fabrikam.com'), keys: [string | null, string][] = [];
  const add = (acc: typeof a, folder: number, m: RemoteMessage, body = false) => { const [id] = s.upsert(folder, [m]); keys.push([m.conversation ?? m.references?.[0] ?? m.inReplyTo ?? m.messageId ?? null, m.remoteId]); if (body) s.saveBodies([{ id: id!, raw: Buffer.from(`From: a@contoso.com\r\nSubject: ${m.subject}\r\nMessage-ID: ${m.messageId}\r\n${m.inReplyTo ? `In-Reply-To: ${m.inReplyTo}\r\n` : ''}${m.references?.length ? `References: ${m.references.join('\r\n ')}\r\n` : ''}\r\n${m.remoteId} ${'text '.repeat(900)}`) }]); };
  s.db.tx(() => { for (let i = 0; i < n; i++) { // all at once: waiting for the disk after every message takes most of a minute on some computers
    const x = `t${i}`, k = { subject: `Topic ${i}` }, line = [mail(`${x}a`, i, k), mail(`${x}b`, i + 1, { ...k, inReplyTo: ref(`${x}a`)[0] }), mail(`${x}c`, i + 2, { ...k, inReplyTo: ref(`${x}b`)[0] }), mail(`${x}d`, i + 3, { ...k, inReplyTo: ref(`${x}c`)[0], references: ref(`${x}a`, `${x}b`, `${x}c`) })];
    for (const m of shuffle(line, i)) add(a, m.messageId!.includes('c@') ? a.sent : a.inbox, m);
    // What these two answer isn't here, and they name different messages first. Only what they say themselves shows they belong together.
    add(a, a.inbox, mail(`${x}y`, i, { ...k, subject: `Lost ${i}`, references: ref(`${x}p`, `${x}q`), inReplyTo: ref(`${x}q`)[0] }), true); add(a, a.inbox, mail(`${x}z`, i, { ...k, subject: `Re: Lost ${i}`, references: ref(`${x}q`, `${x}r`), inReplyTo: ref(`${x}r`)[0] }), true);
    for (const y of ['e', 'f', 'g']) add(g, y === 'f' ? g.sent : g.inbox, mail(`${x}${y}`, i, { ...k, conversation: `AAQkAD${i}=` }));
  } });
  const want = sets(s); s.close(); const { db } = before(dir); db.tx(() => { for (const [k, r] of keys) db.run('UPDATE messages SET thread_key=? WHERE remote_id=?', k, r); });
  assert.equal(db.all('PRAGMA table_info(messages)').some(c => c.name === 'thread'), false); db.close();
  return { dir, want, a, g };
}

test('mail stored by an earlier version is put into conversations bit by bit, and being cut short does no harm', async t => {
  const { dir, want, a, g } = old(t, 40); assert.equal(want.length, 120);
  let s = new MailStore(dir), rounds = 0, share = 0; s.setSettings({ conversations: false }); assert.equal(s.gather(), false, 'nobody has asked for it'); s.setSettings({ conversations: true });
  while (s.gather(0.01)) {
    if (++rounds % 5 === 0) { crash(s); s = new MailStore(dir); } // stopped in the middle of things now and then
    const list = q(a.inbox), flat = page(s, { ...list, conversations: false }); assert.deepEqual(page(s, list), flat, 'until all is done it stays a list of messages'); assert.deepEqual([s.layout(list).total, s.layout(list).conversations], [flat.length, undefined]);
    assert.ok(s.grouping.share >= share && s.grouping.share < 1); share = s.grouping.share;
  }
  assert.ok(rounds > 10 && share > 0.5); assert.deepEqual(sets(s), want); assert.equal(s.gather(), false); verify(s, [a.inbox, g.inbox, 'inboxes']); s.close();
});

test('mail that arrives before the older mail has been gone through finds its place all the same', t => {
  const { dir, want } = old(t, 6), s = opened(t, dir, false), box = (r: string) => s.db.get<{ f: number }>('SELECT folder_id f FROM messages WHERE remote_id=?', r)!.f;
  s.setSettings({ conversations: true }); s.gather(0);
  s.upsert(box('r-t2a'), [mail('t2n', 99, { subject: 'Re: Topic 2', inReplyTo: ref('t2d')[0] })]); s.upsert(box('r-t3e'), [mail('t3n', 99, { subject: 'Re: Topic 3', conversation: 'AAQkAD3=' })]);
  while (s.gather(0.01)); assert.deepEqual(sets(s), want.map(x => x === 't2a t2b t2c t2d' ? `${x} t2n` : x === 't3e t3f t3g' ? `${x} t3n` : x));
});

test('killed at any moment while an older mailbox is brought up to date, it carries on where it was', { timeout: 60_000 }, async t => {
  const { dir, want, a } = old(t, 60), from = (f: string) => JSON.stringify(`file://${path.resolve(f)}`);
  const code = `const { MailStore } = await import(${from('src/engine/store/mailstore.ts')}); await import(${from('test/support/mailbox.ts')}); const s = new MailStore(process.argv[1]); s.setSettings({ conversations: true }); while (s.gather(0.01)); process.stdout.write('done'); s.close();`;
  let killed = 0;
  for (let ms = 60; ; ms = Math.ceil(ms * 1.2)) { // a slow computer needs seconds for it, and small steps would mean starting it dozens of times
    const p = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, dir], { stdio: ['ignore', 'pipe', 'inherit'] }); let out = ''; p.stdout.on('data', d => out += d);
    const timer = setTimeout(() => p.kill('SIGKILL'), ms); await new Promise(r => p.on('close', r)); clearTimeout(timer);
    if (out === 'done') break; killed++;
  }
  const s = opened(t, dir); assert.ok(killed > 1); assert.deepEqual(s.db.check('full'), []); begin(s); assert.deepEqual(sets(s), want); verify(s, [a.inbox]);
});

test('a rebuilt index, and one from a backup made by an earlier version, end up with the same conversations', async t => {
  const dir = temp(t), s = opened(t, dir), local = s.localId(), f = s.role(local, 'inbox').id, sent = s.role(local, 'sent').id;
  const raw = (id: string, up: string[]) => Buffer.from(`From: Ann <ann@contoso.com>\r\nSubject: ${up.length ? 'Re: ' : ''}Budget\r\nMessage-ID: <${id}@contoso.com>\r\n${up.length ? `In-Reply-To: <${up.at(-1)}@contoso.com>\r\nReferences: ${ref(...up).join(' ')}\r\n` : ''}\r\n${id}`);
  const put = (id: string, at: number, up: string[], folder = f) => { const i = s.insert(local, folder, { ...(up.length ? reply(id, at, up) : mail(id, at)), remoteId: null }); s.saveBodies([{ id: i, raw: raw(id, up) }]); return i; };
  put('a', 1, []); put('b', 2, ['a'], sent); put('c', 3, ['a', 'b']); put('x', 4, []); const want = ['a b c', 'x']; assert.deepEqual(sets(s), want); s.close();
  const early = temp(t); cpSync(dir, early, { recursive: true }); for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f));
  let r = opened(t, dir); assert.equal(await r.reconcile(summarize), 4); assert.deepEqual(sets(r), want); verify(r, [f, sent]); r.close();
  const { db } = before(early); db.run("UPDATE messages SET thread_key='<a@contoso.com>' WHERE subject='RE: Budget'"); db.run('DELETE FROM messages WHERE message_id=?', '<c@contoso.com>'); db.close(); // and one that came after the backup
  r = opened(t, early, false); (r.vault as unknown as { restored: boolean }).restored = true; assert.equal(await r.reconcile(summarize), 1); begin(r); assert.deepEqual(sets(r), want); verify(r, [f, sent]); r.close();
});

/** Everything conversations have in the database. */
const KEEPS = ['grouped', 'names', 'conversations', 'conversation_counts'], triggers = (s: MailStore) => s.db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type='trigger' ORDER BY name").map(x => x.name);
const nothing = (s: MailStore) => { assert.deepEqual(KEEPS.map(k => s.db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${k}`)!.n), [0, 0, 0, 0]); assert.equal(s.kv('conversations'), null); };

test('whoever doesn\'t look at conversations doesn\'t pay for them, whether they never did or no longer do', t => {
  // What 0.1.0 wrote for the same mail: rows changed, and bytes in the log, which hang on nothing but the mail itself.
  const s = opened(t, temp(t), false), plain = triggers(s), about = (n: number, k: string) => mail(`${k}${n}`, n, { subject: `Topic ${n - n % 3}`, inReplyTo: n % 3 ? ref(`${k}${n - n % 3}`)[0] : null, isRead: false, hasAttachments: n % 5 === 0, preview: 'Some words of it. '.repeat(10) });
  const log = () => { s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); return s.db.get<{ n: number }>('SELECT total_changes() n')!.n; }, spent = (was: number, n: number) => [(s.db.get<{ n: number }>('SELECT total_changes() n')!.n - was) / n, statSync(path.join(s.dir, `${INDEX}-wal`)).size / n];
  const cost = (k: string, N = 900) => {
    const a = account(s, 'imap', `${k}@contoso.com`), out: number[][] = []; s.role(a.id, 'archive'); let was = log();
    s.upsert(a.inbox, Array.from({ length: N }, (_, i) => about(i, k))); out.push(spent(was, N)); const ids = s.ids({ folder: a.inbox, filter: 'all', sort: 'date', desc: true }, 0, N);
    was = log(); s.setRead(ids, true); out.push(spent(was, N)); was = log(); s.remove(ids); out.push(spent(was, N)); return out;
  };
  s.db.exec('PRAGMA wal_autocheckpoint=0'); const never = cost('n');
  begin(s); const looking = cost('l'); s.setSettings({ conversations: false }); while (s.gather()); nothing(s); assert.deepEqual(triggers(s), plain); const nolonger = cost('m');
  t.diagnostic(JSON.stringify({ never, looking, nolonger }));
  for (const [what, now] of Object.entries({ never, nolonger })) [[2, 1000], [4, 720], [4, 880]].forEach(([rows, bytes], i) => { const w = `${what}: ${['a message arrives', 'is read', 'is deleted'][i]}`; assert.ok(now[i]![0]! <= rows! + 0.05, `${w}, ${now[i]![0]} rows`); assert.ok(now[i]![1]! <= bytes!, `${w}, ${now[i]![1]} bytes`); });
  const had = new Db(':memory:'), on = (d: { all: MailStore['db']['all'] }) => d.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE tbl_name='messages' AND type<>'table' ORDER BY name").map(x => x.name).filter(x => x !== 'messages_thread' && x !== 'messages_unnumbered');
  migrate(had, 5); assert.deepEqual(on(s.db), on(had), 'nothing more is kept up to date with every message'); had.raw.close();
});

test('turned off and on again at any moment, conversations are right and leave nothing behind', t => {
  const dir = temp(t), always = opened(t); let s = opened(t, dir, false), r = 11, k = 0; const rnd = (n: number) => (r = (r * 48271) % 2147483647) % n, a = account(always), b = account(s); assert.deepEqual([a.inbox, a.sent], [b.inbox, b.sent]);
  const chains: string[][] = [], both = (fn: (s: MailStore, id: string) => void) => { fn(always, a.id); fn(s, b.id); };
  /** Mail and things done with it, the same for both. */
  const live = () => {
    const mails = Array.from({ length: 12 }, () => { const up = chains.length && rnd(4) ? chains.at(-1 - rnd(Math.min(40, chains.length)))! : [], id = `o${k++}`; chains.push([...up, id]); return up.length ? reply(id, k, up, { subject: `Re: ${up[0]}`, isRead: !rnd(2) }) : mail(id, k, { subject: id, flag: rnd(2) as 0 | 1 }); }), box = rnd(4) ? a.inbox : a.sent;
    both(x => { x.upsert(box, mails); }); const ids = Array.from({ length: 6 }, () => 1 + rnd(k)).filter(i => s.message(i)), what = rnd(5);
    both((x, id) => { if (what === 0) x.remove(ids); else if (what === 1) x.setFlag(ids, 1); else if (what === 2) x.setRead(ids, true); else if (what === 3) x.remove(ids.slice(0, 2), true); else x.move(ids, x.role(id, 'archive').id); });
  };
  let rightly = 0, cleared = 0, halfway = 0;
  for (let i = 0; i < 16; i++) {
    const on = i % 2 === 0, short = i % 3 === 2; s.setSettings({ conversations: on }); live();
    for (let n = short ? 2 : 1e9; n && s.gather(short ? 0.01 : 0.3); n--) { if (!rnd(12)) live(); if (!rnd(12)) { crash(s); s = opened(t, dir, false); } }
    if (on ? !s.grouping.ready : s.kv('conversations')) { halfway++; continue; }
    if (on) { live(); assert.deepEqual(sets(s), sets(always)); rightly++; if (i % 8 === 0) verify(s, [b.inbox, b.sent]); } else { nothing(s); live(); nothing(s); cleared++; }
  }
  assert.ok(rightly === 5 && cleared >= 6 && halfway >= 3 && k > 200, `${rightly} ${cleared} ${halfway} ${k}`); s.setSettings({ conversations: true }); while (s.gather()); assert.deepEqual(sets(s), sets(always)); verify(s, [b.inbox, b.sent]); assert.deepEqual(s.db.check('full'), []);
});

test('a mailbox an unfinished build of this version has had is put right', t => {
  const { dir, want, a } = old(t, 6), db = new Db(path.join(dir, INDEX), { lock: lockOf(INDEX) });
  db.exec(`ALTER TABLE messages ADD COLUMN thread INTEGER; UPDATE messages SET thread=7 WHERE id>7; DROP INDEX messages_thread; CREATE INDEX messages_conversation ON messages(ifnull(thread, id), folder_id); CREATE TABLE names(key INTEGER PRIMARY KEY, thread INTEGER NOT NULL);
    CREATE TABLE conversations(folder_id INTEGER, filter INTEGER, thread INTEGER, received INTEGER, id INTEGER, n INTEGER); CREATE TABLE conversation_counts(folder_id INTEGER, filter INTEGER, n INTEGER); INSERT INTO conversations VALUES(1,0,7,1,7,1);
    CREATE INDEX messages_unnumbered ON messages(folder_id, message_id) WHERE remote_id IS NULL AND message_id IS NOT NULL; INSERT INTO kv VALUES('threads', '{"at":3,"to":9}'); PRAGMA user_version=6;`);
  for (const [n, on] of [['conversations_added', 'INSERT ON conversations'], ['conversations_removed', 'DELETE ON conversations'], ['messages_joined', 'INSERT ON messages'], ['messages_left', 'DELETE ON messages'], ['messages_rejoined', 'UPDATE OF folder_id, thread, received ON messages'], ['messages_marked', 'UPDATE OF is_read, flag ON messages']]) db.exec(`CREATE TRIGGER ${n} AFTER ${on} BEGIN SELECT RAISE(ABORT, 'still here'); END`);
  db.raw.close(); const s = opened(t, dir, false); s.setSettings({ conversations: false }); while (s.gather()); nothing(s); assert.equal(s.kv('threads'), null); s.setRead([1, 9], false); begin(s); assert.deepEqual(sets(s), want); verify(s, [a.inbox]);
});

test('while conversations are put together, the engine rests as long as it worked, and says how far it is', async t => {
  let e!: ReturnType<typeof createEngine>; t.after(() => e.stop()); // before its folder goes
  const dir = temp(t), s = opened(t, dir, false), a = account(s); s.upsert(a.inbox, Array.from({ length: 900 }, (_, i) => i % 3 ? reply(`e${i}`, i, [`e${i - i % 3}`], { subject: `Re: T ${i - i % 3}` }) : mail(`e${i}`, i, { subject: `T ${i}` }))); s.close();
  const told: { ready: boolean; share: number; rows: number }[] = [], steps: [number, number, boolean][] = []; e = createEngine({ dataDir: dir, emit: x => { if (x.type === 'grouping') told.push({ ready: x.ready, share: x.share, rows: e.store.page(q(a.inbox), 0, 1000).length }); }, encrypt: async x => x, decrypt: async x => x, openUrl: async () => {}, onFatal: x => { throw x; } });
  const { gather } = e.store; e.store.gather = () => { const from = performance.now(), more = gather.call(e.store, 1); while (performance.now() - from < 30); steps.push([from, performance.now(), more]); return more; };
  await e.start(); const until = async (what: () => boolean) => { while (!what()) await new Promise(r => setTimeout(r, 5)); }, set = (on: boolean) => e.call('settings.set', [{ conversations: on }]);
  await set(true); assert.deepEqual(await e.call('messages.grouping', []), { ready: false, share: told.at(-1)!.share }); await until(() => told.at(-1)!.share > 0.2); await set(false); await until(() => e.store.kv('conversations') === null); nothing(e.store); assert.deepEqual([told.at(-1)!.ready, told.at(-1)!.share], [false, 0], 'turned off halfway');
  told.length = 0; steps.length = 0; await set(true); await until(() => e.store.grouping.ready); await until(() => told.at(-1)!.ready);
  assert.ok(steps.length > 5); for (let i = 1; i < steps.length; i++) if (steps[i - 1]![2]) { const worked = steps[i - 1]![1] - steps[i - 1]![0], rested = steps[i]![0] - steps[i - 1]![1]; assert.ok(rested > Math.max(8, worked - 2), `${worked} ms of work, ${rested} ms of rest`); }
  assert.ok(told.length > 3 && told.length <= 102); assert.deepEqual(told.map(x => x.share), told.map(x => x.share).toSorted((x, y) => x - y)); assert.deepEqual(told.map(x => x.rows), told.map(x => x.ready ? 300 : 900), 'one row for each message until then'); assert.equal(told.at(-1)!.share, 1);
});

test('no list of conversations goes through a whole folder, and one new message changes only a few rows', t => {
  const s = opened(t), a = account(s), b = account(s, 'imap', 'me@fabrikam.com'), seen = new Set<string>(), prepare = s.db.raw.prepare.bind(s.db.raw);
  for (const box of [a, b]) s.upsert(box.inbox, Array.from({ length: 400 }, (_, i) => i % 3 ? reply(`${box.id}${i}`, i, [`${box.id}${i - i % 3}`], { remoteId: `${i}`, subject: `T ${i - i % 3}` }) : mail(`${box.id}${i}`, i, { remoteId: `${i}`, subject: `T ${i}` })));
  s.db.raw.prepare = ((sql: string) => { seen.add(sql); return prepare(sql); }) as typeof prepare;
  for (const folder of [a.inbox, 'inboxes'] as const) for (const filter of ['all', 'unread'] as const) for (const desc of [true, false]) for (const others of [true, false]) {
    const plain = q(folder, { filter, desc, others }), query = { ...plain, open: page(s, plain).slice(0, 5).flatMap(m => m.conversation?.id ?? []) }, n = s.layout(query).total;
    for (const at of [0, n >> 1, n - 3]) { s.page(query, Math.max(0, at), 100); s.ids(query, Math.max(0, at), 5); } s.locate(query, s.page(query, 0, 1)[0]?.id ?? 0); s.locate(query, 1, true);
  }
  const reads = [...seen].filter(x => /^SELECT|^WITH/.test(x) && /messages|conversations|grouped/.test(x)); assert.ok(reads.length > 10);
  for (const sql of reads) for (const { detail } of s.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...(sql.match(/\?/g) ?? []).map(() => null))) assert.doesNotMatch(detail, /SCAN (?!json_each|o\b|l\b|h\b|.*VIRTUAL TABLE)|TEMP B-TREE FOR ORDER BY/, sql);
  const cost = () => { const was = s.db.get<{ n: number }>('SELECT total_changes() n')!.n; s.upsert(a.inbox, [reply(`new${was}`, 99_999, [`${a.id}0`], { remoteId: `new${was}`, subject: 'T 0' })]); return s.db.get<{ n: number }>('SELECT total_changes() n')!.n - was; };
  const few = cost(); for (let i = 0; i < 100; i++) cost(); assert.equal(cost(), few, 'the same in a long conversation'); assert.ok(few <= 8, String(few));
});
