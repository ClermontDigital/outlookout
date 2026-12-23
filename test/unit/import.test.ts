import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Jobs } from '../../src/engine/importers/index.ts';
import { split } from '../../src/engine/importers/mbox.ts';
import { crlf, readMail } from '../../src/engine/importers/raw.ts';
import { fileName } from '../../src/engine/importers/export.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import type { JobProgress } from '../../src/shared/types.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-import-')), stores: MailStore[] = [];
after(() => { for (const s of stores) s.close(); rmSync(dir, { recursive: true, force: true }); });
let n = 0;
function open() {
  const store = new MailStore(path.join(dir, `store-${++n}`)), events: JobProgress[] = [], jobs = new Jobs(store, j => events.push(j)); stores.push(store);
  const finish = async (id: string) => { await jobs.idle(); return events.filter(e => e.id === id).at(-1)!; };
  const tree = () => Object.fromEntries(store.folders(store.localId()).filter(f => f.total).map(f => [store.folderPath(f.id).join('/'), f.total]));
  const all = (folder: string) => store.db.all<{ id: number }>('SELECT m.id FROM messages m JOIN folders f ON f.id=m.folder_id WHERE f.name=? ORDER BY m.id', folder).map(r => store.message(r.id)!);
  return { store, jobs, events, finish, tree, all };
}
const file = (name: string, content: string | Buffer) => { const p = path.join(dir, name); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, content); return p; };
const mail = (subject: string, body = 'Hello.\n', extra = '') => `From: Ann <ann@example.com>\nTo: bob@example.com\nSubject: ${subject}\nDate: Tue, 3 Mar 2020 10:20:30 +0000\nMessage-ID: <${subject.replace(/\W/g, '')}@example.com>\n${extra}\n${body}`;
const MARK = 'From ann@example.com Tue Mar  3 10:20:30 2020\n';

test('a mailbox file is cut into its messages in every block size', async () => {
  const bodies = ['One.\n\nFrom here on it is only text.\nFrom ann with love\n', 'Quoted:\n>From the start\n>>From a reply\n> From nothing\n', '', 'Last, without a line break'];
  const p = file('cut.mbox', bodies.map((b, i) => `${MARK}${mail(`m${i}`, b)}\n`).join('').replace(/\n$/, ''));
  for (const chunk of [1, 2, 3, 7, 13, 64, 1000, 1 << 20]) {
    const got: string[] = []; for await (const m of split(p, statSync(p).size, chunk)) { assert.equal(m.mark, MARK.trim()); got.push(m.raw!.toString()); }
    assert.equal(got.length, 4, `block size ${chunk}`);
    assert.deepEqual(got.map(g => g.slice(g.indexOf('\n\n') + 2)), [bodies[0], 'Quoted:\nFrom the start\n>From a reply\n> From nothing\n', '', bodies[3]], `block size ${chunk}`);
  }
});

test('mailboxes with Windows line ends, no blank lines, and a byte order mark', async () => {
  const p = file('crlf.mbox', '\ufeff' + `${MARK}${mail('a')}\n${MARK}${mail('b')}\n`.replace(/\n/g, '\r\n')), got = []; for await (const m of split(p, statSync(p).size, 50)) got.push(m.raw!.toString());
  assert.equal(got.length, 2); assert.match(got[0]!, /^From: Ann[^]*Hello\.\r\n$/);
  const q = file('tight.mbox', `${MARK}${mail('a')}${MARK}${mail('b')}`); let k = 0; for await (const _ of split(q, statSync(q).size)) k++; assert.equal(k, 2);
});

