import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { bodyDocument, buildMail, hasRemoteImages, htmlToText, innerHtml, parseMail, summarize, withDirections } from '../../src/engine/mime.ts';
import { direction } from '../../src/shared/direction.ts';
import { readMailto } from '../../src/engine/compose.ts';
import { canOpen, fileName, needsMark } from '../../src/shared/unsafe.ts';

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
  assert.match(bodyDocument(await html('<img src="cid:a%20b@c">'), 9, {}), /src="outlookout:\/\/mail\/9\/a%20b%40c"/);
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
test('Arabic and Hebrew mail reads from the right, unless the sender said otherwise', async () => {
  const body = async (s: string) => innerHtml(await html(s)).body, free = async (s: string) => bodyDocument(await html(s), 1, {}).includes('unicode-bidi:plaintext}:where');
  assert.equal(await body('<p>שלום לכולם!</p><p>Hello</p>'), '<div dir="auto"><p>שלום לכולם!</p><p>Hello</p></div>'); assert.ok(await free('<p>שלום</p>')); assert.ok(await free('<p>&#1513;&#1500;</p>'));
  // Said by the sender: kept, also when it stood on a tag that is left out.
  for (const s of ['<html dir="rtl"><body><p>שלום</p></body></html>', '<html><body dir=RTL><p>שלום</p></body></html>', '<html><body style="margin:0; direction : rtl"><p>שלום</p></body></html>']) { assert.match(await body(s), /^<div dir="rtl">/, s); assert.ok(!await free(s)); }
  for (const s of ['<p dir="ltr">שלום</p>', '<p style="direction:ltr">שלום</p>', '<style>p{direction:rtl}</style><p>שלום</p>']) { assert.doesNotMatch(await body(s), /^<div dir/, s); assert.ok(!await free(s), s); }
  assert.ok(await free('<div style="display:flex;flex-direction:column"><p>שלום</p></div>'), 'how boxes are laid out is something else');
  assert.doesNotMatch(await body('<body dir="rtl&quot; onclick=x"><p>x</p></body>'), /onclick|dir=/);
  // Everything else stays exactly as it was.
  assert.equal(await body('<p>Hello, how are you?</p>'), '<p>Hello, how are you?</p>');
});
test('mail that is sent says which paragraphs read from the right', () => {
  assert.equal(withDirections('<p>Hello</p><ul><li>one</li></ul>'), '<p>Hello</p><ul><li>one</li></ul>');
  assert.equal(withDirections('<p class="x">שלום, <b>Ana</b></p><p>Hello</p><p>12:30</p>'), '<p dir="rtl" class="x">שלום, <b>Ana</b></p><p dir="ltr">Hello</p><p>12:30</p>');
  assert.equal(withDirections('<ul><li>אחת</li><li>two</li></ul>'), '<ul dir="rtl"><li dir="rtl">אחת</li><li dir="ltr">two</li></ul>');
  assert.equal(withDirections('<p>שלום</p><div dir="ltr"><p>Quoted שלום</p></div>'), '<p dir="rtl">שלום</p><div dir="ltr"><p>Quoted שלום</p></div>', 'a quoted message is left alone');
});
test('a subject reads by its own first letter, not by that of Re:', () => {
  for (const [s, d] of [['Re: שלום Ana', 'rtl'], ['RE: FW: [3] مرحبا', 'rtl'], ['Fwd: Hello שלום', 'ltr'], ['Reply: שלום', 'ltr'], ['12:30 !', undefined], ['', undefined]] as const) assert.equal(direction(s), d, s);
});
test('text extraction', () => assert.equal(htmlToText('<style>x{}</style><p>One&nbsp;two</p><div>Three<br>Four &amp; five&#33;</div>'), 'One two\nThree\nFour & five!'));

