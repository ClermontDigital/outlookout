import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { simpleParser } from 'mailparser';
import { Jobs } from '../../src/engine/importers/index.ts';
import { checksum, PstFile, signature } from '../../src/engine/importers/pst-file.ts';
import { DAMAGED, PstReader, RECOVERED, type PstItem } from '../../src/engine/importers/pst-items.ts';
import { streamPst } from '../../src/engine/importers/worker-client.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { Pim } from '../../src/engine/store/pim.ts';
import type { JobProgress } from '../../src/shared/types.ts';
import { ansi, bin, bool, int, PUBLIC, text, time, writePst, type Item, type Layout, type Props, type Pst } from '../support/pst-writer.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-pst-')); after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0; const save = (b: Buffer, name = `t${++n}.pst`) => { const p = path.join(dir, name); writeFileSync(p, b); return p; };
const SENT = Date.UTC(2015, 5, 9, 1, 2, 3), DAY = 86_400_000;
const person = (name: string, address: string, kind = 1): Props => ({ 0x3001: text(name), 0x3002: text('SMTP'), 0x3003: text(address), 0x39fe: text(address), 0xc15: int(kind) });
const note = (subject: string, more: Props = {}, rest: Partial<Item> = {}): Item => ({ props: { 0x1a: text('IPM.Note'), 0x37: text(subject), 0x39: time(SENT), 0xe06: time(SENT + 5000), 0xe07: int(1), 0x42: text('Ann'), 0x64: text('SMTP'), 0x65: text('ann@example.com'), 0x1000: text(`Body of ${subject}\r\n`), ...more }, to: [person('Bob', 'bob@example.com')], ...rest });
const read = (spec: Pst | Buffer) => { const r = new PstReader(save(Buffer.isBuffer(spec) ? spec : writePst(spec))); try { return { items: [...r.items()], plan: r.plan }; } finally { r.close(); } };
const mails = (items: PstItem[]) => items.filter(i => i.type === 'message');
const one = async (item: Item) => { const [m] = mails(read({ folders: [{ name: 'Inbox', items: [item] }] }).items); assert.ok(m, 'a message'); return { ...m, mail: await simpleParser(Buffer.from(m.raw), { skipImageLinks: true, skipTextToHtml: true, skipHtmlToText: true }), text: Buffer.from(m.raw).toString('latin1') }; };
const noise = (length: number, seed = 1) => { const b = Buffer.alloc(length); for (let i = 0; i < length; i++) { seed = (seed * 1103515245 + 12345) % 2147483648; b[i] = seed >> 16; } return b; };

test('all three layouts, all three kinds of scrambling, small and large attachments', async () => {
  const big = noise(9_000_000), small = noise(300);
  for (const layout of ['unicode', 'ansi', 'big'] as Layout[]) for (const crypt of [0, 1, 2] as const) {
    const files = [{ props: { 0x3701: bin(small), 0x3707: text('small.bin'), 0x3705: int(1) } }, ...crypt === 2 || layout === 'ansi' ? [{ props: { 0x3701: bin(big), 0x3707: text('big.bin'), 0x3705: int(1) } }] : []];
    const { items, plan } = read({ layout, crypt, folders: [{ name: 'Inbox', items: [note('First', {}, { files }), ...Array.from({ length: 60 }, (_, i) => note(`Number ${i}`))], folders: [{ name: 'Café' }] }, { name: 'Projects' }] }), label = `${layout} ${crypt}`;
    assert.equal(plan.damaged, false, label); assert.deepEqual(items.filter(i => i.type === 'folder').map(i => i.path.join('/')).sort(), ['Inbox', 'Inbox/Café', 'Projects'], label);
    const got = mails(items); assert.equal(got.length, 61, label); assert.ok(got.every(m => !m.damaged), label); assert.deepEqual([got[0]!.meta.subject, got[0]!.meta.from, got[0]!.meta.to, got[0]!.meta.received], ['First', { name: 'Ann', address: 'ann@example.com' }, [{ name: 'Bob', address: 'bob@example.com' }], SENT + 5000], label);
    const mail = await simpleParser(Buffer.from(got[0]!.raw)); assert.equal(mail.text!.trim(), 'Body of First', label); assert.equal(mail.date!.getTime(), SENT); assert.deepEqual(mail.attachments.map(a => [a.filename, createHash('md5').update(a.content).digest('hex')]), files.map(f => [f.props[0x3707]!.data.toString('utf16le'), createHash('md5').update(f.props[0x3701]!.data).digest('hex')]), label);
  }
});

