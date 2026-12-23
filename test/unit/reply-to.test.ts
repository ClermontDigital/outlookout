import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Composer } from '../../src/engine/compose.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { display, isValid, misleads, token } from '../../src/renderer/compose/addresses.ts';

const TURNS = /[\u202A-\u202E\u2066-\u2069]/;

test('a reply goes where the message asks, with names that cannot turn an address around', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-reply-')), store = new MailStore(dir), composer = new Composer(store);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const id = store.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config: {}, secret: '{}' }), inbox = store.role(id, 'inbox').id;
  let n = 0;
  const reply = async (mode: 'reply' | 'replyAll', heads: string[]) => {
    const [src] = store.upsert(inbox, [{ remoteId: `r${++n}`, messageId: `<${n}@example.com>`, subject: 'Bill', from: { name: '', address: 'service@paypal.com' }, to: [], received: Date.now(), size: 1, isRead: true, flag: 0, hasAttachments: false }]) as [number];
    store.saveBodies([{ id: src, raw: Buffer.from([...heads, 'Subject: Bill', `Message-ID: <${n}@example.com>`, 'Date: Tue, 22 Dec 2026 10:00:00 +1000', '', 'Pay now'].join('\r\n')) }]);
    return composer.create({ mode, sourceId: src });
  };
  const bad = await reply('replyAll', ['From: "Pay\u202Elap" <service@paypal.com>', 'To: me@example.com, "Ann\u2066" <ann@example.com>', 'Reply-To: "\u202Eservice@paypal.com\u2069" <drop@evil.example>']);
  assert.deepEqual([bad.to, bad.cc], [[{ name: 'service@paypal.com', address: 'drop@evil.example' }], [{ name: 'Ann', address: 'ann@example.com' }]]);
  assert.doesNotMatch(bad.html, TURNS, 'nor in the quoted message');
  const blank = await reply('reply', ['From: Ann <ann@example.com>', 'To: me@example.com', 'Reply-To: "Nobody" <>']);
  assert.deepEqual(blank.to.map(a => a.address), ['ann@example.com'], 'a reply address that is empty is passed over');
});

test('a reply to someone whose account is also in this app goes to them, and reply all leaves nobody out', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-reply-')), store = new MailStore(dir), composer = new Composer(store);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const [sam, kim] = ['sam', 'kim'].map(n => store.addAccount({ kind: 'imap', email: `${n}@example.com`, name: n, config: {}, secret: '{}' })) as [string, string];
  let n = 0;
  const reply = async (account: string, mode: 'reply' | 'replyAll', from: string, to: string) => {
    const box = store.role(account, 'inbox').id, id = store.insert(account, box, { messageId: `<${++n}@example.com>`, subject: 'Dinner?', from: { name: '', address: from }, to: [], received: Date.now(), size: 1, isRead: true, flag: 0, hasAttachments: false });
    store.saveBodies([{ id, raw: Buffer.from([`From: ${from}`, `To: ${to}`, 'Subject: Dinner?', `Message-ID: <${n}@example.com>`, '', 'Hi'].join('\r\n')) }]);
    const d = await composer.create({ mode, sourceId: id }); return [d.to, d.cc].map(l => l.map(a => a.address));
  };
  assert.deepEqual(await reply(sam, 'reply', 'kim@example.com', 'sam@example.com'), [['kim@example.com'], []]);
  assert.deepEqual(await reply(sam, 'replyAll', 'bob@example.com', 'Sam@Example.com, kim@example.com, al@example.com'), [['bob@example.com'], ['kim@example.com', 'al@example.com']]);
  assert.deepEqual(await reply(kim, 'reply', 'kim@example.com', 'sam@example.com'), [['sam@example.com'], []], 'what Kim wrote herself carries on with whoever she wrote to');
  assert.deepEqual(await reply(store.localId(), 'reply', 'kim@example.com', 'bob@example.com'), [['bob@example.com'], []], 'an imported archive does not say whose it is, so every address here counts as one\'s own');
});

test('names that show somebody else\'s address are recognised', () => {
  const says = (name: string, address = 'drop@evil.example') => misleads({ name, address });
  for (const name of ['service@paypal.com', 'PayPal (service@paypal.com)', '"service@paypal.com"', 'service\uFF20paypal.com', '\u202Eservice@paypal.com', 'service @ paypal.com', 'drop@evil.example service@paypal.com', 'service@paypal.com.']) assert.ok(says(name), name);
  for (const name of ['', 'Ann', 'drop@evil.example', 'Drop@Evil.example', 'Ann (drop@evil.example)', '\u202Adrop@evil.example\u202C']) assert.ok(!says(name), name);
});

test('text-reversing marks are gone from shown names, and an address that has one is refused', () => {
  const a = { name: '\u202Emoc.lapyap\u202C \u2066Ann\u2069', address: 'ann@example.com' };
  assert.equal(token(a).name, 'moc.lapyap Ann'); assert.equal(display(a), 'moc.lapyap Ann <ann@example.com>');
  assert.ok(isValid('ann@example.com')); assert.ok(!isValid('\u202Eann@example.com'));
  assert.equal(token({ name: 'שלום \u200Fעולם', address: 'a@b.example' }).name, 'שלום \u200Fעולם', 'ordinary right-to-left names are left alone');
});