test('Thunderbird: read, starred, answered, tagged, and mail deleted but not cleared out', async () => {
  const s = open(), box = (st: string, subject: string, more = '') => `From - Tue Mar 03 10:20:30 2020\nX-Mozilla-Status: ${st}\nX-Mozilla-Status2: 00000000\n${more}${mail(subject)}\n`;
  const p = file('thunderbird/Inbox', box('0001', 'seen') + box('0000', 'new') + box('0007', 'starred', 'X-Mozilla-Keys: $label2\n') + box('0009', 'gone')), end = await s.finish(s.jobs.startImport('mbox', [p]));
  assert.equal(end.state, 'done', end.message); assert.equal(end.message, 'Imported 3 messages.'); assert.deepEqual(s.tree(), { 'Inbox (imported)': 3 });
  const got = s.all('Inbox (imported)'); assert.deepEqual(got.map(m => [m.subject, m.isRead, m.flag, m.isAnswered]), [['seen', true, 0, false], ['new', false, 0, false], ['starred', true, 1, true]]);
  assert.deepEqual(got[2]!.categories, ['Work']); assert.doesNotMatch(s.store.raw(got[0]!.id)!.toString(), /Mozilla/);
  assert.equal(s.store.role(s.store.localId(), 'inbox').total, 0, 'nothing goes into our own Inbox');
});

test('Gmail: labels become folders', async () => {
  const s = open(), box = (labels: string, subject: string) => `From 1660000000000000000@xxx Tue Mar 03 10:20:30 +0000 2020\nX-GM-THRID: 1\nX-Gmail-Labels: ${labels}\n${mail(subject)}\n`;
  const p = file('All mail.mbox', box('Inbox,Unread,Starred', 'a') + box('Work/Harbour Street,Opened', 'b') + box('Sent', 'c') + box('=?UTF-8?Q?R=C3=A9sum=C3=A9s,Archived?=', 'd') + box('Trash,Work', 'e') + box('Archived,Opened', 'f'));
  assert.equal((await s.finish(s.jobs.startImport('mbox', [p]))).state, 'done');
  assert.deepEqual(s.tree(), { 'All mail/Archived': 1, 'All mail/Inbox': 1, 'All mail/Résumés': 1, 'All mail/Sent': 1, 'All mail/Trash': 1, 'All mail/Work/Harbour Street': 1 });
  const [a] = s.all('Archived'); assert.equal(a!.isRead, true); const inbox = s.store.db.get<{ id: number }>("SELECT id FROM messages WHERE subject='a'")!; assert.deepEqual([s.store.message(inbox.id)!.isRead, s.store.message(inbox.id)!.flag], [false, 1]);
});

test('a folder of mailboxes: Apple Mail, Thunderbird, and what else lies there', async () => {
  const s = open(), one = (n: string) => `${MARK}${mail(n)}\n`; file('apple/Work.mbox/mbox', one('w') + one('w2')); file('apple/Work.mbox/table_of_contents', Buffer.from([0, 1, 2])); file('apple/Empty.mbox/mbox', '');
  file('bird/Inbox', one('i')); file('bird/Inbox.msf', '// <!-- <mdb:mork'); file('bird/Inbox.sbd/Jobs', one('j')); file('bird/Inbox.sbd/Jobs.msf', 'x'); file('bird/Plain.mbox', one('p')); file('bird/Tenders v1.2', one('t')); file('bird/Odd.mbox', Buffer.from('\x89PNG\r\n\x1a\n0000')); file('bird/readme', 'From here on'.slice(5)); mkdirSync(path.join(dir, 'none'));
  assert.equal((await s.finish(s.jobs.startImport('mbox', [path.join(dir, 'apple/Work.mbox')]))).message, 'Imported 2 messages.');
  assert.equal((await s.finish(s.jobs.startImport('mbox', [path.join(dir, 'apple')]))).message, 'Imported 2 messages.');
  const end = await s.finish(s.jobs.startImport('mbox', [path.join(dir, 'bird')])); assert.equal(end.message, 'Imported 4 messages. 1 item could not be read.');
  assert.deepEqual(s.tree(), { Work: 2, 'apple/Work': 2, 'bird/Inbox': 1, 'bird/Inbox/Jobs': 1, 'bird/Plain': 1, 'bird/Tenders v1.2': 1 });
  assert.equal((await s.finish(s.jobs.startImport('mbox', [path.join(dir, 'none')]))).message, 'There is no mailbox in that folder.');
});

