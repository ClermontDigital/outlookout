import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Composer, unsigned } from '../../src/engine/compose.ts';
import { parseMail, summarize } from '../../src/engine/mime.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { INDEXES } from '../support/mailbox.ts';

type T = { after(fn: () => void): void };
const temp = (t: T) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-compose-')); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
const account = (s: MailStore, email: string) => s.addAccount({ kind: 'imap', email, name: email.split('@')[0]!, config: {}, secret: '{}' });
let n = 0;
/** A message in the Inbox, complete on this computer. */
function received(s: MailStore, accountId: string, heads: string[] = [], body = 'Hello', subject = `Mail ${++n}`) {
  const [id] = s.upsert(s.role(accountId, 'inbox').id, [{ remoteId: `r${++n}`, messageId: `<${n}@example.com>`, subject, from: { name: 'Ann', address: 'ann@example.com' }, to: [], received: Date.now(), size: 1, isRead: true, flag: 0, hasAttachments: false }]) as [number];
  s.saveBodies([{ id, raw: Buffer.from([`From: Ann <ann@example.com>`, 'To: me@example.com', `Subject: ${subject}`, `Message-ID: <${n}@example.com>`, 'Date: Tue, 22 Dec 2026 10:00:00 +1000', ...heads, '', body].join('\r\n')) }]);
  return id;
}

test('each account signs with its own signature, one for new messages and one for replies', async t => {
  const s = new MailStore(temp(t)), c = new Composer(s), work = account(s, 'work@example.com'), home = account(s, 'home@example.com');
  s.setSettings({ signatures: [{ id: 'long', name: 'Work', html: '<div>Work, long</div>' }, { id: 'short', name: 'Short', html: '<div>W.</div>' }, { id: 'home', name: 'Home', html: '<div>Love, me</div>' }], signatureFor: { [work]: { new: 'long', reply: 'short' }, [home]: { new: 'home', reply: null } } });
  const block = async (input: Parameters<Composer['create']>[0]) => /<div id="outlookout-signature">(.*?)<\/div><\/div>/.exec((await c.create(input)).html)?.[1]?.replace(/<.*?>/g, '') ?? null;
  assert.equal(await block({ mode: 'new', accountId: work }), 'Work, long'); assert.equal(await block({ mode: 'new', accountId: home }), 'Love, me');
  for (const mode of ['reply', 'forward'] as const) { assert.equal(await block({ mode, sourceId: received(s, work) }), 'W.'); assert.equal(await block({ mode, sourceId: received(s, home) }), null); }
  assert.equal(await block({ mode: 'new', accountId: account(s, 'later@example.com') }), null, 'an account added later doesn\'t send out another one\'s signature');
  s.close();
});

test('the signature people already chose stays in use for all their accounts, also when the index has to be made again', t => {
  const dir = temp(t); let s = new MailStore(dir); const a = account(s, 'a@example.com'), b = account(s, 'b@example.com'); received(s, a);
  const signatures = [{ id: 'one', name: 'One', html: 'One' }], before = { ...s.settings(), signatures, signatureNew: 'one', signatureReply: null } as object;
  delete (before as { signatureFor?: unknown }).signatureFor;
  const old = () => { s.setKv('settings', JSON.stringify(before)); s.saveProfile(); s.close(); }, want = { new: 'one', reply: null };
  old(); s = new MailStore(dir);
  assert.deepEqual([s.settings().signatureFor[a], s.settings().signatureFor[b], s.settings().signatures], [want, want, signatures]);
  assert.ok(!('signatureNew' in s.settings()), 'the old choice is gone');
  // Changed since: opening again must not bring the old choice back.
  s.setSettings({ signatureFor: { [a]: { new: null, reply: 'one' } } }); s.close(); s = new MailStore(dir);
  assert.deepEqual(s.settings().signatureFor, { [a]: { new: null, reply: 'one' } });
  // The readable copy still has the old form, and the index is lost before anything else was saved.
  old(); for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f)); rmSync(path.join(dir, 'backup'), { recursive: true, force: true });
  s = new MailStore(dir);
  assert.deepEqual([s.settings().signatureFor[a], s.settings().signatureFor[b]], [want, want]);
  s.close();
});

test('a message with nothing but a signature of several lines is not kept as a draft', async t => {
  assert.equal(unsigned('<p>Hi</p><div id="outlookout-signature"><div>A</div><div>B<div>C</div></div></div><div id="outlookout-quote">Q</div>'), '<p>Hi</p><div id="outlookout-quote">Q</div>');
  assert.equal(unsigned('<p>Hi</p>'), '<p>Hi</p>'); assert.equal(unsigned('a<div id="outlookout-signature"><div>never closed'), 'a');
  const s = new MailStore(temp(t)), c = new Composer(s), a = account(s, 'a@example.com');
  s.setSettings({ signatures: [{ id: 'x', name: 'X', html: '<div>Ann Example</div><div>Harbour Street 1</div>' }], signatureFor: { [a]: { new: 'x', reply: null } } });
  const d = await c.create({ mode: 'new', accountId: a }); c.save(d); await c.close(d.id);
  assert.equal(s.message(d.id), null);
  s.close();
});