test('the files our tests build are ones another reader understands too', () => {
  const lib = createRequire(import.meta.url).resolve('pst-extractor'), script = `const f = new (require(${JSON.stringify(lib)}).PSTFile)(process.argv[1]), inbox = f.getRootFolder().getSubFolders()[0].getSubFolders()[0], m = inbox.getNextChild(); console.log(JSON.stringify([inbox.displayName, m.subject, m.body.trim(), m.sentRepresentingName, m.numberOfRecipients, m.getRecipient(0).smtpAddress, m.getAttachment(0).longFilename]))`;
  for (const layout of ['unicode', 'ansi'] as Layout[]) for (const crypt of [0, 1] as const) { // in a process of its own, as it can loop for ever
    const file = save(writePst({ layout, crypt, names: [[APPT, 0x820d], [PUBLIC, 'Keywords']], folders: [{ name: 'Inbox', items: [note('Hello', {}, { files: [{ props: { 0x3701: bin(Buffer.from('abc')), 0x3707: text('a.txt'), 0x3705: int(1) } }] })] }] }));
    assert.deepEqual(JSON.parse(spawnSync(process.execPath, ['-e', script, file], { encoding: 'utf8', timeout: 20_000 }).stdout || 'null'), ['Inbox', 'Hello', 'Body of Hello', 'Ann', 1, 'bob@example.com', 'a.txt'], `${layout} ${crypt}`);
  }
});

test('what a message carries: state, people, headers, threads', async () => {
  const headers = 'Received: from a by b; Tue, 9 Jun 2015 01:02:08 +0000\r\nX-Custom: kept\r\nFrom: "Real Name" <real@example.com>\r\nTo: Bob <bob@example.com>, Cy <cy@example.com>\r\nSubject: other\r\nMessage-ID: <1@example.com>\r\nReferences: <a@x> <b@x>\r\nIn-Reply-To: <b@x>\r\nContent-Type: text/plain\r\nMIME-Version: 1.0\r\n';
  const ex = (name: string, kind: number, smtp = ''): Props => ({ 0x3001: text(name), 0x3002: text('EX'), 0x3003: text(`/O=ORG/OU=X/CN=RECIPIENTS/CN=${name}`), 0xc15: int(kind), ...smtp ? { 0x39fe: text(smtp) } : {} } as Props);
  const m = await one(note('\x01\x05Re: Größe 東京', { 0x7d: text(headers), 0x64: text('EX'), 0x65: text('/O=ORG/CN=ANN'), 0x42: text('Ann'), 0xe07: int(0), 0x17: int(2), 0x1090: int(2), 0x1081: int(103) }, { to: [ex('Bob', 1), ex('Cy', 1), ex('Di', 2, 'di@example.com'), ex('Eve', 3), person("'fay@example.com'", 'fay@example.com', 2)] }));
  assert.equal(m.mail.subject, 'Re: Größe 東京'); assert.deepEqual([m.meta.isRead, m.meta.importance, m.meta.flag, m.meta.isAnswered, m.meta.isForwarded, m.meta.isDraft], [false, 2, 1, true, false, false]);
  assert.deepEqual(m.meta.from, { name: 'Ann', address: 'real@example.com' }, 'the Exchange name is replaced from the headers'); assert.deepEqual(m.meta.to.map(a => a.address), ['bob@example.com', 'cy@example.com']); assert.deepEqual(m.meta.cc, [{ name: 'Di', address: 'di@example.com' }, { name: 'fay@example.com', address: 'fay@example.com' }]); assert.deepEqual(m.meta.bcc, [{ name: 'Eve', address: '' }]);
  assert.match(m.text, /^Received: from a by b; Tue, 9 Jun 2015 01:02:08 \+0000\r\nX-Custom: kept\r\n/); assert.equal(m.text.match(/^(from|subject|content-type):/gim)!.length, 3); assert.deepEqual([m.meta.messageId, m.meta.inReplyTo, m.meta.references], ['<1@example.com>', '<b@x>', ['<a@x>', '<b@x>']]);
  assert.match(m.text, /^Importance: high/m); assert.match(m.text, /^[\x00-\x7f]*$/, 'headers are plain ASCII');
});

test('a header line can not be smuggled in', async () => { const m = await one(note('Hi\r\nBcc: evil@example.com\r\n\r\nX', { 0x42: text('A\r\nX-Evil: 1') })); assert.doesNotMatch(m.text.split('\r\n\r\n')[0]!, /^(bcc|x-evil):/im); assert.equal(m.mail.subject, 'Hi Bcc: evil@example.com X'); });