test('what is left when something is taken out never makes a new tag', async () => {
  // What is right here is what a browser makes of it. test/ui/security.test.ts asks one, with thousands more.
  for (const [h, body] of [
    ['<<link>link rel=x><p>a</p>', '&lt;link rel=x><p>a</p>'], ['<<style>x</style>link rel=x>', '&lt;link rel=x>'], ['<<!-- -->link rel=x>', '&lt;link rel=x>'], ['<<!x>link rel=x>', '&lt;link rel=x>'],
    ['<p>a</p><link rel=x y=', '<p>a</p>'], ['<p>a</p><img src="x', '<p>a</p>'], ['<li<style></style>nk rel=x>', '<li<style>nk rel=x>'], ['<p title="<body>">a</p><link rel=x>', '<p title="<body>">a</p>'],
    ['<a\u00a0title="><link rel=x>">a</a>', '<a\u00a0title=">">a</a>'], ['<!--><link rel=x>a-->', 'a-->'], ['<xmp><a title="</xmp><link rel=x>">a</a>', '<a title="</xmp><link rel=x>">a</a>'], ['a<style>b<p>c', 'a'], ['<object><p>a', '<p>a'],
  ]) assert.equal(innerHtml(await html(h!)).body.trim(), body);
  assert.equal(innerHtml(await html('<p>1 < 2 and <b>3</b> > 2</p>')).body.trim(), '<p>1 &lt; 2 and <b>3</b> > 2</p>');
  assert.equal(htmlToText('<p title="a > b">if 1 < 2</p>'), 'if 1 < 2');
});
test('all of a message is shown, also when several pages were put into one', async () => {
  const { body } = innerHtml(await html('<html><head><title>t</title></head><body bgcolor=red><p>One</p></body></html><p>Two</p><html><body><p>Three</p></body></html>'));
  assert.deepEqual(body.match(/One|Two|Three/g), ['One', 'Two', 'Three']); assert.doesNotMatch(body, /<\/?(html|body|title)/);
});
test('making text lighter for a dark theme keeps it inside its own attribute', async () => {
  const doc = bodyDocument(await html('<p style=color:red onx=1>a</p><p style=\'color:red" onx="1\'>b</p><p style="font-family:&quot;Arial&quot;;color:red">c</p>'), 1, { dark: true });
  assert.match(doc, /<p style="color:oklch\(from red max\(l,\.78\) c h\)" onx=1>a/); assert.match(doc, /<p style="[^"]*">b/); assert.match(doc, /<p style="font-family:&#34;Arial&#34;;color:oklch\([^"]*\)">c/);
  assert.doesNotMatch(bodyDocument(await html(`<img src='cid:a%27onx=1'>`), 1, {}), /onx=1/);
});
test('a printed message is kept apart from the names and date above it', async () => {
  const doc = bodyDocument(await html('<style>.lk-head{display:none}</style></div></template></div></div><p>Hi</p>'), 1, { print: true, header: '<div class="lk-head">REAL</div>' });
  const inside = /<body><div class="lk-head">REAL<\/div><div class="lk-message"><div><template shadowrootmode="open">(.*)<\/template><\/div><\/div><\/body><\/html>$/s.exec(doc)?.[1];
  assert.match(inside!, /<p>Hi<\/p>/); assert.match(inside!, /\.lk-head\{display:none\}/); assert.doesNotMatch(inside!, /template/); assert.doesNotMatch(doc.slice(0, doc.indexOf('REAL')), /display:none/);
});
test('marks that turn text around are taken out of names and addresses', async () => {
  const p = await parseMail(Buffer.from('From: "\u202Emoc.lapyap@ecivres" <drop@evil.example>\r\nTo: "A\u2066b\u2069" <\u202Emoc@x.example>\r\nSubject: x\r\nContent-Type: application/octet-stream; name="fdp.\u202Efdp.exe"\r\nContent-Disposition: attachment\r\n\r\nx'));
  assert.deepEqual([p.from.name, p.to[0]!.name], ['moc.lapyap@ecivres', 'Ab']); assert.doesNotMatch(JSON.stringify([p.from, p.to, p.parts.map(x => x.name)]), /[\u202a-\u202e\u2066-\u2069]/);
});
test('only ordinary documents, pictures, recordings and archives open straight from a message', () => {
  for (const n of ['a.pdf', 'Plan.DOCX', 'old.xls', 'photo.JPG', 'talk.mp3', 'clip.mov', 'all.zip', 'Message.eml', 'a.b.csv', 'Übersicht 第1.pdf', 'invite.ics', 'x.pdf.', 'x.pdf ']) assert.equal(canOpen(n), true, n);
  for (const n of ['evil.reg', 'evil.reg.', 'evil.reg ', 'evil.inf. .', 'a.pdf.exe', 'a.pdf\u202Eexe', 'a.exe:x.pdf:$DATA', 'pdf', '.pdf', '', 'a', 'a.pdf\u00a0', ...'html htm svg xhtml mht docm xlsm xlsb pptm dotm slk iqy one xml rdp library-ms searchConnector-ms search-ms appref-ms application appinstaller website webloc inetloc fileloc tool command sh py pyw psm1 ps1 xbap mobileconfig theme themepack scf gadget ws wsf js vbs hta lnk url iso img vhd dmg pkg mpkg app applescript scpt terminal workflow jar msi exe com bat cmd scr cpl dll chm m3u ps swf ttf webarchive'.split(' ').map(x => `a.${x}`)].filter(x => x !== 'a.exe:x.pdf:$DATA')) assert.equal(canOpen(n), false, n);
  for (const n of ['old.doc', 'Plan.DOCX', 'sums.xls', 'talk.pps', 'letter.rtf', 'x.doc.']) assert.equal(needsMark(n), true, n);
  for (const n of ['a.pdf', 'photo.jpg', 'a.doc.pdf', 'doc']) assert.equal(needsMark(n), false, n);
  assert.equal(fileName('../../a\\b:c?.txt. .'), '_.._a_b_c_.txt'); assert.equal(fileName('...'), 'attachment');
});

