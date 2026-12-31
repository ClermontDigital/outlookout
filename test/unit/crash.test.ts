import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import '../support/mailbox.ts';

const ROUNDS = Number(process.env.CRASH_ROUNDS ?? 15);

test(`killed ${ROUNDS} times in the middle of writing: nothing damaged, nothing acknowledged is lost`, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-crash-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let saved = -1;
  for (let round = 0; round < ROUNDS; round++) {
    const child = spawn(process.execPath, ['--no-warnings', path.join(import.meta.dirname, '../support/crash-writer.ts'), dir, String(saved + 1 + round * 10_000)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    await new Promise<void>((res, rej) => { child.stdout.once('data', () => res()); child.once('exit', c => rej(new Error(`writer stopped by itself with ${c}`))); });
    await new Promise(r => setTimeout(r, 60 + Math.random() * 500));
    child.removeAllListeners('exit');
    await new Promise<void>(r => { child.once('exit', () => r()); child.kill('SIGKILL'); });
    const acked = out.split('\n').slice(1, -1).map(Number);

    const s = new MailStore(dir);
    assert.equal(s.vault.restored, false, 'opened as is, with no repair needed');
    assert.deepEqual(s.db.all('PRAGMA integrity_check').map(r => r.integrity_check), ['ok']);
    assert.deepEqual(s.db.all('PRAGMA foreign_key_check'), []);
    for (const k of acked.slice(-20)) {
      const m = s.db.get<{ id: number }>('SELECT id FROM messages WHERE remote_id=?', `r${k}`);
      assert.ok(m, `message ${k} was acknowledged, so it must be there`);
      assert.match(s.raw(m.id)!.toString(), new RegExp(`Subject ${k}\\r`));
    }
    for (const m of s.db.all<{ content_hash: string; content_shard: number }>('SELECT content_hash, content_shard FROM messages WHERE body_state=1 ORDER BY id DESC LIMIT 300')) s.content.get({ hash: m.content_hash, shard: m.content_shard });
    for (const f of s.folders()) assert.equal(f.total, s.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE folder_id=?', f.id)!.n);
    saved = -1;
    s.close();
  }
});
