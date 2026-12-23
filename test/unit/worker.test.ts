import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { runVerify } from '../../src/engine/importers/worker-client.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-worker-')); after(() => rmSync(dir, { recursive: true, force: true }));
const make = (name: string) => {
  const file = path.join(dir, name), db = new DatabaseSync(file); db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, word TEXT); CREATE INDEX words ON t (word); BEGIN');
  const add = db.prepare('INSERT INTO t (word) VALUES (?)'); for (let i = 0; i < 5000; i++) add.run(`word ${i} `.repeat(5)); db.exec('COMMIT'); db.close(); return file;
};

test('a sound database passes, and checking it changes nothing', async () => { const file = make('sound.db'), before = readFileSync(file); assert.deepEqual(await runVerify(file), []); assert.ok(before.equals(readFileSync(file))); });

test('a damaged database is found out', async () => {
  const file = make('damaged.db'), fd = openSync(file, 'r+'); for (let page = 10; page < 60; page += 7) writeSync(fd, Buffer.alloc(4096, 0xa5), 0, 4096, page * 4096); closeSync(fd);
  const found = await runVerify(file); assert.ok(found && found.length > 0, JSON.stringify(found));
});

test('what is not a database is not called sound, and a missing file is not called damaged', async () => {
  const file = path.join(dir, 'letter.db'); writeFileSync(file, 'Dear Ann, '.repeat(5000)); assert.notDeepEqual(await runVerify(file), []);
  assert.equal(await runVerify(path.join(dir, 'nothing.db')), null);
});
