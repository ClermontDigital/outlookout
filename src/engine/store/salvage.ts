import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { Lock } from './db.ts';
import { END, LOCK_PAGE, PAGE, read } from './firstpage.ts';

/** A number as SQLite writes it, and where it ends. */
function varint(b: Buffer, at: number): [number, number] { let v = 0; for (let i = 0; i < 8; i++) { const x = b.readUInt8(at + i); v = v * 128 + (x & 127); if (x < 128) return [v, at + i + 1]; } return [v * 256 + b.readUInt8(at + 8), at + 9]; }
const sizeOf = (type: number) => type >= 12 ? type - 12 >> 1 : [0, 1, 2, 3, 4, 6, 8, 8, 0, 0][type] ?? 0;

/**
 * The items of a content file, found by going through its pages one by one. SQLite reaches them only by way of a few pages that say where all the
 * others are, so one of those being damaged would cost everything behind it. Every page with items in it still says so by itself.
 * Nothing that comes out of here is certain to be right: every item has to be checked against its hash. wanted: whether an item is still being looked for.
 */
export async function* salvage(file: string, lock: Lock | null, wanted: (hash: string) => boolean): AsyncGenerator<{ hash: string; data: Buffer; origin: string }> {
  const fd = openSync(file, 'r');
  try {
    const pages = Math.floor(fstatSync(fd).size / PAGE), usable = lock ? END : PAGE, least = Math.floor((usable - 12) * 32 / 255) - 23, most = usable - 35;
    const raw = (n: number) => { const b = Buffer.alloc(PAGE); return n > 1 && n <= pages && n !== LOCK_PAGE && readSync(fd, b, 0, PAGE, (n - 1) * PAGE) === PAGE ? b : null; };
    for (let n = 2; n <= pages; n++) {
      if (n % 200 === 0) await new Promise<void>(r => setImmediate(r));
      const b = raw(n); if (!b || (lock ? read(b, n, lock, 1) : b)[0] !== 13) continue;
      const page = lock ? read(b, n, lock) : b, cells = Math.min(page.readUInt16BE(3), (usable - 8) / 2);
      for (let i = 0; i < cells; i++) {
        let found: { hash: string; data: Buffer; origin: string } | null = null;
        try {
          const [size, a] = varint(page, page.readUInt16BE(8 + 2 * i)), [, from] = varint(page, a); if (size > pages * PAGE) continue;
          const rest = least + (size - least) % (usable - 4), here = size <= most ? size : rest <= most ? rest : least; if (from + here > usable) continue;
          // Its beginning says how long each of the five things in it is, and the first of them is the hash.
          const types: number[] = []; let [head, at] = varint(page, from); const body = from + head; while (at < body) { const [type, next] = varint(page, at); types.push(type); at = next; }
          const hash = page.toString('latin1', body, body + 64); if (types.length !== 5 || types[0] !== 141 || !/^[0-9a-f]{64}$/.test(hash) || !wanted(hash)) continue;
          const parts = [page.subarray(from, from + here)];
          for (let left = size - here, next = left ? page.readUInt32BE(from + here) : 0; left > 0;) { const o = raw(next); if (!o) break; const p = lock ? read(o, next, lock) : o; parts.push(p.subarray(4, 4 + Math.min(left, usable - 4))); left -= usable - 4; next = p.readUInt32BE(); }
          const all = Buffer.concat(parts), start = head + 64 + sizeOf(types[1]!), end = start + sizeOf(types[2]!); found = { hash, data: all.subarray(start, end), origin: all.toString('utf8', end, end + sizeOf(types[3]!)) };
        } catch (e) { if (!(e instanceof RangeError)) throw e; } // this one is damaged itself
        if (found) yield found;
      }
    }
  } finally { closeSync(fd); }
}