/** Reads a message in a thread that is stopped when its time is up, since nothing else can interrupt slow code. */
const quickly = (h: string, seconds = 6) => new Promise<void>((ok, no) => {
  const w = new Worker(`const { workerData: d, parentPort } = require('node:worker_threads'); (async () => {
    const m = await import(d.mime), u = await import(d.unsafe), p = { html: d.h, text: d.h, parts: [] };
    m.previewOf(p); m.hasRemoteImages(p); m.bodyDocument(p, 1, {}); m.bodyDocument(p, 1, { dark: true }); m.bodyDocument({ ...p, html: null }, 1, {}); u.canOpen(d.h);
    await m.buildMail({ from: { name: '', address: 'a@b.example' }, to: [], cc: [], bcc: [], subject: '', html: d.h, importance: 1, readReceipt: false, files: [] }); parentPort.postMessage(1);
  })()`, { eval: true, workerData: { mime: new URL('../../src/engine/mime.ts', import.meta.url).href, unsafe: new URL('../../src/shared/unsafe.ts', import.meta.url).href, h } });
  const t = setTimeout(() => { void w.terminate(); no(new Error(`still running after ${seconds} seconds`)); }, seconds * 1000);
  w.on('message', () => { clearTimeout(t); void w.terminate(); ok(); }); w.on('error', e => { clearTimeout(t); no(e); });
});
const LONG = 600_000, many = (x: string) => x.repeat(LONG / x.length), gap = ' '.repeat(LONG);
for (const [what, h] of Object.entries({
  'openings': many('<'), 'line breaks that never close': many('<br'), 'comments that never close': many('<!--'), 'page starts': many('<body'), 'styles that never close': many('<style>'), 'objects that never close': many('<object>'), 'quotes that never close': many(`<a b="'`), 'pictures that never close': many('<img '),
  'a gap before an address': `<img src=${gap}>`, 'a gap inside a style': `<p style="background:url(${gap}">`, 'a gap between colours': `<p style="background:x${gap}y">`, 'a gap before a colour': `<td bgcolor=${gap}>`, 'dots and spaces': `a${many('. ')}x`,
})) test(`made to be slow: ${what}`, () => quickly(h));
test('made to be slow: a deeply nested message that is answered in Hebrew', () => {
  const deep = 60_000, html = `<p>שלום</p>${'<div>x'.repeat(deep)}${'</p>'.repeat(deep)}${'</div>y'.repeat(deep)}`, start = performance.now();
  assert.match(withDirections(html), /^<p dir="rtl">/); assert.ok(performance.now() - start < 3000, `${Math.round(performance.now() - start)} ms`);
});