test('importing again adds nothing, even after the file was used elsewhere, and a second file with the same name stays separate', async () => {
  const s = open(), text = `${MARK}Status: O\n${mail('a')}\n${MARK}${mail('b')}\n`, p = file('one/Mail.mbox', text);
  await s.finish(s.jobs.startImport('mbox', [p])); writeFileSync(p, text.replace('Status: O', 'Status: RO') + `${MARK}${mail('c')}\n`);
  assert.equal((await s.finish(s.jobs.startImport('mbox', [p]))).message, 'Imported 1 message. 2 duplicates were left out.');
  const q = file('two/Mail.mbox', text), end = await s.finish(s.jobs.startImport('mbox', [q])); assert.equal(end.message, 'Imported 2 messages.');
  assert.deepEqual(s.tree(), { Mail: 3, 'Mail (2)': 2 });
});

test('single messages, folders of them, and files that are not mail', async () => {
  const s = open(); file('mails/top.eml', mail('top')); file('mails/Sub/inner.eml', mail('inner')); file('mails/Sub/broken.eml', Buffer.from([0, 1, 2, 3])); file('mails/note.txt', 'not looked at');
  const end = await s.finish(s.jobs.startImport('eml', [path.join(dir, 'mails'), file('loose.eml', mail('loose'))]));
  assert.equal(end.state, 'done'); assert.equal(end.message, 'Imported 3 messages. 1 item could not be read.'); assert.deepEqual(s.tree(), { 'Imported messages': 1, mails: 1, 'mails/Sub': 1 });
});

test('dates: when it arrived, else when it was sent, else what the file says', async () => {
  const at = async (raw: string) => (await readMail(Buffer.from(raw), 5000)).meta.received;
  assert.equal(await at(`Received: from a (b; c)\n\tby d; Wed, 4 Mar 2020\n 01:00:00 +0100 (CET)\n${mail('x')}`), Date.UTC(2020, 2, 4)); assert.equal(await at(mail('x')), Date.UTC(2020, 2, 3, 10, 20, 30)); assert.equal(await at('Subject: x\n\nHi'), 5000);
  assert.equal(crlf(Buffer.from('a\nb\r\nc\n')).toString(), 'a\r\nb\r\nc\r\n'); assert.equal(crlf(Buffer.from('a\r\nb\nc')).toString(), 'a\r\nb\nc', 'left alone');
});

test('plain words when it goes wrong, and one bad file does not stop the others', async () => {
  const s = open(), bad = file('photo.mbox', Buffer.from('\x89PNG\r\n\x1a\n0000')), good = file('good.mbox', `${MARK}${mail('a')}\n`);
  let end = await s.finish(s.jobs.startImport('mbox', [bad])); assert.equal(end.state, 'failed'); assert.match(end.message!, /not a mailbox file/);
  end = await s.finish(s.jobs.startImport('mbox', [bad, good])); assert.equal(end.state, 'done'); assert.match(end.message!, /^Imported 1 message\. photo\.mbox: This is not a mailbox/);
  end = await s.finish(s.jobs.startImport('mbox', [path.join(dir, 'gone.mbox')])); assert.equal(end.message, 'gone.mbox is no longer there.');
  end = await s.finish(s.jobs.startImport('pst', [good])); assert.equal(end.state, 'failed'); assert.doesNotMatch(end.message!, /undefined|Error|0x/); assert.ok(!s.tree()['good (2)']);
});

test('stopping keeps what is in, and the next run carries on', async () => {
  const s = open(), p = file('big.mbox', Array.from({ length: 1500 }, (_, i) => `${MARK}${mail(`m${i}`, `Number ${i}\n`)}\n`).join('')); let saves = 0;
  s.store.onChange = c => { if (c.messages && ++saves === 1) s.jobs.cancel(id); };
  const id = s.jobs.startImport('mbox', [p]); await s.jobs.idle(); const end = s.events.filter(e => e.id === id).at(-1)!, some = s.tree().big!;
  assert.equal(end.state, 'cancelled'); assert.ok(some >= 100 && some < 1500, `${some}`); assert.match(end.message!, /carries on from there/);
  assert.equal((await s.finish(s.jobs.startImport('mbox', [p]))).state, 'done'); assert.equal(s.tree().big, 1500);
  const runs = s.events.filter(e => e.state === 'running'); assert.ok(runs.length < 100, 'progress is held back to a few a second'); assert.ok(runs.some(e => e.total! > 1000 && e.total! < 2000), 'the total is guessed well');
});

