import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bodyDocument, buildMail, hasRemoteImages, htmlToText, innerHtml, parseMail, summarize } from '../../src/engine/mime.ts';
import { readMailto } from '../../src/engine/compose.ts';

const html = (h: string) => parseMail(Buffer.from(`From: a@example.com\r\nSubject: x\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${h}`));
const me = { name: 'Zoë "Z" O\'Neil', address: 'zoe@example.com' };

test('active content is taken out of messages before they are shown', async () => {
  const p = await html(`<html><head><base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example"><link rel=stylesheet href="https://evil.example/x.css"><style>p{color:red}</style><title>t</title></head><body bgcolor="#eeeeff"><script>alert(1)</script><SCRIPT SRC=//evil.example/x.js></SCRIPT><iframe src="https://evil.example"></iframe><object data=x></object><form action="https://evil.example"><input name=p><button>Go</button></form><p>Hello</p></body></html>`);
  const doc = bodyDocument(p, 7, {}), body = innerHtml(p).body;
  assert.doesNotMatch(body, /<(script|iframe|object|form|input|button|base|meta|link)/i);
  assert.match(doc, /<p>Hello<\/p>/); assert.match(doc, /p\{color:red\}/); assert.match(doc, /background:#eeeeff/);
  assert.equal(doc.match(/<base/g)!.length, 1);
});
test('a style block cannot break out of its element', async () => { const p = await html('<style>a{}</style ><style>x</st</style>yle><script>1</script></style><p>ok</p>'); assert.doesNotMatch(bodyDocument(p, 1, {}), /<script/i); });
test('remote pictures are noticed; inline ones are served locally', async () => {
  assert.equal(hasRemoteImages(await html('<img src="https://t.example/p.gif">')), true);
  assert.equal(hasRemoteImages(await html('<td background=//t.example/b.png>')), true);
  assert.equal(hasRemoteImages(await html('<div style="background-image:url(\'http://t.example/a\')">')), true);
  assert.equal(hasRemoteImages(await html('<img src="cid:a@b"> <a href="https://x.example">x</a>')), false);
  assert.match(bodyDocument(await html('<img src="cid:a%20b@c">'), 9, {}), /src="lookout:\/\/mail\/9\/a%20b%40c"/);
});
test('in dark themes a message goes dark with readable colours, unless it paints its own background', async () => {
  const dark = async (h: string) => { const doc = bodyDocument(await html(h), 1, { dark: true }); return /html\{background:#1f1f1f/.test(doc) ? doc : null; };
  const outlook = (await dark('<style>p.MsoNormal{color:black;background:white} a{color:#0563C1!important}</style><body bgcolor="white"><p style="color:#1F497D;background-color:#FFFFFF">Hi</p><font color="navy">x</font><p>Type color:red here</p>'))!;
  assert.match(outlook, /p\.MsoNormal\{color:oklch\(from black max\(l,\.78\) c h\);background:none\}/);
  assert.match(outlook, /from #0563C1 max\(l,\.78\) c h\)!important/); assert.match(outlook, /style="color:oklch\(from #1F497D [^"]*;background:none"/);
  assert.match(outlook, /Type color:red here/, 'words in the message are left alone');
  for (const painted of ['<table bgcolor="#003049"><td>x</table>', '<div style="background:#eee">x</div>', '<style>body{background-color:navy}</style>x', '<td background="https://x.example/a.png">x', `<div style='background:url("a.png")'>x</div>`, '<body bgcolor=F0F0F0>x'])
    assert.equal(await dark(painted), null, painted);
  for (const plain of ['<p>x</p>', '<div style="background:transparent none repeat scroll 0% 0%">x</div>', '<body bgcolor=FFFFFF>x', '<p style="color:rgb(0, 0, 0)">x']) assert.ok(await dark(plain), plain);
  assert.match(bodyDocument(await html('<p style="color:navy">x'), 1, { dark: true, print: true }), /html\{background:#fff/);
  const t = Date.now(); await dark('<a style="color:(' .repeat(60_000)); assert.ok(Date.now() - t < 3000, `took ${Date.now() - t} ms`);
});
test('plain text is escaped and its links work', async () => {
  const p = await parseMail(Buffer.from('Subject: x\r\n\r\n<b>not bold</b> see https://example.com/a?b=1&c=2. or mail kim@example.com'));
  const { body } = innerHtml(p); assert.doesNotMatch(body, /<b>/); assert.match(body, /<a href="https:/); assert.match(body, /mailto:kim@example\.com/);
});
test('what is written comes back the same, with Bcc kept in the stored copy', async () => {
  const raw = await buildMail({ from: me, to: [{ name: 'Li, Wei', address: 'wei@example.com' }], cc: [], bcc: [{ name: '', address: 'quiet@example.com' }], subject: 'Überblick – 第1回\r\nX-Injected: yes', html: '<p>Zażółć 日本 😀</p><img src="data:image/png;base64,iVBORw0KGgo=">', importance: 2, readReceipt: true, files: [{ name: 'résumé 2026.pdf', mime: 'application/pdf', data: Buffer.from('pdf') }], inReplyTo: '<a@b>', references: ['<z@b>', '<a@b>'] });
  const p = await parseMail(raw), s = await summarize(raw);
  assert.equal(p.from.name, me.name); assert.deepEqual(p.to, [{ name: 'Li, Wei', address: 'wei@example.com' }]); assert.equal(p.bcc[0]!.address, 'quiet@example.com');
  assert.equal(p.header('x-injected'), null); assert.match(p.subject, /^Überblick – 第1回/); assert.match(p.html!, /Zażółć 日本 😀/);
  assert.equal(p.importance, 2); assert.equal(p.parts.find(x => !x.inline)!.name, 'résumé 2026.pdf'); assert.equal(p.parts.filter(x => x.inline).length, 1);
  assert.deepEqual([p.inReplyTo, p.references], ['<a@b>', ['<z@b>', '<a@b>']]); assert.equal(s.hasAttachments, true);
});
test('mailto links fill in a message but cannot attach files or inject markup', () => {
  const m = readMailto('mailto:kim@example.com?subject=Hi%20there&body=Line%201%0D%0A%3Cimg%20src=x%20onerror=y%3E&attach=/etc/passwd&cc=a@example.com');
  assert.deepEqual([m.to![0]!.address, m.subject, m.cc![0]!.address], ['kim@example.com', 'Hi there', 'a@example.com']); assert.doesNotMatch(m.html!, /<img/); assert.equal('attach' in m, false);
});
test('odd or broken mail never throws', async () => { for (const b of ['', '\0\0\0', 'no headers', 'Content-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\n', 'From: =?bad?x?=\r\nDate: nonsense\r\n\r\n', 'Subject: ' + 'a'.repeat(1e5) + '\r\n\r\nx']) { const s = await summarize(Buffer.from(b)); assert.ok(Number.isFinite(s.received)); } });
test('text extraction', () => assert.equal(htmlToText('<style>x{}</style><p>One&nbsp;two</p><div>Three<br>Four &amp; five&#33;</div>'), 'One two\nThree\nFour & five!'));
