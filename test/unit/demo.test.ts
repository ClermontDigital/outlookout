import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { seedBulk, seedDemo } from '../../src/engine/demo.ts';
import { parseMail, summarize } from '../../src/engine/mime.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { Pim } from '../../src/engine/store/pim.ts';

const dirs: string[] = [];
const open = () => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-demo-')); dirs.push(d); return new MailStore(d); };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test('the sample mailbox is full, tidy and never in the future', async () => {
  // Opened first thing on a Monday, at lunch on a Saturday, and late at night.
  for (const now of [new Date(2026, 5, 1, 0, 20), new Date(2026, 9, 3, 12, 30), new Date(2026, 1, 11, 23, 50)].map(Number)) {
    const s = open();
    await seedDemo(s, now);
    const [work] = s.accounts();
    assert.equal(work!.email, 'you@harrowfinch.example');
    const n = s.stats();
    assert.ok(n.messages > 350 && n.messages < 450, `${n.messages} messages`);
    assert.equal(n.bodies, n.messages);
    assert.equal(s.db.get('SELECT COUNT(*) n FROM messages WHERE received>?', now)!.n, 0);
    assert.ok(s.db.get('SELECT COUNT(*) n FROM messages WHERE received>=?', new Date(now).setHours(0, 0, 0, 0))!.n >= 10);
    const top = s.page({ folder: s.role(work!.id, 'inbox').id, filter: 'all', sort: 'date', desc: true }, 0, 3);
    assert.match(top[0]!.subject, /which side of the creek/);
    assert.ok(new Pim(s).events(now, now + 30 * 864e5).length > 15);
    assert.ok(s.db.get('SELECT COUNT(*) n FROM contacts')!.n >= 25);
    assert.deepEqual(s.db.all<{ name: string }>('SELECT f.name FROM folders f JOIN folders p ON p.id=f.parent_id WHERE p.account_id<>f.account_id UNION SELECT f.name FROM messages m JOIN folders f ON f.id=m.folder_id WHERE f.account_id<>m.account_id').map(f => f.name), [], 'folders and mail in another account than what they are in');
    s.close();
  }
});

test('every sample message is a real one that parses back to what the list shows', async () => {
  const s = open();
  await seedDemo(s);
  let invites = 0, remote = 0, pictures = 0, pdfs = 0;
  for (const m of s.messages(s.db.all<{ id: number }>('SELECT id FROM messages').map(r => r.id))) {
    const raw = s.raw(m.id)!, p = await parseMail(raw), list = await summarize(raw);
    assert.equal(p.subject, m.subject);
    assert.equal(p.from.name || p.from.address, m.fromName || m.fromAddr);
    assert.equal(list.received, Math.floor(m.received / 1000) * 1000);
    assert.equal(list.hasAttachments, m.hasAttachments, m.subject);
    assert.doesNotMatch(p.subject + p.text, /\$[a-z]|[{}]|undefined|\bNaN\b|[Ll]orem/);
    for (const a of [p.from, ...p.to, ...p.cc]) assert.match(a.address, /\.example$/);
    for (const a of p.parts) if (a.mime === 'application/pdf') { pdfs++; assert.match(a.data.toString('latin1'), /^%PDF-1\.4[\s\S]*%%EOF\n$/); }
    invites += Number(p.calendar !== null); remote += Number(/<img src="https:/.test(p.html ?? '')); pictures += Number(p.parts.some(a => a.inline));
  }
  assert.ok(invites === 1 && remote >= 1 && pictures >= 5 && pdfs >= 20, JSON.stringify({ invites, remote, pictures, pdfs }));
  s.close();
});

test('a large mailbox is made quickly', async () => {
  const s = open(), started = Date.now();
  const folder = await seedBulk(s, 30_000);
  assert.ok(Date.now() - started < 45_000); // a few seconds on its own; the rest is room for a busy computer
  assert.equal(s.folder(folder).total, 30_000);
  assert.equal(s.db.get('SELECT COUNT(*) n FROM messages WHERE body_state=0')!.n, 0);
  assert.equal(s.stats().bodies, 500);
  s.close();
});
