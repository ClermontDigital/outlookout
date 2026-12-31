// The way to the mail without the app: with the recovery key, every message that can still be read comes out, and the mailbox isn't touched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Key } from '../../src/engine/store/keys.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { flip, hurt, KEY } from '../support/mailbox.ts';

type T = { after(fn: () => void): void };
const temp = (t: T) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-open-')); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
const files = (dir: string) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(f => statSync(path.join(dir, f)).isFile()).sort();
const raw = (n: number) => Buffer.from(`From: quentin@example.com\r\nSubject: Zanzibar ${n}\r\nMessage-ID: <m${n}@example.com>\r\n\r\nMarmalade ${n} ${Array.from({ length: 400 }, () => Math.random().toString(36)).join(' ')}`);
function mailbox(dir: string, key: Key | null) {
  const s = new MailStore(dir, { key }), a = s.addAccount({ kind: 'imap', email: 'me@example.com', name: 'Me', config: {} }), top = s.createFolder(a, null, 'Jobs').id, sub = s.createFolder(a, top, 'Riverbend: stage 2').id, was: Buffer[] = [], refs: string[] = [];
  for (let n = 0; n < 30; n++) { was.push(raw(n)); const id = s.insert(a, n % 2 ? sub : s.role(a, 'inbox').id, { remoteId: `r${n}`, messageId: `<m${n}@example.com>`, subject: `Zanzibar ${n}`, from: { name: 'Quentin', address: 'quentin@example.com' }, to: [], received: Date.UTC(2026, 10, 1 + n % 5, 12), size: 900, isRead: true, flag: 0, hasAttachments: false }); s.saveBodies([{ id, raw: was[n]! }]); refs.push(s.db.get<{ h: string }>('SELECT content_hash h FROM messages WHERE id=?', id)!.h); }
  s.close(); return { was, refs };
}
const run = (from: string, to: string, typed = '') => spawnSync(process.execPath, ['scripts/open-mailbox.ts', from, to], { input: `${typed}\n`, encoding: 'utf8', env: { ...process.env, OUTLOOKOUT_TEST_KEY: '' } });
const out = (to: string) => files(to).filter(f => f.endsWith('.eml')).map(f => readFileSync(path.join(to, f)).toString('latin1')).sort();
const text = (all: Buffer[]) => all.map(b => b.toString('latin1')).sort();

for (const key of KEY ? [KEY] : [null, new Key()]) test(`all mail comes out of ${key ? 'an encrypted' : 'a'} mailbox without its index, in its folders`, t => {
  const dir = temp(t), from = path.join(dir, 'Mail'), to = path.join(dir, 'Out'), { was } = mailbox(from, key); if (key) rmSync(path.join(from, 'index.db')); else rmSync(path.join(from, 'mail.db'));
  const before = files(from).map(f => [f, readFileSync(path.join(from, f)).toString('base64')]);
  if (key) { const wrong = run(from, to, new Key().toString()); assert.equal(wrong.status, 1); assert.match(wrong.stderr, /not the one for this mail/); assert.deepEqual(files(to), []); assert.match(run(from, to, 'ABCD').stderr, /36 letters and digits, and this has 4/); }
  const r = run(from, to, key?.toString()); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /30 messages are in/); assert.deepEqual(out(to), text(was));
  assert.deepEqual(files(from).map(f => [f, readFileSync(path.join(from, f)).toString('base64')]), before, 'nothing in the mailbox has changed');
  assert.equal(readdirSync(path.join(to, 'me@example.com', 'Jobs', 'Riverbend stage 2')).length, 15); assert.deepEqual(readdirSync(to).sort(), ['me@example.com', 'profile.json', ...files(to).includes('calendar.json') ? ['calendar.json'] : []].sort());
  assert.ok(readdirSync(path.join(to, 'me@example.com', 'Jobs', 'Riverbend stage 2')).includes('2026-11-02 Zanzibar 1.eml')); assert.match(run(from, to).stderr, /isn't empty/);
});

for (const key of KEY ? [KEY] : [null, new Key()]) test(`damage in ${key ? 'an encrypted' : 'a'} mail file costs only the message it hit, also when the file's beginning is gone or it was set aside`, t => {
  const dir = temp(t), from = path.join(dir, 'Mail'), { was, refs } = mailbox(from, key), file = path.join(from, 'content/0001.db'), whole = path.join(dir, 'whole.db'); copyFileSync(file, whole);
  const mended = (what: string, lost: number[]) => { const to = path.join(dir, what), r = run(from, to, key?.toString()); assert.equal(r.status, 0, `${what}: ${r.stdout}${r.stderr}`); assert.deepEqual(out(to), text(was.filter((_, n) => !lost.includes(n))), `${what}: ${r.stdout}`); };
  hurt(file, refs[7]!, key); mended('one', [7]);
  copyFileSync(whole, file); flip(file, 0, 90); mended('beginning', []);
  copyFileSync(whole, file); const aside = path.join(from, 'quarantine'); mkdirSync(aside, { recursive: true }); renameSync(file, path.join(aside, 'content-1-1234567890.db')); mended('aside', []);
});