test('bodies: HTML in any character set, plain text, rich text', async () => {
  let m = await one(note('a', { 0x1013: bin(Buffer.from('<html><head><meta charset="windows-1251"></head><body>\xcf\xf0\xe8\xe2\xe5\xf2</body></html>', 'latin1')), 0x3fde: int(1251) })); assert.match(m.mail.html as string, /Привет/); assert.match(m.mail.html as string, /charset="utf-8"/); assert.match(m.mail.text!, /Body of a/);
  m = await one(note('b', { 0x1013: bin(Buffer.from('<p>Größe</p>')), 0x3fde: int(1252) })); assert.match(m.mail.html as string, /Größe/, 'UTF-8 whatever the file says');
  const { 0x1000: _, ...bare } = note('c').props; m = await one({ props: { ...bare, 0x1009: bin(Buffer.concat([u32(64 + 12), u32(64), Buffer.from('MELA'), u32(0), Buffer.from('{\\rtf1\\ansi\\fromtext {\\fonttbl{\\f0 A;}}\\f0 Caf\\\'e9\\par two}'.padEnd(64))])) } }); assert.equal(m.mail.text!.trim().replace(/\r?\n/g, '|'), 'Café|two');
  const old = read({ layout: 'ansi', folders: [{ name: 'Inbox', items: [note('x', { 0x37: ansi(Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67])), 0x3ffd: int(932) })] }] }); assert.equal(mails(old.items)[0]!.meta.subject, 'テスト');
});

test('attachments: pictures in the text, attached messages, links, awkward names', async () => {
  const inner = note('Inner', {}, { files: [{ props: { 0x3705: int(5), 0x3001: text('x') }, message: note('Innermost') }] });
  const m = await one(note('outer', { 0x1013: bin(Buffer.from('<img src="cid:pic@1">')), 0x3fde: int(65001) }, { files: [{ props: { 0x3701: bin(Buffer.from('PNG')), 0x3707: text('p.png'), 0x3712: text('pic@1'), 0x3705: int(1) } }, { props: { 0x3705: int(5), 0x3001: text('Inner') }, message: inner }, { props: { 0x3705: int(2), 0x3707: text('plan.docx'), 0x370d: text('\\\\server\\plans\\plan.docx') } }, { props: { 0x3701: bin(Buffer.from('x')), 0x3707: text('Übersicht "März".pdf'), 0x3705: int(1) } }] }));
  const files = m.mail.attachments; assert.deepEqual(files.map(f => [f.filename, f.contentType, f.cid ?? '', f.related ?? false]), [['p.png', 'image/png', 'pic@1', true], ['Inner.eml', 'message/rfc822', '', false], ['plan.docx.txt', 'text/plain', '', false], ['Übersicht "März".pdf', 'application/pdf', '', false]]);
  assert.match(files[2]!.content.toString(), /\\\\server\\plans\\plan\.docx/); const deep = await simpleParser(files[1]!.content); assert.equal(deep.subject, 'Inner'); assert.equal((await simpleParser(deep.attachments[0]!.content)).subject, 'Innermost');
});

const APPT = '0220060000000000c000000000000046', COMMON = '0820060000000000c000000000000046', PEOPLE = '0420060000000000c000000000000046', TASKS = '0320060000000000c000000000000046';
const u32 = (x: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(x >>> 0); return b; }, u16 = (x: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(x); return b; };
const minutes = (t: number) => u32((t + 11_644_473_600_000) / 60_000), names: Pst['names'] = [[APPT, 0x820d], [APPT, 0x820e], [APPT, 0x8215], [APPT, 0x8208], [APPT, 0x8216], [APPT, 0x8223], [APPT, 0x8234], [COMMON, 0x8503], [COMMON, 0x8501], [PEOPLE, 0x8083], [TASKS, 0x8105], [TASKS, 0x811c], [PUBLIC, 'Keywords']];
const pim: Pst = { names, folders: [
  { name: 'Calendar', kind: 'IPF.Appointment', items: [
    { props: { 0x1a: text('IPM.Appointment'), 0x37: text('Stand-up'), 0x8000: time(Date.UTC(2015, 9, 20, 8)), 0x8001: time(Date.UTC(2015, 9, 20, 8, 30)), 0x8003: text('Room 1'), 0x8005: bool(true), 0x8006: text('(UTC+00:00) Dublin, Edinburgh, Lisbon, London'), 0x8007: bool(true), 0x8008: int(10),
      // Every Tuesday, 9 to 9:30 in London, five times; the 3rd left out and the 10th moved to 2 pm.
      0x8004: bin(Buffer.concat([u16(0x3004), u16(0x3004), u16(0x200b), u16(1), u16(0), u32(0), u32(1), u32(0), u32(4), u32(0x2022), u32(5), u32(0), u32(2), minutes(Date.UTC(2015, 10, 3)), minutes(Date.UTC(2015, 10, 10)), u32(1), minutes(Date.UTC(2015, 10, 10)), minutes(Date.UTC(2015, 9, 20)), minutes(Date.UTC(2015, 10, 17)), u32(0x3006), u32(0x3009), u32(540), u32(570),
        u16(1), minutes(Date.UTC(2015, 10, 10, 14)), minutes(Date.UTC(2015, 10, 10, 15)), minutes(Date.UTC(2015, 10, 10, 9)), u16(1), u16(6), u16(5), Buffer.from('Later')])) } },
    { props: { 0x1a: text('IPM.Appointment'), 0x37: text('Holiday'), 0x8000: time(Date.UTC(2015, 11, 25)), 0x8001: time(Date.UTC(2015, 11, 26)), 0x8002: bool(true), 0x8006: text('(UTC) Dublin, Edinburgh, Lisbon, London') } }] },
  { name: 'Contacts', kind: 'IPF.Contact', items: [{ props: { 0x1a: text('IPM.Contact'), 0x3001: text('Ann Lee'), 0x3a16: text('Lee & Co'), 0x3a1c: text('0400 000 000'), 0x8009: text('ann@example.com') } }] },
  { name: 'Tasks', kind: 'IPF.Task', items: [{ props: { 0x1a: text('IPM.Task'), 0x37: text('Call Bob'), 0x800a: time(Date.UTC(2015, 6, 1)), 0x800b: bool(true) } }] },
  { name: 'Inbox', items: [note('tagged', { 0x800c: { type: 0x101f, data: Buffer.concat([u32(2), u32(12), u32(16), Buffer.from('AB', 'utf16le'), Buffer.from('CD', 'utf16le')]) } })] },
  { name: 'Hidden', hidden: true, items: [note('no')] }, { name: 'Quick Step Settings', kind: 'IPF.Configuration', items: [note('no')] }] };