test('several messages go along whole in one new message, without giving away who was on Bcc', async t => {
  const dir = temp(t); let s = new MailStore(dir); const c = new Composer(s), a = account(s, 'me@example.com');
  s.setSettings({ signatures: [{ id: 'r', name: 'R', html: '<div>Robin</div>' }], signatureFor: { [a]: { new: null, reply: 'r' } } });
  // Eight-bit text, lines ending the Unix way and a line that looks like the end of mail are all left as they are.
  const plain = received(s, a, ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit'], 'Grüße\r\n.\r\n--x--\r\nFrom here on', 'Plan: 1/2');
  const sent = received(s, a, ['Bcc: Secret Person <secret@example.com>,\r\n other@example.com'], 'Sent by me', '');
  const kept = s.createFolder(s.localId(), null, 'Old job'), own = s.insert(s.localId(), kept.id, { subject: 'Only here', from: { name: '', address: 'x@example.com' }, to: [], received: 5, size: 10, isRead: true, flag: 0, hasAttachments: false });
  s.saveBodies([{ id: own, raw: Buffer.from('From: x@example.com\r\nSubject: Only here\r\nMessage-ID: <own@example.com>\r\n\r\nThe only copy') }]);
  s.db.run('UPDATE messages SET received=? WHERE id=?', Date.now() + 1000, sent);
  const d = await c.create({ mode: 'forward', attach: [own, plain, sent], accountId: a });
  assert.deepEqual(d.attachments.map(f => [f.name, f.mime]), [['Message.eml', 'message/rfc822'], ['Plan_ 1_2.eml', 'message/rfc822'], ['Only here.eml', 'message/rfc822']]);
  assert.deepEqual([d.subject, d.to, d.sourceId], ['', [], null]); assert.match(d.html, /Robin/);

  c.save({ ...d, to: [{ name: '', address: 'ann@example.com' }] });
  const { outboxId } = await c.send(d.id), raw = s.raw(outboxId)!, files = (await parseMail(raw)).parts;
  assert.deepEqual(files.map(f => [f.name, f.mime]), d.attachments.map(f => [f.name, f.mime]));
  assert.ok(files[1]!.data.equals(s.raw(plain)!), 'byte for byte'); assert.ok(files[2]!.data.equals(s.raw(own)!));
  assert.equal((await parseMail(files[1]!.data)).text.trim(), 'Grüße\n.\n--x--\nFrom here on');
  assert.doesNotMatch(raw.toString('latin1'), /secret@example\.com|other@example\.com/); assert.match(s.raw(sent)!.toString(), /secret@example\.com/, 'the sender\'s own copy still says so');
  // Taken back and opened again, they are still the same files.
  assert.deepEqual((await c.recall(outboxId))!.attachments.map(f => [f.name, f.mime, f.size]), files.map(f => [f.name, f.mime, f.data.length]));

  // The attached copy is the same bytes as the message itself, which must still be known as a message if everything has to be put back.
  s.close(); for (const f of [...INDEXES, 'search.db']) rmSync(path.join(dir, f)); rmSync(path.join(dir, 'backup'), { recursive: true, force: true });
  s = new MailStore(dir); await s.reconcile(summarize);
  assert.deepEqual(s.db.all('SELECT subject FROM messages ORDER BY subject').map(m => m.subject), ['', '', 'Only here', 'Plan: 1/2']);
  s.close();
});

test('messages that aren\'t here or are too much are said to be, and nothing is made', async t => {
  const s = new MailStore(temp(t)), c = new Composer(s), a = account(s, 'me@example.com'), inbox = s.role(a, 'inbox').id;
  const [bare] = s.upsert(inbox, [{ remoteId: 'bare', subject: 'Not here', from: { name: '', address: 'a@example.com' }, to: [], received: 1, size: 5, isRead: true, flag: 0, hasAttachments: false }]) as [number];
  await assert.rejects(c.create({ mode: 'forward', attach: [received(s, a), bare] }), /"Not here" can't be attached/);
  s.db.run('UPDATE messages SET size=? WHERE id=?', 200 * 2 ** 20, bare);
  await assert.rejects(c.create({ mode: 'forward', attach: [received(s, a), bare] }), /more than 150 MB/);
  assert.equal(s.role(a, 'drafts').total, 0);
  s.close();
});