test('export and import again: the same bytes, flags and folders', async () => {
  const s = open(), src = file('src/Box.mbox', `${MARK}Status: RO\nX-Status: AF\n${mail('CON: a/b?', 'From now on\n>>From before\n')}\n${MARK}Status: O\n${mail('Ünïcode'.normalize('NFD'))}\n`); await s.finish(s.jobs.startImport('mbox', [src]));
  const box = s.store.folders(s.store.localId()).find(f => f.name === 'Box')!, sub = s.store.createFolder(s.store.localId(), box.id, 'Sub / 100%'); s.store.move([s.all('Box')[1]!.id], sub.id);
  const raws = (o: ReturnType<typeof open>) => o.store.db.all<{ id: number }>('SELECT id FROM messages ORDER BY subject').map(r => o.store.raw(r.id)!.toString('latin1')), out = path.join(dir, 'out.mbox');
  let end = await s.finish(s.jobs.startExport(box.id, 'mbox', out)); assert.equal(end.state, 'done', end.message); assert.equal(end.message, 'Exported 2 messages.'); assert.match(readFileSync(out, 'latin1'), /\r\n>From now on\r\n>>From before\r\n/);
  const t = open(); await t.finish(t.jobs.startImport('mbox', [out])); assert.deepEqual(t.tree(), { out: 1, 'out/Sub / 100%': 1 }); assert.deepEqual(raws(t), raws(s));
  const [m] = t.all('out'); assert.deepEqual([m!.isRead, m!.flag, m!.isAnswered], [true, 1, true]);
  const to = path.join(dir, 'files'); mkdirSync(to); for (let i = 0; i < 2; i++) { end = await s.finish(s.jobs.startExport(box.id, 'eml', to)); assert.equal(end.state, 'done', end.message); }
  assert.deepEqual(readdirSync(to).sort(), ['Box', 'Box (2)']); assert.deepEqual(readdirSync(path.join(to, 'Box')).sort(), [`2020-03-${String(new Date(Date.UTC(2020, 2, 3, 10, 20, 30)).getDate()).padStart(2, '0')} CON a b.eml`, 'Sub 100%'], 'named by the day it was here');
  const u = open(); await u.finish(u.jobs.startImport('eml', [path.join(to, 'Box')])); assert.deepEqual(raws(u), raws(s));
});

test('hostile headers take no longer than any others', async () => {
  const x = (s: string, n = 1.5e6) => s.repeat(Math.ceil(n / s.length));
  for (const [name, h] of Object.entries({ 'quotes around a label': `X-Gmail-Labels: ${x('" ')}x,${x(' "')}x`, 'spaces in a note': `Status:${x(' ')}x`, 'encoded words': `X-Gmail-Labels: ${x('=?')}`, 'folder parts': `X-Outlookout-Folder: ${x('/%')}`, 'comments': `Received: a;${x('(')}`, 'one long name': x('a'), 'unsent marks': x('X-Unsent:\n') })) {
    const started = performance.now(); await readMail(Buffer.from(`Subject: a\n${h}\n\nbody\n`), 5).catch(() => null); const took = performance.now() - started; assert.ok(took < 5000, `${name}: ${Math.round(took)} ms`);
  }
});

test('file names that every system accepts', () => {
  assert.deepEqual(['a/b\\c:d', 'CON', 'nul.txt', '...hidden', 'dots. . ', '', '\u202egnp.exe', 'x'.repeat(300)].map(x => fileName(x)), ['a b c d', '_CON', '_nul.txt', 'hidden', 'dots', 'Unnamed', 'gnp.exe', 'x'.repeat(80)]);
  assert.ok(Buffer.byteLength(fileName('漢'.repeat(300))) <= 200);
});