test('calendar, contacts and tasks', () => {
  const { items } = read(pim), [first, second] = items.filter(i => i.type === 'events'), series = first!.events, holiday = second!.events, at = (y: number, m: number, d: number, h = 0, min = 0) => Date.UTC(y, m, d, h, min);
  assert.deepEqual(series.map(e => [e.subject, e.start, e.end, e.day]), [['Stand-up', at(2015, 9, 20, 8), at(2015, 9, 20, 8, 30), undefined], ['Later', at(2015, 10, 10, 14), at(2015, 10, 10, 15), at(2015, 10, 10) / DAY]]); assert.deepEqual(first!.series, { rule: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=TU;WKST=SU;UNTIL=20151117', zone: 'Europe/Dublin', skip: [at(2015, 10, 3) / DAY] }); assert.equal(second!.series, undefined); assert.equal(series[0]!.location, 'Room 1'); assert.equal(series[0]!.reminderMinutes, 10);
  assert.deepEqual([holiday[0]!.allDay, new Date(holiday[0]!.start).toDateString(), new Date(holiday[0]!.end).toDateString(), new Date(holiday[0]!.start).getHours()], [true, 'Fri Dec 25 2015', 'Sat Dec 26 2015', 0]);
  const c = items.find(i => i.type === 'contact')!.contact, t = items.find(i => i.type === 'task')!.task; assert.deepEqual([c.name, c.company, c.emails, c.phones], ['Ann Lee', 'Lee & Co', ['ann@example.com'], [{ label: 'Mobile', number: '0400 000 000' }]]); assert.deepEqual([t.subject, new Date(t.due!).toDateString(), t.done], ['Call Bob', 'Wed Jul 01 2015', true]);
  assert.deepEqual(mails(items).map(m => [m.meta.subject, m.meta.categories]), [['tagged', ['AB', 'CD']]]); assert.deepEqual(items.filter(i => i.type === 'folder').map(i => i.path[0]), ['Inbox']);
});

const many = (layout: Layout = 'unicode'): Pst => ({ layout, crypt: 1, folders: [{ name: 'Inbox', items: Array.from({ length: 300 }, (_, i) => note(`Number ${i}`, { 0x1000: text(`${i} `.repeat(400)) })) }, { name: 'Sent Items', items: Array.from({ length: 50 }, (_, i) => note(`Sent ${i}`)) }] });
const zero = (b: Buffer, at: number, n = 512) => b.fill(0, at, at + n), u64 = (b: Buffer, o: number) => Number(b.readBigUInt64LE(o));
test('damaged files: a lost header or index changes nothing, and a broken part costs only what was in it', () => {
  for (const layout of ['unicode', 'big'] as Layout[]) {
    const good = writePst(many(layout)), want = read(Buffer.from(good)).items.map(i => i.type === 'message' ? `${i.path} ${i.meta.subject} ${Buffer.from(i.raw).toString('base64')}` : i.type), size = layout === 'big' ? 4096 : 512;
    for (const [what, harm] of [['header', (b: Buffer) => zero(b, 0, 1024)], ['folder index root', (b: Buffer) => zero(b, u64(b, 224), size)], ['block index root', (b: Buffer) => zero(b, u64(b, 240), size)], ['both', (b: Buffer) => { zero(b, u64(b, 224), size); zero(b, u64(b, 240), size); }]] as const) {
      const b = Buffer.from(good); harm(b); const r = read(b); assert.equal(r.plan.damaged, true, what);
      assert.deepEqual(r.items.map(i => i.type === 'message' ? `${i.path} ${i.meta.subject} ${Buffer.from(i.raw).toString('base64')}` : i.type).sort(), [...want].sort(), `${layout} ${what}`); assert.ok(mails(r.items).every(m => !m.damaged), `${layout} ${what}`);
    }
  }
});
test('damaged files: nothing altered is ever passed off as whole', () => {
  const good = writePst(many()), whole = new Set(mails(read(Buffer.from(good)).items).map(m => Buffer.from(m.raw).toString('base64'))); let kept = 0, marked = 0;
  for (let round = 0; round < 12; round++) {
    const b = Buffer.from(good); if (round % 3 === 2) { const cut = b.subarray(0, Math.floor(b.length * (round + 1) / 13)); check(cut); continue; }
    for (let i = 0; i < 4 * (round + 1); i++) { const at = 1024 + Math.floor(noise(4, round * 1000 + i).readUInt32LE(0) / 2 ** 32 * (b.length - 1536)); noise(200, i + 7).copy(b, at); } check(b);
  }
  function check(b: Buffer) { let r; try { r = read(b); } catch (e) { assert.match((e as Error).message, /damaged|not an Outlook/); return; } for (const m of mails(r.items)) { if (whole.has(Buffer.from(m.raw).toString('base64'))) kept++; else { assert.ok(m.damaged, `${m.meta.subject} is altered but not marked`); assert.ok(m.meta.categories!.includes(DAMAGED)); marked++; } } }
  assert.ok(kept > 1500, `${kept} kept`); assert.ok(marked > 10, `${marked} marked`);
});
test('damaged files: an earlier version of something is marked, however sound it looks', () => {
  const good = writePst(many()), count = (b: Buffer, unmarked: boolean) => { const n = new Map<string, number>(); for (const m of mails(read(b).items)) if (!unmarked || !m.damaged) { const k = Buffer.from(m.raw).toString('base64'); n.set(k, (n.get(k) ?? 0) + 1); } return n; }, whole = count(Buffer.from(good), false);
  const leaves = (page: number): number[] => good[page + 491] ? Array.from({ length: good[page + 488]! }, (_, i) => leaves(u64(good, page + i * 24 + 16))).flat() : [page], nodes = leaves(u64(good, 224)), blocks = leaves(u64(good, 240));
  // The first item on this page once had what is now the content of the second. Both that page and that content were given up long ago, but are still in the file.
  const page = nodes.find(p => [0, 32].every(o => (good.readUInt32LE(p + o) & 31) === 4 && good.readUInt32LE(p + o + 24) === good.readUInt32LE(nodes[2]! + 24)))!, row = blocks.flatMap(p => Array.from({ length: good[p + 488]! }, (_, i) => p + i * 24)).find(r => u64(good, r) === u64(good, page + 40))!;
  const length = Math.ceil((good.readUInt16LE(row + 16) + 16) / 64) * 64, id = 40_000_000, block = Buffer.from(good.subarray(u64(good, row + 8), u64(good, row + 8) + length)); block.writeUInt16LE(signature(good.length, id), length - 14); block.writeBigUInt64LE(BigInt(id), length - 8);
  const old = Buffer.from(good.subarray(page, page + 512)); old.writeBigUInt64LE(BigInt(id), 8); old.writeBigUInt64LE(1n, 504); old.writeUInt32LE(checksum(old.subarray(0, 496)), 500);
  let marked = 0; for (const lost of [[page], [page, blocks[0]!], [page, blocks.at(-1)!], [page, u64(good, 224), blocks[0]!], [page, u64(good, 224), blocks.at(-1)!], [page, u64(good, 224), u64(good, 240)]]) {
    const b = Buffer.concat([good, block, Buffer.alloc((512 - length % 512) % 512), old]); for (const p of lost) zero(b, p);
    for (const [k, n] of count(b, true)) assert.ok(n <= (whole.get(k) ?? 0), `${lost.length} pages lost: ${Buffer.from(k, 'base64').toString().slice(0, 200)}`); marked += mails(read(b).items).filter(m => m.damaged).length;
  }
  assert.ok(marked > 2, `${marked} marked`);
});
test('damaged files: a broken compressed part costs one item, not the file', () => {
  const b = writePst({ ...many('big'), crypt: 0 }), whole = mails(read(Buffer.from(b)).items).length; let broken = 0; // 789c starts compressed data; its trailer is left alone, but its checksum is emptied so that it is believed
  for (let at = 8192; at < b.length && broken < 5; at += 512) if (b.readUInt16BE(at) === 0x789c) { b.fill(0xff, at + 2, at + 40); for (let end = at + 512; end <= b.length; end += 512) { const cb = b.readUInt16LE(end - 24); if (cb && Math.ceil((cb + 24) / 512) * 512 === end - at) { b.writeUInt32LE(0, end - 20); broken++; break; } } at += 512 * 20; }
  const { items } = read(b); assert.ok(broken >= 3, `${broken}`); assert.ok(mails(items).length >= whole - broken, `${mails(items).length} of ${whole}`); assert.ok(items.some(i => i.type === 'bad' || i.type === 'message' && i.damaged));
});
test('mail whose folder is gone goes into a folder of its own', () => {
  const b = writePst({ folders: [{ name: 'Inbox', items: [note('orphan')] }] }), f = new PstFile(save(b)), inbox = f.children(f.children(0x122, 2)[0]!, 2)[0]!; f.close();
  const page = u64(b, 224), sheet = b.subarray(page, page + 512); let hit = false; for (let o = 0; o < 488; o += 32) if (sheet.readUInt32LE(o) === inbox) { sheet.writeUInt32LE(inbox + 32 * 5000, o); hit = true; } // the folder's entry now has another number, and the page fails its checksum
  assert.ok(hit); const { items } = read(b); assert.deepEqual(mails(items).map(m => [m.path, m.meta.subject]), [[[RECOVERED], 'orphan']]);
});

test('hostile files: loops, wild numbers and random bytes end quickly', () => {
  const started = Date.now(), unicode = writePst(many()), big = writePst(many('big')); let opened = 0, good = unicode;
  for (let round = 0; round < 150; round++) { // checksums left as empty, so that the reader has to believe what it sees
    good = round % 2 ? big : unicode; const page = round % 2 ? 4096 : 512, b = Buffer.from(good), r = noise(400, round + 1); for (let i = 0; i < 40; i++) b[1024 + r.readUInt32LE(i * 8) % (b.length - 1024)] = r[i * 8 + 5]!;
    if (round % 3 === 0) { const at = u64(b, 224); b.writeUInt32LE(0, at + (page === 512 ? 500 : 4076)); b.writeBigUInt64LE(BigInt(at), at + 16); b[at + (page === 512 ? 491 : 4061)] = 5; } if (round % 5 === 0) for (let i = 0; i < 8; i++) b.writeUInt32LE(r.readUInt32LE(i * 4), 184 + i * 8);
    try { read(b); opened++; } catch (e) { assert.match((e as Error).message, /damaged|not an Outlook|too|overwritten|missing/i, (e as Error).stack); }
  }
  assert.ok(opened > 75, `${opened} opened`); assert.ok(Date.now() - started < 40_000, `${Date.now() - started} ms`);
  for (const b of [Buffer.alloc(0), Buffer.from('!BDN'), Buffer.alloc(5000), noise(100_000), Buffer.concat([good.subarray(0, 1024), noise(100_000)])]) assert.throws(() => read(b), /damaged|not an Outlook/);
});

test('hostile messages: megabytes made to trip up a pattern take no longer than any others', () => {
  const x = (s: string, n = 3e6) => s.repeat(Math.ceil(n / s.length)), rtf = (s: string) => bin(Buffer.concat([u32(s.length + 12), u32(s.length), Buffer.from('MELA'), u32(0), Buffer.from(s, 'latin1')]));
  const rich = (s: string): Item => { const { 0x1000: _, ...bare } = note('rtf').props; return { props: { ...bare, 0x1009: rtf(`{\\rtf1${s}`) } }; }, html = (s: string) => note('html', { 0x1013: bin(Buffer.from(s)), 0x3fde: int(65001) }), head = (s: string) => note('head', { 0x7d: text(s) });
  const cases: Record<string, Item> = {
    'meta tags never closed': html(x('<meta')), 'meta tags with a character set': html(x('<meta charset=')), 'zeros before the end of HTML': html(`${x('\0')}x`), 'zeros before the end of text': note('a', { 0x1000: text(`${x('\0')}x`) }), 'zeros in a subject': note(`${x('\0')}x`), 'lines just short enough': note('a', { 0x1000: text(x(`${'a'.repeat(898)}\n`)) }), 'words just short enough': note(x(`${'a'.repeat(198)} `)),
    'at signs in the list of people': note('a', { 0xe04: text(`${x('@')} x`) }), 'a million people': note('a', { 0xe04: text(x('a;')) }), 'spaces in a header': head(`X-A:${x(' ')}x\u2028y`), 'angle brackets': head(`From: ${x('<')}`), 'round brackets': head(`From: ${x('(')}`), 'quotes': head(`From: "${x('\\"')}`), 'brackets in quotes': head(`From: "${x('<', 49_000)}" <a@b.example>`), 'spaces around a name': head(`From: ${x('" ', 49_000)}x <a@b.example>`),
    'RTF font lists': rich(x('{\\fonttbl')), 'RTF fonts': rich(`{\\fonttbl${x('\\f1 ')}}}a`), 'RTF colour lists': rich(x('{\\colortbl')), 'RTF colours': rich(`{\\colortbl${x('\\red')}}${x('\\cf1 a')}`), 'RTF as one long text': rich(x('a')),
    'at signs in a contact': { props: { 0x1a: text('IPM.Contact'), 0x3001: text('A'), 0x3003: text(`${x('@')} `), 0x39fe: text(`${x('@')} `) } }, 'the notes of an entry': { props: { 0x1a: text('IPM.Appointment'), 0x37: text('A'), 0x60: time(SENT), 0x61: time(SENT + 1), 0x1013: bin(Buffer.from(x('<meta'))), 0x3fde: int(65001) } },
  };
  for (const [name, item] of Object.entries(cases)) {
    const file = save(writePst({ names, folders: [{ name: 'Inbox', items: [item] }] })), started = performance.now(), r = new PstReader(file); let got: PstItem[]; try { got = [...r.items()]; } finally { r.close(); }
    const took = performance.now() - started; assert.ok(took < 5000, `${name}: ${Math.round(took)} ms`); assert.ok(got.every(i => i.type !== 'bad' && !('damaged' in i && i.damaged)), name);
  }
});

test('names and addresses in a header are told apart', async () => {
  const bare = { ...note('a').props }; for (const id of [0x42, 0x64, 0x65, 0x5d01, 0x5d02, 0xc1a, 0xc1e, 0xc1f]) delete bare[id];
  const m = await one({ props: { ...bare, 0x7d: text('From: "Smith, \\"Al\\" <x>" <al@example.com>\r\nTo: bo@example.com (Bo), Cy <cy@example.com>; <di@example.com>, "Unclosed, Ed <ed@example.com>\r\nCc: undisclosed-recipients:;\r\n\r\n') } });
  assert.deepEqual(m.meta.from, { name: 'Smith, "Al" <x>', address: 'al@example.com' }); assert.deepEqual(m.meta.to.map(a => `${a.name}|${a.address}`), ['Bo|bo@example.com', 'Cy|cy@example.com', 'di@example.com|di@example.com', 'Ed|ed@example.com']); assert.deepEqual(m.meta.cc, []);
});

const fresh = () => { const store = new MailStore(path.join(dir, `store-${++n}`)), jobs: JobProgress[] = [], work = new Jobs(store, j => jobs.push(j)); return { store, jobs, work, run: async (...files: string[]) => { const id = work.startImport('pst', files); await work.idle(); return jobs.filter(j => j.id === id).at(-1)!; }, tree: () => Object.fromEntries(store.folders(store.localId()).filter(f => f.total).map(f => [store.folderPath(f.id).join('/'), f.total])) }; };
test('a whole import through the worker, twice, leaving the original untouched', async () => {
  const s = fresh(), spec = many(); spec.folders.push(...pim.folders); spec.names = pim.names; spec.password = 12345; const file = save(writePst(spec), 'Old mail.pst'); utimesSync(file, 1000, 1000); const before = createHash('md5').update(readFileSync(file)).digest('hex');
  let end = await s.run(file); assert.equal(end.state, 'done', end.message); assert.equal(end.message, 'Imported 351 messages, 2 calendar entries, 1 contact and 1 task.'); assert.deepEqual(s.tree(), { 'Old mail/Inbox': 301, 'Old mail/Sent Items': 50 }); assert.equal(end.total, 351);
  const cal = new Pim(s.store), at = (m: number, d: number, h: number, min = 0) => Date.UTC(2015, m, d, h, min), days = () => cal.events(at(8, 1, 0), at(10, 30, 0)).map(e => [e.subject, e.start, e.end]);
  assert.deepEqual(days(), [['Stand-up', at(9, 20, 8), at(9, 20, 8, 30)], ['Stand-up', at(9, 27, 9), at(9, 27, 9, 30)], ['Later', at(10, 10, 14), at(10, 10, 15)], ['Stand-up', at(10, 17, 9), at(10, 17, 9, 30)]], 'summer time ends between the first two');
  assert.equal(s.store.db.get('SELECT COUNT(*) n FROM events')!.n, 3, 'a series is kept as one'); assert.equal(cal.dueReminders(Date.now()).length, 0, 'no reminders for things long past');
  const { repeat, changed, zone } = cal.eventSeries(cal.events(at(9, 20, 0), at(9, 21, 0))[0]!.id); assert.deepEqual([repeat!.every, repeat!.days, repeat!.until, changed, zone], ['week', [2], '2015-11-17', 2, 'Europe/Dublin']);
  end = await s.run(file); assert.equal(end.message, 'Nothing new was found. 355 duplicates were left out.'); assert.deepEqual(s.tree(), { 'Old mail/Inbox': 301, 'Old mail/Sent Items': 50 });
  assert.equal(createHash('md5').update(readFileSync(file)).digest('hex'), before); assert.equal(statSync(file).mtimeMs, 1_000_000); assert.ok(s.jobs.filter(j => j.state === 'running').length < 60); s.store.close();
});
test('a file that was cut short says that more may be missing', async () => {
  const s = fresh(), b = writePst(many()), end = await s.run(save(b.subarray(0, u64(b, 224) - 5 * 512), 'cut.pst')) /* a few index pages and all of the block index are gone */; assert.equal(end.state, 'done', end.message); assert.match(end.message!, /cut\.pst is damaged and may have held more than Outlookout could find\.$/); s.store.close();
});
test('a full disk stops the import, says so, and loses nothing', async () => {
  const s = fresh(), file = save(writePst(many()), 'full.pst'), box = path.join(dir, 'full.mbox'); s.store.db.get('SELECT 1'); const used = s.store.db.get<{ page_count: number }>('PRAGMA page_count')!.page_count;
  s.store.db.exec(`PRAGMA max_page_count=${used + 30}`); let end = await s.run(file); assert.equal(end.state, 'failed'); assert.match(end.message!, /^This computer's disk is full\./); assert.doesNotMatch(end.message!, /could not be read/); const kept = s.tree()['full/Inbox'] ?? 0; assert.ok(kept < 300, `${kept}`);
  writeFileSync(box, Array.from({ length: 400 }, (_, i) => `From a@example.com Tue Mar  3 10:20:30 2020\nFrom: a@example.com\nSubject: ${i}\n\nHi\n\n`).join('')); const id = s.work.startImport('mbox', [box, file]); await s.work.idle(); end = s.jobs.filter(j => j.id === id).at(-1)!; assert.equal(end.state, 'failed', end.message); assert.match(end.message!, /disk is full/); assert.doesNotMatch(end.message!, /could not be read/);
  s.store.db.exec('PRAGMA max_page_count=1000000'); end = await s.run(file); assert.equal(end.state, 'done', end.message); assert.deepEqual([s.tree()['full/Inbox'], s.tree()['full/Sent Items']], [300, 50]); s.store.close();
});
test('stopping a file part way keeps what is in', async () => {
  const s = fresh(), file = save(writePst(many()), 'stop.pst'); s.store.onChange = c => { if (c.messages) s.work.cancel(id); }; const id = s.work.startImport('pst', [file]); await s.work.idle(); s.store.onChange = () => {}; // stopped as soon as the first hundred are in
  assert.equal(s.jobs.at(-1)!.state, 'cancelled'); const kept = s.tree()['stop/Inbox']!; assert.ok(kept >= 100 && kept < 350, `${kept}`); assert.equal((await s.run(file)).state, 'done'); assert.deepEqual(s.tree(), { 'stop/Inbox': 300, 'stop/Sent Items': 50 }); s.store.close();
});

test('the worker waits for a slow reader, and a crash or a hang costs one item', async () => {
  const file = save(writePst(many())), never = new AbortController().signal, real = JSON.stringify(new URL('../../src/engine/importers/pst-items.ts', import.meta.url).href), all: PstItem[] = []; for await (const i of streamPst(file, never)) if (i.type === 'message') all.push(i); assert.equal(all.length, 350);
  // The same worker, except that it dies at one item and hangs at another.
  const bad = path.join(dir, 'bad-worker.ts'); writeFileSync(bad, readFileSync(new URL('../../src/engine/worker.ts', import.meta.url), 'utf8').replace(/from '\.\/importers\/pst-items\.ts'/, `from ${real}`).replace('Atomics.store(shared, AT, at);', 'Atomics.store(shared, AT, at); if (at === 40) process.exit(1); if (at === 200) for (;;);'));
  const got: number[] = [], lost: number[] = []; for await (const i of streamPst(file, never, { worker: bad, stall: 1500 })) if (i.type === 'message') got.push(i.at); else if (i.type === 'bad') lost.push(i.at);
  assert.deepEqual(lost, [40, 200]); assert.deepEqual(got, all.map(i => i.at).filter(a => a !== 40 && a !== 200));
  const stop = new AbortController(); let k = 0; await assert.rejects(async () => { for await (const _ of streamPst(file, stop.signal)) if (++k === 60) stop.abort(); }, { name: 'AbortError' });
});

test('an import that is stopped lets its worker end by itself, wherever it is', async t => {
  const b = writePst(many()), file = save(b), cut = save(b.subarray(0, u64(b, 224) - 5 * 512)), forced = t.mock.method(Worker.prototype, 'terminate'); // only a damaged file has to be searched
  for (const [what, wait] of [['scan', 0], ['plan', 0], ['message', 0], ['message', 60]] as const) { // with a wait, the worker is waiting too
    const stop = new AbortController(); await assert.rejects(async () => { for await (const i of streamPst(what === 'scan' ? cut : file, stop.signal)) if (i.type === what) { await new Promise(r => setTimeout(r, wait)); stop.abort(); } }, { name: 'AbortError' }, what);
  }
  await assert.rejects(async () => { for await (const i of streamPst(file, new AbortController().signal)) if (i.type === 'message') throw new Error('the disk is full'); }, /disk is full/);
  assert.equal(forced.mock.callCount(), 0);
});
