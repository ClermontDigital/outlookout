import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { buildMail, parseMail } from '../../src/engine/mime.ts';
import { asJson, header, split } from '../../src/engine/sync/graph-mime.ts';

const who = { name: 'Me', address: 'me@contoso.com' };
const build = (files: { name: string; mime: string; data: Buffer; cid?: string }[], html = '<p>See attached <img src="cid:logo@x"></p>') => buildMail({ from: who, to: [{ name: 'Jo', address: 'jo@x.co' }], cc: [], bcc: [{ name: '', address: 'secret@x.co' }], subject: 'Grüße', html, importance: 1, readReceipt: false, files, messageId: '<m1@contoso.com>', inReplyTo: '<parent@x.co>', references: ['<root@x.co>', '<parent@x.co>'] });

test('takes out only the largest attachments and leaves the rest untouched', async () => {
  const big = randomBytes(900_000), mid = randomBytes(400_000), small = Buffer.from('a,b\n1,2\n'), logo = randomBytes(700_000);
  const raw = await build([{ name: 'small.csv', mime: 'text/csv', data: small }, { name: 'Prüfung №1.pdf', mime: 'application/pdf', data: big }, { name: 'logo.png', mime: 'image/png', data: logo, cid: 'logo@x' }, { name: 'mid.bin', mime: 'application/octet-stream', data: mid }]);
  const r = (await split(raw, 700_000))!;
  assert.ok(r.rest.length <= 700_000);
  assert.deepEqual(r.files.map(f => [f.name, f.mime, f.inline, f.cid]).sort(), [['Prüfung №1.pdf', 'application/pdf', false, null], ['logo.png', 'image/png', true, 'logo@x']]);
  assert.ok(r.files.find(f => f.cid)!.data.equals(logo) && r.files.find(f => !f.cid)!.data.equals(big));
  const p = await parseMail(r.rest);
  assert.deepEqual([p.subject, p.inReplyTo, p.references, p.messageId, p.bcc[0]!.address, p.to[0]!.name], ['Grüße', '<parent@x.co>', ['<root@x.co>', '<parent@x.co>'], '<m1@contoso.com>', 'secret@x.co', 'Jo']);
  assert.match(p.html!, /See attached/);
  assert.deepEqual(p.parts.map(x => x.name).sort(), ['mid.bin', 'small.csv']);
  assert.ok(p.parts.find(x => x.name === 'mid.bin')!.data.equals(mid));
  assert.equal(header(r.rest, 'message-id'), '<m1@contoso.com>');
});

test('says so when a message can\'t be made smaller', async () => {
  assert.equal(await split(await build([], `<p>${'long '.repeat(100_000)}</p>`), 100_000), null);
  const signed = Buffer.from(`Subject: x\r\nContent-Type: multipart/signed;\r\n boundary=b\r\n\r\n--b\r\nContent-Type: application/zip\r\n\r\n${'A'.repeat(5000)}\r\n--b--\r\n`);
  assert.equal(await split(signed, 1000), null);
  assert.equal((await split(signed, 10_000))!.rest, signed);
});

test('copes with bare line feeds and boundaries that contain one another', async () => {
  const raw = Buffer.from(`Subject: x\nContent-Type: multipart/mixed; boundary=ab\n\n--ab\nContent-Type: multipart/alternative; boundary="abc"\n\n--abc\nContent-Type: text/plain\n\nhello\n--abc--\n\n--ab\nContent-Type: application/zip; name=z.zip\nContent-Transfer-Encoding: base64\n\n${Buffer.from('Z'.repeat(3000)).toString('base64')}\n--ab--\n`);
  const r = (await split(raw, 1000))!;
  assert.deepEqual([r.files[0]!.name, r.files[0]!.data.toString()], ['z.zip', 'Z'.repeat(3000)]);
  assert.equal((await parseMail(r.rest)).text.trim(), 'hello');
});

test('describes a finished message without leaving it a draft', async () => {
  const { message, files } = await asJson(await build([{ name: 'a.txt', mime: 'text/plain', data: Buffer.from('hi') }]), { isRead: true, flag: 1, importance: 2, categories: ['Red category'], received: Date.UTC(2026, 1, 3) });
  const props = Object.fromEntries((message.singleValueExtendedProperties as { id: string; value: string }[]).map(p => [p.id, p.value]));
  assert.deepEqual([props['Integer 0x0E07'], props['SystemTime 0x0E06'], props['String 0x1042'], props['String 0x1039']], ['1', '2026-02-03T00:00:00.000Z', '<parent@x.co>', '<root@x.co> <parent@x.co>']);
  assert.deepEqual([message.internetMessageId, message.importance, message.flag, files.length], ['<m1@contoso.com>', 'high', { flagStatus: 'flagged' }, 1]);
});
