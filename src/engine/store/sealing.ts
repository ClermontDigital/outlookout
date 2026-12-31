import { closeSync, existsSync, fstatSync, openSync, readSync, rmSync, statfsSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { openRaw, type Lock, type Row } from './db.ts';
import { flush, renamePatiently } from './files.ts';
import type { Key } from './keys.ts';

const PARTS = ['', '-wal', '-shm', '-journal'], bad = (what: string) => Object.assign(new Error(what), { errcode: 11 });

/** Before a file is made: nothing of an earlier one may be left. */
export const clear = (file: string) => { for (const s of PARTS) rmSync(file + s, { force: true }); };
/** Afterwards. What can't be deleted just now, because a virus scanner has it open for example, is deleted the next time. */
export const tidy = (file: string) => { for (const s of PARTS) try { rmSync(file + s, { force: true }); } catch { /* next time */ } };

/**
 * Write an encrypted copy of a database file that anyone can read, and prove that everything is in it. The other file must not be in use.
 * SQLite does it in one go and without a copy in between: an encrypted file is written with the key of whatever is open first, so that is
 * a small one that is thrown away.
 */
export function encryptInto(from: string, to: string, lock: Lock) {
  const lead = `${to}.lead`; clear(lead); const raw = openRaw(lead, lock);
  try {
    raw.exec('PRAGMA trusted_schema=OFF; CREATE TABLE lead(x)'); raw.prepare("ATTACH DATABASE ? AS old KEY ''").run(from); raw.exec('PRAGMA cache_size=-32000; PRAGMA old.cache_size=-32000; PRAGMA temp_store=MEMORY');
    raw.prepare('VACUUM old INTO ?').run(to);
  } finally { raw.close(); tidy(lead); }
  const [a, b] = [openRaw(from, null), openRaw(to, lock)];
  try {
    const problems = b.prepare('PRAGMA integrity_check(5)').all().map(r => String(Object.values(r as Row)[0])).filter(r => r !== 'ok'); if (problems.length) throw bad(problems[0]!);
    // How much there is of everything. That each page is what was written is what the check has just shown.
    const count = (db: typeof a) => (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as Row[]).map(t => `${t.name}: ${(db.prepare(`SELECT COUNT(*) n FROM "${t.name}"`).get() as Row).n}`).join(), version = (db: typeof a) => (db.prepare('PRAGMA user_version').get() as Row).user_version;
    if (count(a) !== count(b) || version(a) !== version(b)) throw bad('The encrypted copy is not complete.');
  } finally { a.close(); b.close(); }
  flush(to);
}
/** Put an encrypted copy in the place of a file. Its log has to be gone by then: that of one file must never be applied to another. */
export function encryptInPlace(file: string, lock: Lock) {
  const next = `${file}.new`; clear(next);
  try { encryptInto(file, next, lock); if (existsSync(`${file}-wal`)) throw Object.assign(new Error('The file is in use.'), { code: 'EBUSY' }); renamePatiently(next, file); } finally { tidy(next); }
}

const STREAM = Buffer.from('OUTLOOKOUT-2\n'), PIECE = 2 ** 20;
/** Seal a file of any kind and size as it is, such as a damaged one that is kept, and take the open one away. In pieces, and each one knows its place and whether it is the last. */
export async function sealFile(from: string, key: Key, rest: () => Promise<void>) {
  const to = `${from}.sealed`, tmp = `${to}.new`, secret = Buffer.from(key.lock('set-aside').key, 'hex'), disk = statfsSync(path.dirname(from));
  if (disk.bavail * disk.bsize < statSync(from).size * 1.01 + 100 * 2 ** 20) throw Object.assign(new Error('There is not enough free disk space to encrypt your mail.'), { code: 'ENOSPC' });
  try { await sealInto(from, tmp, secret, rest); flush(tmp); renamePatiently(tmp, to); } catch (e) { tidy(tmp); throw e; }
  rmSync(from, { force: true });
}
async function sealInto(from: string, to: string, secret: Buffer, rest: () => Promise<void>) {
  const a = openSync(from, 'r'); let b: number; try { b = openSync(to, 'w'); } catch (e) { closeSync(a); throw e; }
  try {
    const size = fstatSync(a).size, buf = Buffer.alloc(PIECE); let n = 0, at = 0; writeSync(b, STREAM);
    do {
      const got = readSync(a, buf, 0, PIECE, at); at += got; const nonce = randomBytes(12), c = createCipheriv('aes-256-gcm', secret, nonce); c.setAAD(Buffer.from(`${n++} ${at >= size || !got}`));
      for (const p of [nonce, c.update(buf.subarray(0, got)), c.final(), c.getAuthTag()]) for (let done = 0; done < p.length;) done += writeSync(b, p, done);
      if (!got) break; await rest();
    } while (at < size);
  } finally { closeSync(a); closeSync(b); }
}
/** The other way round, into another file. Throws if a single byte is not as it was. */
export function unsealFile(from: string, to: string, key: Key) {
  const secret = Buffer.from(key.lock('set-aside').key, 'hex'), a = openSync(from, 'r'), b = openSync(to, 'wx');
  try {
    const size = fstatSync(a).size, buf = Buffer.alloc(PIECE + 28); let at = STREAM.length; const head = Buffer.alloc(at); readSync(a, head, 0, at, 0); if (!head.equals(STREAM)) throw new Error('This is not a file that Outlookout has sealed.');
    for (let n = 0; ; n++) {
      const got = readSync(a, buf, 0, buf.length, at); at += got; const last = at >= size, d = createDecipheriv('aes-256-gcm', secret, buf.subarray(0, 12)); d.setAAD(Buffer.from(`${n} ${last}`)); d.setAuthTag(buf.subarray(got - 16, got));
      writeSync(b, Buffer.concat([d.update(buf.subarray(12, got - 16)), d.final()])); if (last) return;
    }
  } finally { closeSync(a); closeSync(b); }
}
