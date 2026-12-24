import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Lock } from './db.ts';

/**
 * The first page of an encrypted database says what is where, and SQLite refuses the whole file when a single byte of it is wrong. For the
 * content files it can be made again, because it says the same in all of them except for how big the file is. For that one page the
 * encryption is done here, the way the library does it: ChaCha20, with a one-time key for Poly1305, and 16 random bytes at the end of the page.
 */
export const PAGE = 4096, END = PAGE - 32;
/** From here on the first page is encrypted. Before it come the mark, and what SQLite needs to know about the pages. */
const FROM = 24, PLAIN = Buffer.from('SQLite format 3\0', 'latin1');

const rot = (x: number, n: number) => x << n | x >>> 32 - n;
function block(key: Buffer, nonce: Buffer, counter: number): Buffer {
  const s = new Uint32Array(16); s.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]); for (let i = 0; i < 8; i++) s[4 + i] = key.readUInt32LE(i * 4); s[12] = counter; for (let i = 0; i < 3; i++) s[13 + i] = nonce.readUInt32LE(i * 4);
  const x = Uint32Array.from(s), mix = (a: number, b: number, c: number, d: number) => { x[a]! += x[b]!; x[d] = rot(x[d]! ^ x[a]!, 16); x[c]! += x[d]!; x[b] = rot(x[b]! ^ x[c]!, 12); x[a]! += x[b]!; x[d] = rot(x[d]! ^ x[a]!, 8); x[c]! += x[d]!; x[b] = rot(x[b]! ^ x[c]!, 7); };
  for (let i = 0; i < 10; i++) { mix(0, 4, 8, 12); mix(1, 5, 9, 13); mix(2, 6, 10, 14); mix(3, 7, 11, 15); mix(0, 5, 10, 15); mix(1, 6, 11, 12); mix(2, 7, 8, 13); mix(3, 4, 9, 14); }
  const out = Buffer.alloc(64); for (let i = 0; i < 16; i++) out.writeUInt32LE((x[i]! + s[i]!) >>> 0, i * 4); return out;
}
/** Encrypts, and the other way round. */
function stir(data: Buffer, key: Buffer, nonce: Buffer, counter: number) { for (let at = 0; at < data.length; at += 64) { const b = block(key, nonce, counter++ >>> 0); for (let i = 0; i < 64 && at + i < data.length; i++) data[at + i]! ^= b[i]!; } }
function poly1305(data: Buffer, key: Buffer): Buffer {
  const number = (b: Buffer) => BigInt(`0x${Buffer.from(b).reverse().toString('hex')}`), p = (1n << 130n) - 5n, r = number(key.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn; let a = 0n;
  for (let at = 0; at < data.length; at += 16) { const b = data.subarray(at, at + 16); a = (a + number(b) + (1n << BigInt(8 * b.length))) * r % p; }
  return Buffer.from(((a + number(key.subarray(16, 32))) & (1n << 128n) - 1n).toString(16).padStart(32, '0'), 'hex').reverse();
}
const keys = (page: Buffer, lock: Lock, number = 1) => { const nonce = page.subarray(END, END + 12), counter = (page.readUInt32LE(END + 12) ^ number) >>> 0; return { nonce, counter, once: block(Buffer.from(lock.key, 'hex'), nonce, counter) }; };

/** Whether this is a page that was encrypted with this key, at that place in its file, and is still as it was. */
export const genuine = (page: Buffer, number: number, lock: Lock) => timingSafeEqual(poly1305(page.subarray(0, END + 16), keys(page, lock, number).once), page.subarray(END + 16));
/** The first page as it would be without encryption, or null if anything in it is wrong. */
export const openFirst = (sealed: Buffer, lock: Lock): Buffer | null => genuine(sealed, 1, lock) ? read(sealed, 1, lock) : null;
/** Any page as it would be without encryption, whether or not it is still what was written. */
export function read(sealed: Buffer, number: number, lock: Lock): Buffer {
  const page = Buffer.from(sealed), { nonce, counter, once } = keys(page, lock, number); stir(page.subarray(number === 1 ? FROM : 0, END), once.subarray(32), nonce, counter + 1); if (number === 1) PLAIN.copy(page); return page;
}
export function sealFirst(plain: Buffer, lock: Lock): Buffer {
  const page = Buffer.from(plain); randomBytes(16).copy(page, END); page[END + 15]! &= 0x7f; // so that counting never starts again from the beginning
  const { nonce, counter, once } = keys(page, lock); stir(page.subarray(FROM, END), once.subarray(32), nonce, counter + 1); Buffer.from(lock.mark, 'hex').copy(page); poly1305(page.subarray(0, END + 16), once).copy(page, END + 16); return page;
}
/** The first page of a new file of the same kind, for one with this many pages. No page in it counts as free: this is only for reading what is there. */
export function resize(plain: Buffer, pages: number): Buffer { const p = Buffer.from(plain); p.writeUInt32BE(pages, 28); p.copy(p, 92, 24, 28); p.fill(0, 32, 40); return p; }
