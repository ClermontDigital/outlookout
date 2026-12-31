// What tests know about the files of a mailbox. With OUTLOOKOUT_TEST_KEY set, every mailbox is encrypted, so that whatever is tested can be tested again that way:
// a test imports this, or all of them get it with node --import.
import { closeSync, openSync, readFileSync, readSync, writeSync } from 'node:fs';
import path from 'node:path';
import { openRaw, type Lock, type Row } from '../../src/engine/store/db.ts';
import { PAGE, read } from '../../src/engine/store/firstpage.ts';
import { Cabinet, Key } from '../../src/engine/store/keys.ts';
import { Vault } from '../../src/engine/store/vault.ts';

export const KEY = process.env.OUTLOOKOUT_TEST_KEY ? Key.read(process.env.OUTLOOKOUT_TEST_KEY) : null;
if (KEY) {
  const open = Vault.prototype.open;
  Vault.prototype.open = function () {
    if (!this.key) { this.key = KEY; this.cabinet = new Cabinet(this.dir, KEY); try { const h = JSON.parse(this.cabinet.read('health') ?? ''); this.events = h.events; this.lastCheck = h.lastCheck; } catch { /* none yet */ } }
    return open.call(this);
  };
}
/** The files with the index, and the name of a small file. */
export const INDEX = KEY ? 'index.db' : 'mail.db', INDEXES = KEY ? ['index.db', 'mail.db'] : ['mail.db'], small = (name: string) => name + (KEY ? '.sealed' : '.json');

/** The key of a sample mailbox, which isn't locked with anything. */
export const sampleKey = (dir: string) => Key.read((JSON.parse(readFileSync(path.join(dir, 'key.json'), 'utf8')) as { locked: string }).locked);

/** What a file in a mailbox is encrypted with. */
export function lockOf(file: string, key = KEY): Lock | null {
  const name = path.basename(file); if (!key || name === 'mail.db') return null;
  return key.lock(name.startsWith('search') ? 'search' : /^(content-)?\d+/.test(name) ? `content/${parseInt(name.replace('content-', ''))}` : 'index');
}
/** Look into a database file, or change it, from outside the app. */
export class Look {
  private raw; constructor(file: string, key = KEY) { this.raw = openRaw(file, lockOf(file, key)); }
  exec(sql: string) { this.raw.exec(sql); }
  prepare(sql: string) { const s = this.raw.prepare<unknown[], Row>(sql); return { get: (...p: unknown[]) => s.get(...p), all: (...p: unknown[]) => s.all(...p), run: (...p: unknown[]) => s.run(...p) }; }
  close() { this.raw.close(); }
}
/** Everything in a database file as it would be if it weren't encrypted. The same bytes are in the same places. */
export function bytesOf(file: string, key = KEY): Buffer {
  const b = readFileSync(file), lock = lockOf(file, key); if (!lock) return b;
  for (let at = 0; at + PAGE <= b.length; at += PAGE) read(b.subarray(at, at + PAGE), at / PAGE + 1, lock).copy(b, at); return b;
}
export const flip = (file: string, at: number, bytes = 1, by = 0xff) => { const fd = openSync(file, 'r+'), b = Buffer.alloc(bytes); readSync(fd, b, 0, bytes, at); for (let i = 0; i < bytes; i++) b[i]! ^= by; writeSync(fd, b, 0, bytes, at); closeSync(fd); };
/** Change one byte inside one stored message. */
export function hurt(file: string, hash: string, key = KEY) { const d = new Look(file, key), piece = Buffer.from(d.prepare('SELECT data FROM blobs WHERE hash=?').get(hash)!.data as Uint8Array).subarray(40, 80); d.close(); const at = bytesOf(file, key).indexOf(piece); if (at < 0) throw new Error('that message is somewhere else'); flip(file, at + 5); }
