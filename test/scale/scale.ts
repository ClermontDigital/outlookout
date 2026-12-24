// What years of busy mail do to a mailbox, in under two hours: a million messages, encrypted while the power keeps failing, written to while it
// keeps failing, and then damaged on purpose, over and over. Not one message may be lost that wasn't itself hit.
//   node test/scale/scale.ts <empty folder> [messages]
//   node test/scale/scale.ts <its folder> <messages> damage <round>    goes on with the damage from that round, if it was interrupted between two
// A million need about 15 GB for a while. The Scale workflow runs this on Windows and on a Mac; don't do it on the computer you work with.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize } from '../../src/engine/mime.ts';
import { ContentStore } from '../../src/engine/store/content.ts';
import { Db, type Lock } from '../../src/engine/store/db.ts';
import { genuine, LOCK_PAGE, PAGE, read } from '../../src/engine/store/firstpage.ts';
import { Key } from '../../src/engine/store/keys.ts';
import { MailStore, type RemoteMessage } from '../../src/engine/store/mailstore.ts';
import type { MessageQuery } from '../../src/shared/types.ts';

const [dir = '', count = '1000000', part = ''] = process.argv.slice(2), N = Number(count), TEXT = '0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-G4NS', key = Key.read(TEXT), self = fileURLToPath(import.meta.url);
const MARK = 'Zanzibar', wait = (ms: number) => new Promise(r => setTimeout(r, ms)), t0 = Date.now(), at = (file: string) => path.join(dir, file);
const say = (s: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(0).padStart(5)} s  ${s}`), gb = (n: number) => `${(n / 2 ** 30).toFixed(2)} GB`;
const timed = async <X>(what: string, fn: () => X | Promise<X>) => { const t = performance.now(), x = await fn(); say(`${what}: ${((performance.now() - t) / 1000).toFixed(2)} s`); return x; };
const verify = async (f: string, lock: Lock | null) => { const d = new Db(f, { shared: true, lock }); try { return d.check('full'); } finally { d.close(); } };

// Numbers that look like chance and are the same each time, so that what a message should say can be worked out again.
const words = 'meeting invoice survey boundary council approval drainage contour estimate revision contractor schedule plan easement title deposit variation handover concrete frame'.split(' ');
const mix = (n: number) => { let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); return (x ^ x >>> 16) >>> 0; };
const text = (n: number) => { let s = `Message ${n} about ${MARK}.`, x = mix(n); for (let i = 0; i < 160; i++) { x = mix(x + i); s += ` ${words[x % words.length]}${i % 3 ? '' : (x >>> 8).toString(36)}`; } return s; };
const subject = (n: number) => `${words[mix(n) % words.length]} ${words[mix(n + 1) % words.length]} for ${MARK} ${n}`;
const raw = (n: number) => Buffer.from(`From: Person ${n % 5000} <person${n % 5000}@example.com>\r\nTo: Robin <robin@example.com>\r\nSubject: ${subject(n)}\r\nMessage-ID: <m${n}@example.com>\r\nDate: ${new Date(1_600_000_000_000 + n * 180_000).toUTCString()}\r\n\r\n${text(n)}\r\n`);
const mail = (n: number): RemoteMessage => ({ remoteId: `r${n}`, messageId: `<m${n}@example.com>`, subject: subject(n), from: { name: `Person ${n % 5000}`, address: `person${n % 5000}@example.com` }, to: [{ name: 'Robin', address: 'robin@example.com' }], cc: Array.from({ length: 1 + n % 12 }, (_, i) => ({ name: `Colleague ${(n + i) % 300} from the ${words[i]} team`, address: `colleague${(n + i) % 300}@${words[i]}.example.com` })), received: 1_600_000_000_000 + n * 180_000, size: 1800, preview: text(n).slice(0, 200), isRead: n % 9 > 0, flag: 0, hasAttachments: false });
function write(s: MailStore, box: number, from: number, some: number) { const all = Array.from({ length: some }, (_, i) => from + i), ids = s.upsert(box, all.map(mail)); s.saveBodies(ids.map((id, i) => ({ id, raw: raw(all[i]!) }))); }

// ---- the parts that are killed --------------------------------------------------------------------
if (part === 'encrypt') { const s = new MailStore(dir, { key }); console.log('open'); for (const f of s.content.exposed()) { await s.content.seal(f, async () => { await new Promise(setImmediate); return true; }); console.log(`sealed ${f}`); } s.close(); console.log('finished'); process.exit(0); }
if (part === 'write') { const s = new MailStore(dir, { key }), box = s.folders().find(f => f.role === 'inbox' && f.total)!.id; let n = Number(process.argv[5]); console.log('ready'); for (;;) { write(s, box, n, 20); n += 20; console.log(n); await new Promise(setImmediate); } }
/** Runs one, and pulls the plug after a while. What it said by then, or null if it was finished before. */
async function killed(what: string, ms: number, ...more: string[]): Promise<string[]> {
  const p = spawn(process.execPath, ['--no-warnings', self, dir, count, what, ...more], { stdio: ['ignore', 'pipe', 'inherit'] }); let out = ''; p.stdout.on('data', d => { out += d; });
  const over = new Promise<number | null>(r => p.on('exit', r)), timer = setTimeout(() => p.kill('SIGKILL'), ms), code = await over; clearTimeout(timer); if (code) throw new Error(`${what} ended with ${code}`); return out.split('\n').slice(0, -1);
}

// ---- what has to be true, whatever happened -------------------------------------------------------
/** Every message is there, and either has its content or is known to have lost it. Returns how many have. */
async function sound(s: MailStore, total: number, sample = 3000, gone = new Set<string>()): Promise<number> {
  assert.deepEqual(s.db.check('full'), []); assert.deepEqual(s.db.all('PRAGMA foreign_key_check'), []); assert.equal(s.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages')!.n, total);
  for (const f of s.folders()) assert.equal(f.total, s.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE folder_id=?', f.id)!.n, f.name);
  let have = 0;
  for (const n of s.content.list()) { const there = new Set<string>(); for await (const some of s.content.walk(n)) for (const b of some) there.add(b.hash); for (const m of s.db.all<{ h: string }>('SELECT content_hash h FROM messages WHERE body_state=1 AND content_shard=?', n)) { assert.ok(there.has(m.h), 'the index points at nothing'); have++; } }
  assert.equal(have, s.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE body_state=1')!.n);
  for (let i = 0; i < sample; i++) { const n = Math.floor(Math.random() * total), m = s.db.get<{ id: number; b: number }>('SELECT id, body_state b FROM messages WHERE remote_id=?', `r${n}`); assert.equal(!m, gone.has(`r${n}`), `message ${n} is gone`); if (m?.b === 1) assert.ok(s.raw(m.id)?.equals(raw(n)), `message ${n} says something else`); }
  return have;
}
/** No file may have anything in it that can be read. */
function sealed() { const b = Buffer.alloc(2 ** 24); for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(at).filter(f => statSync(f).isFile())) { const fd = openSync(f, 'r'); try { for (let from = 0, got; (got = readSync(fd, b, 0, b.length, from)) > 0; from += Math.max(1, got - 64)) { const some = b.subarray(0, got); assert.ok(!some.includes(MARK) && !some.includes('person1') && !some.includes('\x1f\x8b\x08\0\0\0\0\0', 0, 'latin1'), `${f} can be read`); if (got < b.length) break; } } finally { closeSync(fd); } } }
const size = (re: RegExp) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(f => re.test(f.replaceAll('\\', '/'))).reduce((n, f) => n + statSync(at(f)).size, 0);

let s!: MailStore, total = N, big = false;
assert.ok(dir, 'Usage: node test/scale/scale.ts <empty folder> [messages]');
if (part === 'damage') { s = new MailStore(dir, { key }); total = s.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages')!.n; s.close(); big = size(/^index\.db$/) > 2 ** 30; say(`going on with ${total.toLocaleString()} messages`); }
else {
// ---- a mailbox as 0.2.0 leaves it ------------------------------------------------------------------
s = new MailStore(dir); const account = s.addAccount({ kind: 'graph', email: 'robin@example.com', name: 'Robin', config: {} }), inbox = s.role(account, 'inbox').id;
await timed(`${N.toLocaleString()} messages`, async () => { for (let n = 0; n < N; n += 500) { write(s, inbox, n, 500); if (n % 100_000 === 0) await wait(0); } }); s.close();
say(`the index is ${gb(size(/^mail\.db$/))}, and the mail files are ${gb(size(/^content\/\d+\.db$/))} in ${readdirSync(at('content')).length} files`);
big = size(/^mail\.db$/) > 2 ** 30; if (N >= 1e6) assert.ok(big, 'the page SQLite never uses comes after 1 GB, so the index has to be larger than that');

// ---- encrypting it, with the plug pulled again and again --------------------------------------------
let stops = 0; const quick = N / 1e6;
for (const ms of [900, 4000, 9000, 15000, 30000, 12000, 45000, 20000]) { const said = await killed('encrypt', 300 + ms * quick); if (said.at(-1) === 'finished') break; stops++; rmSync(at('encrypting'), { force: true }); /* a day goes by, or it would be left as it is after two of these */ }
await timed(`encrypted after being stopped ${stops} times, the last go`, async () => { assert.equal((await killed('encrypt', 3_600_000)).at(-1), 'finished'); });
s = await timed('opening it', () => new MailStore(dir, { key })); assert.equal(s.vault.restored, false); assert.deepEqual(s.content.exposed(), []); assert.equal(await timed('looking at everything', () => sound(s, total)), total);

// ---- how it feels -------------------------------------------------------------------------------------
const LIST: MessageQuery = { folder: inbox, filter: 'all', sort: 'date', desc: true };
await timed('the first 100 of the Inbox', () => assert.equal(s.page(LIST, 0, 100).length, 100));
await timed('100 from the middle', () => assert.equal(s.page(LIST, N / 2, 100).length, 100));
await timed('a backup', async () => assert.equal(await s.backup(verify), 'ok')); s.close(); await timed('looking for anything that can be read', sealed);

// ---- writing, with the plug pulled -----------------------------------------------------------------
await timed('stopped 20 times while mail arrives', async () => {
  for (let i = 0; i < 20; i++) {
    const said = await killed('write', 1500 + Math.random() * 2500, String(total)), acked = Number(said.at(-1)) || total; s = new MailStore(dir, { key }); assert.equal(s.vault.replaced, false);
    // A message can be listed and not have its text yet, if the plug was pulled in between. Its text is fetched again, as from a server.
    const now = s.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages')!.n, open = s.db.all<{ id: number; r: string }>('SELECT id, remote_id r FROM messages WHERE body_state<>1').map(m => ({ id: m.id, n: Number(m.r.slice(1)) }));
    assert.ok(now >= acked, 'mail that was saved is gone'); assert.ok(open.length <= 20 && open.every(m => m.n >= acked), 'a text that was saved is gone'); s.saveBodies(open.map(m => ({ id: m.id, raw: raw(m.n) }))); total = now; s.close();
  }
});
s = new MailStore(dir, { key }); assert.equal(await sound(s, total), total); say(`${total.toLocaleString()} messages now`); s.close();
}

// ---- damage ------------------------------------------------------------------------------------------
s = new MailStore(dir, { key }); let have = s.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE body_state=1')!.n; s.close(); if (part !== 'damage') assert.equal(have, total);
const files = () => ['index.db', 'index.db', ...readdirSync(at('content')).filter(f => /^\d+\.db$/.test(f)).map(f => `content/${f}`)];
// What is done, to how many bytes from where on, and how.
const HARM: [string, (size: number, to: number) => [number, number], (f: string, from: number) => void][] = [
  ['one wrong byte', (_, to) => [to, 1], (f, to) => { const fd = openSync(f, 'r+'), b = Buffer.alloc(1); readSync(fd, b, 0, 1, to); b[0]! ^= 0x10; writeSync(fd, b, 0, 1, to); closeSync(fd); }],
  ['a sector of 512 zeros', (_, to) => [to - to % 512, 512], (f, to) => { const fd = openSync(f, 'r+'); writeSync(fd, Buffer.alloc(512), 0, 512, to); closeSync(fd); }],
  ['64 KB of rubbish', (size, to) => [Math.min(to, size - 65536), 65536], (f, to) => { const fd = openSync(f, 'r+'); writeSync(fd, Buffer.alloc(65536, 0xa5), 0, 65536, to); closeSync(fd); }],
  ['the last 100 KB missing', size => [size - 102_400, 102_400], (f, to) => truncateSync(f, to)]];
/** How many messages have their text on the pages these bytes are on. So many may be lost, and not one more. */
function hit(name: string, from: number, some: number): number {
  const lock = key.lock(name.replace(/^content\/0*(\d+)\.db$/, 'content/$1')), fd = openSync(at(name), 'r'), b = Buffer.alloc(PAGE); let n = 0;
  for (let p = Math.floor(from / PAGE) + 1; p <= Math.floor((from + some - 1) / PAGE) + 1; p++) if (p > 1 && p !== LOCK_PAGE && readSync(fd, b, 0, PAGE, (p - 1) * PAGE) === PAGE) { assert.ok(genuine(b, p, lock), 'this was damaged already'); const page = read(b, p, lock); if (page[0] === 13) n += page.readUInt16BE(3); }
  closeSync(fd); return n;
}
for (let round = part === 'damage' ? Number(process.argv[5] ?? 0) : 0; round < Number(process.env.ROUNDS ?? 16); round++) {
  // Once it's the end of a full mail file, which has the page in it that SQLite never uses.
  const all = files(), full = round === 7 && all.find(f => f !== 'index.db' && statSync(at(f)).size > LOCK_PAGE * PAGE), name = round === 0 ? 'index.db' : full || all[Math.floor(Math.random() * all.length)]!, [what, where, harm] = HARM[round % 4]!, file = at(name), { size: whole } = statSync(file),
    [to, some] = where(whole, round === 1 && big && name === 'index.db' ? 2 ** 30 + 100 : Math.floor(Math.random() * whole)), most = name === 'index.db' ? 0 : hit(name, to, some), t = Date.now();
  harm(file, to); writeFileSync(at('check-index'), ''); s = new MailStore(dir, { key }); const { replaced } = s.vault, was = s.content.list().join();
  if (s.vault.restored) await s.reconcile(r => summarize(r));
  for (const n of s.content.list()) if (!await s.content.verify(n)) await s.repairContent(n);
  const now = await sound(s, total, 1000), lost = have - now; say(`${what} in ${name} at ${to.toLocaleString()}: ${lost} messages lost their text${name === 'index.db' ? '' : `, with ${most} on the pages that were hit`}, ${replaced ? 'index put back' : s.content.list().join() !== was ? 'file put right' : s.vault.events.some(e => e.at >= t && e.level === 'repair') ? 'lookup table made again' : 'nothing there was in use'}, all well after ${((Date.now() - t) / 1000).toFixed(0)} s`);
  assert.ok(lost <= most, `${lost} are too many, ${most} were hit`); have = now; assert.equal(await s.backup(verify), 'ok'); s.close();
  for (const f of existsSync(at('quarantine')) ? readdirSync(at('quarantine')) : []) rmSync(at(`quarantine/${f}`), { force: true });
}
// ---- and out again, with nothing but the mail files and the key --------------------------------------
s = new MailStore(dir, { key }); const gone = new Set(s.db.all<{ r: string }>('SELECT remote_id r FROM messages WHERE body_state<>1').map(m => m.r)); s.close(); assert.equal(gone.size, total - have);
rmSync(at('index.db')); rmSync(at('backup'), { recursive: true }); let out = 0; const c = new ContentStore(at('content'), at('quarantine'), undefined, key); for (const n of c.list()) for await (const some of c.walk(n)) out += some.length; c.close(); assert.ok(out >= have);
s = await timed('a new index from the mail files alone', async () => { const s = new MailStore(dir, { key }); await s.reconcile(r => summarize(r)); return s; }); assert.equal(await sound(s, have, 3000, gone), have); s.close(); sealed(); say('All of it is as it should be.');
