import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { crc32, inflateSync } from 'node:zlib';

// Reads Outlook data files (.pst and .ost) as Microsoft documents them in [MS-PST]. The file is opened read-only and
// treated as hostile: every length, count, depth and pointer is checked, and each item has a budget it can't exceed.
//
// Every page and block in a file ends with its own type, id and checksum. That is what makes damaged files readable:
// when something is broken, the whole file is searched for surviving pieces that still prove what they are.
//
// Checked against real files: Unicode .pst (Outlook 2003 on) and .ost with 4 KB pages (Outlook 2013 on).
// Checked only against files built by our own tests: ANSI .pst (Outlook 97-2002) and "high encryption".

export class PstError extends Error {}
/** For broken contents, which cost one item. Trouble reaching the file at all is passed on, because it would cost every item. */
export function onlyDamage(e: unknown) { if ((e as { syscall?: string }).syscall) throw e; }
const DECODE = Buffer.from('R/G05gtqckiFTp7r4viUU+C7oALoWgmr2+O6xnzDEN05BZYw9TdggozJE0prHfP7jyaXypEXAcQyLW4xlf/ZI9EAXnncRDsaKMVhVyCQPYO5Q75n0kZCdsBtW36yDxYpPKkDVA3aXd/2t8dizY0G02lchtYU96Vmdayx6UUhcAyHn3SkIkxvvx9Wqi6zeDNQsKOSvM8ZHKdjyx5NPksbm0/n8O6tOrVZBOpAVSVR5XqJOGhSe/wnrte9+gf0zI5f7zWchCsV1Xc0SbYSCn9xiP2dGEF9k9hYLM7+JK/euDbIoYCmmZioLw6BZXPkwqKK1OER0AiLKvLtmmQ/wWz57A==', 'base64');
const SECOND = Buffer.from('FFMPVrPIepzrZUgXFhWfAsxUfIMADQwLomKodtvZ7cfFpNyshXTW0KebrpqWcWbDY5m43XOSjoR9pV7RXZOxV1FQgIlSlE9OCmu8jX9uR0ZBQEQBEcsDP/f04amPPDr5+/AZMIIJLsmdoIZJ7m9NbcQtgTQlhxuIqvwGoRI4/UxCcmQTNyRqdXdD/+a0SzZc5Ng1PUW5LOy3MSspB2ijDml7GJ4hOb4oGlt49SPKKrCvPv4EjOflmDKV0/ZK6Kbq6fPVL3Ag8h8FZ61VEM7N4yc72rrXwibUkR3SHCIz+PrxWu/PkLaLtb3AvwiXHmziYeDGwVmru1jeX99geX6yig==', 'base64');
const FIRST = Buffer.alloc(256); DECODE.forEach((v, i) => { FIRST[v] = i; });

const u16 = (b: Buffer, o: number) => b.readUInt16LE(o), u32 = (b: Buffer, o: number) => b.readUInt32LE(o), u64 = (b: Buffer, o: number) => b.readUInt32LE(o) + b.readUInt32LE(o + 4) * 2 ** 32;
/** The checksum used throughout: CRC-32 without the usual inversion at each end. */
export const checksum = (b: Buffer) => (crc32(b, 0xffffffff) ^ 0xffffffff) >>> 0;
export const signature = (at: number, id: number) => { const x = ((at % 2 ** 32) ^ (id % 2 ** 32)) >>> 0; return ((x >>> 16) ^ x) & 0xffff; };
/** Outlook's two ways of scrambling text, neither of which needs a password. The second undoes itself. */
export function unscramble(b: Buffer, id: number, how: number) {
  if (how === 1) { for (let i = 0; i < b.length; i++) b[i] = DECODE[b[i]!]!; return; }
  const low = id % 2 ** 32; let w = ((low >>> 16) ^ low) & 0xffff;
  for (let i = 0; i < b.length; i++, w = (w + 1) & 0xffff) { const lo = w & 255, hi = w >> 8; b[i] = (DECODE[(SECOND[(FIRST[(b[i]! + lo) & 255]! + hi) & 255]! - hi) & 255]! - lo) & 255; }
}
const internal = (id: number) => id % 4 >= 2;

const CHUNK = 16;
/**
 * Rows of numbers sorted by the first column, in typed arrays of 65,536 rows. Never copied as it grows.
 * A block takes 16 bytes and a node 24, so a 50 GB file (about 13 million blocks averaging 4 KB, and 2 million nodes)
 * needs about 260 MB, all of it outside the JavaScript heap.
 */
export class Index {
  n = 0; bytes = 0;
  private cols: (Float64Array | Uint32Array)[][]; private kinds: string; private sorted = true;
  /** One letter a column: f for up to 2^53, u for 32 bits. */
  constructor(kinds: string) { this.kinds = kinds; this.cols = [...kinds].map(() => []); }
  add(...v: number[]) {
    const c = this.n >> CHUNK, i = this.n & (2 ** CHUNK - 1);
    if (!i && c === this.cols[0]!.length) for (const [k, col] of this.cols.entries()) { const a = this.kinds[k] === 'f' ? new Float64Array(2 ** CHUNK) : new Uint32Array(2 ** CHUNK); this.bytes += a.byteLength; col.push(a); }
    if (this.n && v[0]! <= this.at(this.n - 1, 0)) this.sorted = false;
    for (let k = 0; k < this.cols.length; k++) this.cols[k]![c]![i] = v[k]!;
    this.n++;
  }
  at(i: number, col: number): number { return this.cols[col]![i >> CHUNK]![i & (2 ** CHUNK - 1)]!; }
  /** Looks among the first n rows, which have to be sorted. */
  find(key: number, n = this.n): number {
    for (let a = 0, b = n - 1; a <= b;) { const m = (a + b) >>> 1, k = this.at(m, 0); if (k === key) return m; if (k < key) a = m + 1; else b = m - 1; }
    return -1;
  }
  /** Of two rows with the same key, the one added first is kept. */
  sort() {
    if (this.sorted) return;
    const order = new Uint32Array(this.n); for (let i = 0; i < order.length; i++) order[i] = i;
    order.sort((a, b) => this.at(a, 0) - this.at(b, 0) || a - b);
    const old = new Index(this.kinds); old.cols = this.cols; old.n = this.n;
    this.cols = [...this.kinds].map(() => []); this.n = 0; this.bytes = 0; this.sorted = true;
    let last = NaN; for (const i of order) { const key = old.at(i, 0); if (key !== last) this.add(...this.cols.map((_, k) => old.at(i, k))); last = key; }
  }
}

interface Layout { page: number; trailer: number; counts: number; align: number; tail: number; max: number; wide: boolean; big: boolean }
const LAYOUTS: Record<'ansi' | 'unicode' | 'big', Layout> = {
  ansi: { page: 512, trailer: 12, counts: 496, align: 64, tail: 12, max: 8180, wide: false, big: false },
  unicode: { page: 512, trailer: 16, counts: 488, align: 64, tail: 16, max: 8176, wide: true, big: false },
  big: { page: 4096, trailer: 24, counts: 4056, align: 512, tail: 24, max: 65512, wide: true, big: true }, // compressed blocks too
};
const NODES = 0x81, BLOCKS = 0x80;
type Range = [from: number, to: number];
/** A part of an index that could not be read. gone: the page with the entries themselves was lost, so any other copy of it is out of date. */
type Lost = [from: number, to: number, gone: boolean];
type Weak = [range: Range, page: Buffer];
const within = (list: Range[], key: number) => { let a = 0, b = list.length; while (a < b) { const m = (a + b) >> 1; if (list[m]![0] <= key) a = m + 1; else b = m; } return a > 0 && key < list[a - 1]![1]; };
/** Index pages found by looking through the whole file, some of them long out of date. */
class Leaves {
  private id: number[] = []; private at: number[] = []; private first: number[] = []; private last: number[] = [];
  add(id: number, at: number, first: number, last: number) { if (last >= first) { this.id.push(id); this.at.push(at); this.first.push(first); this.last.push(last); } }
  /** Which page to believe for which stretch of ids: always the newest that covers it. */
  *newest(): Generator<[at: number, from: number, to: number, id: number]> {
    const { id, at, first, last } = this, order = Uint32Array.from(id, (_, i) => i).sort((a, b) => first[a]! - first[b]!), heap: number[] = [];
    const above = (a: number, b: number) => id[heap[a]!]! > id[heap[b]!]!, swap = (a: number, b: number) => { const x = heap[a]!; heap[a] = heap[b]!; heap[b] = x; };
    const push = (i: number) => { let c = heap.push(i) - 1; for (let p = (c - 1) >> 1; c && above(c, p); c = p, p = (c - 1) >> 1) swap(c, p); };
    const pop = () => { const x = heap.pop()!; if (!heap.length) return; heap[0] = x; for (let p = 0; ;) { const l = p * 2 + 1, m = l + 1 < heap.length && above(l + 1, l) ? l + 1 : l; if (m >= heap.length || !above(m, p)) break; swap(m, p); p = m; } };
    for (let n = 0, from = 0; n < order.length || heap.length;) {
      if (!heap.length) from = Math.max(from, first[order[n]!]!);
      while (n < order.length && first[order[n]!]! <= from) push(order[n++]!);
      while (heap.length && last[heap[0]!]! < from) pop();
      if (!heap.length) continue;
      const top = heap[0]!; let to = last[top]!;
      for (; n < order.length && first[order[n]!]! <= to; push(order[n++]!)) if (id[order[n]!]! > id[top]!) { to = first[order[n]!]! - 1; break; }
      yield [at[top]!, from, to, id[top]!]; from = to + 1;
    }
  }
}
export interface NodeRef { data: number; sub: number }
export type Progress = (done: number, total: number) => void;
/** What one message may read: enough for the largest attachment that can be stored, and no more. */
const BUDGET = { blocks: 300_000, bytes: 1.2e9 };

export class PstFile {
  readonly size: number;
  readonly layout: Layout;
  /** The file's own index had parts that could not be read. */
  damaged = false;
  /** Goes up whenever something fails its checksum or can't be read. Compare before and after an item. */
  faults = 0;
  /** For text stored without Unicode. */
  codepage = 1252;
  private fd: number;
  private crypt: number;
  private nodes = new Index('uffu'); // id, data block, sub-node block, parent
  private blocks = new Index('fuu'); // id, place in file / 64, stored size + full size * 65536
  private spare: Map<number, [at: number, sizes: number]> | null = null; // other intact copies of blocks
  private freed = new Index('fuu'); // blocks found lying about that the index has no use for any more
  /** Ids of nodes for which the index was lost; of those, the ones where only old pages can be left, where a page is older than others say it should be, and where a damaged page was used. */
  private undated: Range[] = []; private outdated: Range[] = []; private overtaken: Range[] = []; private doubtful: Range[] = [];
  /** The same for blocks: where the index was lost, and where only old pages of it can be left. */
  private unlisted: Range[] = []; private stale: Range[] = [];
  private byParent: Uint32Array | null = null;
  private left = { ...BUDGET };
  private progress: Progress;

  constructor(path: string, progress: Progress = () => {}) {
    this.progress = progress;
    try { this.fd = openSync(path, 'r'); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') throw new PstError('This file can\'t be opened, most likely because Outlook is using it. Close Outlook completely and try again.');
      if (code === 'ENOENT') throw new PstError('This file is no longer there.');
      throw e;
    }
    try {
      this.size = fstatSync(this.fd).size;
      const h = this.read(0, 1024), version = h.length >= 516 && h.toString('latin1', 0, 4) === '!BDN' ? u16(h, 10) : null;
      this.layout = version === null ? this.guess() : version >= 36 ? LAYOUTS.big : version >= 20 ? LAYOUTS.unicode : LAYOUTS.ansi;
      const { wide, big } = this.layout;
      this.crypt = version === null ? 0 : h[wide ? 513 : 461]!;
      if (this.crypt > 2) throw new PstError('This file is locked to a work account on the computer that made it, so its contents can\'t be read here. Open it in Outlook on that computer and export it to a new .pst file.');
      const lost: Record<number, Lost[]> = { [NODES]: [], [BLOCKS]: [] }, weak: Record<number, Weak[]> = { [NODES]: [], [BLOCKS]: [] };
      for (const [kind, at] of [[NODES, wide ? 216 : 184], [BLOCKS, wide ? 232 : 192]] as const)
        if (version === null) lost[kind]!.push([0, Infinity, false]); else this.walk(kind, h, at, [0, Infinity], 99, lost[kind]!, weak[kind]!, new Set());
      if (lost[NODES]!.length || lost[BLOCKS]!.length) { this.damaged = true; this.search(lost, weak); }
      this.nodes.sort(); this.blocks.sort(); if (version === null) this.crypt = this.scrambling();
      if (!this.nodes.n) throw new PstError(version === null ? 'This is not an Outlook data file.' : 'This file is too badly damaged. Nothing that could be read is left of its index.');
    } catch (e) { closeSync(this.fd); throw e; }
  }
  close() { closeSync(this.fd); }
  /** Bytes used to hold the file's indexes. */
  get memory() { return this.nodes.bytes + this.blocks.bytes + this.freed.bytes + (this.byParent?.byteLength ?? 0); }
  /** Call before each item, so that a file built to waste time or memory can't. */
  begin() { this.left = { ...BUDGET }; }

  private read(at: number, length: number): Buffer {
    const b = Buffer.allocUnsafe(length); let n = 0;
    if (at >= 0 && at < this.size) while (n < length) { let got = 0; try { got = readSync(this.fd, b, n, length - n, at + n); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EIO') break; throw e; } if (!got) break; n += got; }
    return b.subarray(0, n);
  }
  /** The start of the file is gone: see which kind of page the rest is made of. */
  private guess(): Layout {
    for (let base = 0; base < Math.min(this.size, 2 ** 28); base += 2 ** 24) {
      const b = this.read(base, 2 ** 24);
      for (const l of [LAYOUTS.unicode, LAYOUTS.big, LAYOUTS.ansi]) for (let o = 0; o + l.page <= b.length; o += l.page) if (valid(b, o, l)) return l;
    }
    throw new PstError('This is not an Outlook data file.');
  }
  /** The same for how its contents are scrambled: only one way makes sense of the start of each node. */
  private scrambling(): number {
    const votes = [0, 0, 0];
    for (let i = 0, tried = 0; i < this.nodes.n && tried < 100; i++) {
      const id = this.nodes.at(i, 1); if (!id || internal(id)) continue;
      let b: Buffer; try { b = this.block(id); } catch { continue; } tried++;
      for (const how of [0, 1, 2]) { const t = Buffer.from(b); if (how) unscramble(t, id - id % 2, how); if (t[2] === 0xec) votes[how]!++; }
    }
    return votes.indexOf(Math.max(...votes));
  }
  private count(p: Buffer, size: number) { const { counts, big } = this.layout; return Math.min(big ? u16(p, counts) : p[counts]!, Math.floor(counts / size)); }
  private leaf(kind: number, p: Buffer, keep: Range[] | null, add: (...v: number[]) => void) {
    const { wide, big } = this.layout, size = kind === NODES ? wide ? 32 : 16 : wide ? 24 : 12;
    for (let i = 0, o = 0, n = this.count(p, size); i < n; i++, o += size) {
      const id = kind === NODES || !wide ? u32(p, o) : u64(p, o); // the upper half of a node's id is padding
      if (keep && !keep.some(r => id >= r[0] && id < r[1])) continue;
      if (kind === NODES) { if (wide) add(id, u64(p, o + 8), u64(p, o + 16), u32(p, o + 24)); else add(id, u32(p, o + 4), u32(p, o + 8), u32(p, o + 12)); continue; }
      const at = wide ? u64(p, o + 8) : u32(p, o + 4), cb = u16(p, o + (wide ? 16 : 8));
      if (at % 64 || at >= this.size) this.faults++; else add(id - id % 2, at / 64, cb + (big ? u16(p, o + 18) : cb) * 65536);
    }
  }
  /** Reads the page that b points to, at o, with its id and its place. */
  private walk(kind: number, b: Buffer, o: number, range: Range, above: number, lost: Lost[], weak: Weak[], seen: Set<number>) {
    const { page, trailer, counts, wide, big } = this.layout, id = wide ? u64(b, o) : u32(b, o), at = wide ? u64(b, o + 8) : u32(b, o + 4), p = this.read(at, page), t = page - trailer, level = p[counts + (big ? 5 : 3)] ?? 99;
    if (p.length < page || p[t] !== kind || p[t + 1] !== kind || level >= above || level > 12 || seen.has(at)) { lost.push([...range, above === 1]); return; }
    seen.add(at);
    // Some tools leave the checksum empty. A wrong one means better copies are used first, and this page last.
    const sum = u32(p, wide ? t + 4 : t + 8);
    if (sum && sum !== checksum(p.subarray(0, t)) || id !== (wide ? u64(p, t + 8) : u32(p, t + 4))) { lost.push([...range, !level || above === 1]); if (!level && sum && sum !== checksum(p.subarray(0, t))) weak.push([range, p]); return; }
    if (!level) { const index = kind === NODES ? this.nodes : this.blocks; this.leaf(kind, p, null, (...v) => index.add(...v)); return; }
    const size = wide ? 24 : 12, n = this.count(p, size), key = (i: number) => wide ? u64(p, i * size) : u32(p, i * size);
    for (let i = 0; i < n; i++) this.walk(kind, p, i * size + (wide ? 8 : 4), [i ? key(i) : range[0], i + 1 < n ? key(i + 1) : range[1]], level, lost, weak, seen);
  }
  /** Read the whole file once for index pages and blocks that the index should have led to, and for second copies of blocks. */
  private search(lost: Record<number, Lost[]>, weak: Record<number, Weak[]>) {
    const { page, trailer, counts, align, tail, max, wide, big } = this.layout, t = page - trailer, step = 2 ** 24;
    // Old copies of index pages survive in unused space. Newer pages have higher ids, and each is the whole truth about the ids between its first and last.
    const pages: Record<number, Leaves> = { [NODES]: new Leaves(), [BLOCKS]: new Leaves() }, loose = new Index('fuu'), key = (kind: number, b: Buffer, o: number) => kind === NODES || !wide ? u32(b, o) : u64(b, o);
    // What pages one level up say about how new the pages with the entries should be.
    const due = new Leaves(), pageId = (b: Buffer, o: number) => wide ? u64(b, o) : u32(b, o);
    this.spare = new Map(); this.blocks.sort();
    for (let base = 0; base < this.size; base += step) {
      const lead = Math.min(base, 65536 + align), b = this.read(base - lead, step + lead);
      for (let o = lead; o + page <= b.length; o += page) {
        const kind = b[o + t]!, level = b[o + counts + (big ? 5 : 3)]!; if (level > 1 || (level && kind !== NODES) || !lost[kind]?.length || !valid(b, o, this.layout)) continue;
        if (level) { const w = wide ? 24 : 12, n = this.count(b.subarray(o, o + page), w); for (let i = 0; i < n; i++) due.add(pageId(b, o + i * w + w / 3), 0, u32(b, o + i * w), i + 1 < n ? u32(b, o + (i + 1) * w) - 1 : 2 ** 32); continue; }
        const size = kind === NODES ? wide ? 32 : 16 : wide ? 24 : 12, n = this.count(b.subarray(o, o + page), size); if (n) pages[kind]!.add(wide ? u64(b, o + t + 8) : u32(b, o + t + 4), base - lead + o, key(kind, b, o), key(kind, b, o + (n - 1) * size));
      }
      for (let end = lead + align; end <= b.length; end += align) {
        const o = end - tail, cb = b[o]! | b[o + 1]! << 8; if (!cb || cb > max) continue;
        const start = end - Math.ceil((cb + tail) / align) * align, id = wide ? u64(b, o + 8) : u32(b, o + 4), at = base - lead + start;
        if (start < 0 || !id || (b[o + 2]! | b[o + 3]! << 8) !== signature(at, id) || u32(b, wide ? o + 4 : o + 8) !== checksum(b.subarray(start, start + cb))) continue;
        const even = id - id % 2, i = this.blocks.find(even), sizes = cb + (big ? 0 : cb) * 65536; // 0: full size not known
        if (i < 0) { if (lost[BLOCKS]!.length) loose.add(even, at / 64, sizes); } else if (this.blocks.at(i, 1) * 64 !== at && this.spare.size < 1e6) this.spare.set(even, [at, sizes]);
      }
      this.progress(Math.min(this.size, base + step), this.size);
    }
    for (const [kind, index] of [[NODES, this.nodes], [BLOCKS, this.blocks]] as const) {
      const gaps = lost[kind]!.sort((a, b) => a[0] - b[0]), old = gaps.filter(g => g[2]).map(([a, b]): Range => [a, b]), newer = kind === NODES ? [...due.newest()] : [], covered: Range[] = [], overtaken: Range[] = []; let g = 0, d = 0; // all go upwards, so one pass is enough
      for (const [at, from, to, id] of pages[kind]!.newest()) {
        while (g < gaps.length && gaps[g]![1] <= from) g++;
        const keep: Range[] = []; for (let k = g; k < gaps.length && gaps[k]![0] <= to; k++) keep.push([Math.max(gaps[k]![0], from), Math.min(gaps[k]![1], to + 1)]);
        if (keep.length) { this.leaf(kind, this.read(at, page), keep, (...v) => index.add(...v)); if (kind === BLOCKS) covered.push([from, to + 1]); }
        while (d < newer.length && newer[d]![2] < from) d++;
        for (let k = d; k < newer.length && newer[k]![1] <= to; k++) if (newer[k]![3] > id) overtaken.push([Math.max(from, newer[k]![1]), Math.min(to, newer[k]![2]) + 1]);
      }
      const all = gaps.map(([a, b]): Range => [a, b]), damaged = weak[kind]!.map(w => w[0]).sort((a, b) => a[0] - b[0]);
      if (gaps.length) if (kind === BLOCKS) { this.unlisted = all; this.stale = old; } else { this.undated = all; this.outdated = old; this.overtaken = overtaken; this.doubtful = damaged; }
      if (kind === BLOCKS && loose.n) {
        index.sort(); const listed = index.n, use: number[] = []; loose.sort();
        for (let i = 0; i < loose.n; i++) { const id = loose.at(i, 0); if (index.find(id, listed) < 0) if (within(all, id) && !within(covered, id)) index.add(id, loose.at(i, 1), loose.at(i, 2)); else this.freed.add(id, loose.at(i, 1), loose.at(i, 2)); }
      }
      for (const [range, p] of weak[kind]!) this.leaf(kind, p, [range], (...v) => index.add(...v));
    }
  }

  // ---- blocks and nodes -----------------------------------------------------------------------------
  private fetch(key: number, at: number, cb: number): { data: Buffer; sound: boolean } | null {
    const { wide, align, tail } = this.layout, total = Math.ceil((cb + tail) / align) * align, b = this.read(at, total), o = total - tail;
    if (b.length < total || (wide ? u64(b, o + 8) : u32(b, o + 4)) !== key) return null;
    const data = b.subarray(0, cb), sum = u32(b, wide ? o + 4 : o + 8);
    return { data, sound: !sum || sum === checksum(data) };
  }
  private block(id: number): Buffer {
    const key = id - id % 2; let from = this.blocks, i = from.find(key);
    if (i < 0) { from = this.freed; i = from.find(key); this.faults++; } // left over from before a change, or from something deleted
    if (i < 0) throw new PstError('Part of this item is missing from the file.');
    let sizes = from.at(i, 2), got = this.fetch(key, from.at(i, 1) * 64, sizes % 65536);
    if (!got?.sound) {
      if (!this.spare) this.search({ [NODES]: [], [BLOCKS]: [] }, { [NODES]: [], [BLOCKS]: [] });
      const other = this.spare!.get(key), copy = other && this.fetch(key, other[0], other[1] % 65536);
      if (copy?.sound) { got = copy; sizes = other![1]; } else this.faults++;
    }
    if (!got) throw new PstError('Part of this item has been overwritten.');
    let data = got.data; const full = Math.floor(sizes / 65536);
    if (this.layout.big && full !== data.length && (full || data.readUInt16BE(0) === 0x789c)) try { data = inflateSync(data, { maxOutputLength: 2 ** 20 }); } catch { this.faults++; throw new PstError('Part of this item has been overwritten.'); }
    if (--this.left.blocks < 0 || (this.left.bytes -= data.length) < 0) throw new PstError('This item is too large to bring in.');
    if (this.crypt && !internal(key)) unscramble(data, key, this.crypt);
    return data;
  }
  /** A node's data as the blocks it is stored in. A block that can't be read is null; losing them all is an error. */
  pieces(id: number): (Buffer | null)[] {
    const out: (Buffer | null)[] = [], { wide } = this.layout, w = wide ? 8 : 4;
    const visit = (id: number, depth: number) => {
      let b: Buffer; try { b = this.block(id); } catch (e) { if (!depth || !(e instanceof PstError) || this.left.bytes < 0 || this.left.blocks < 0) throw e; this.faults++; out.push(null); return; }
      if (!internal(id) || b[0] !== 1) { out.push(b); return; }
      if (depth > 1) throw new PstError('This item is damaged.');
      for (let i = 0, n = Math.min(u16(b, 2), Math.floor((b.length - 8) / w)); i < n; i++) visit(wide ? u64(b, 8 + i * 8) : u32(b, 8 + i * 4), depth + 1);
    };
    if (id) visit(id, 0);
    if (out.length && out.every(p => p === null)) throw new PstError('This item has been overwritten.');
    return out;
  }
  /** How big a node's data says it is, without reading it all. */
  length(id: number): number {
    if (!id) return 0; if (internal(id)) { const b = this.block(id); return b[0] === 1 && b.length >= 8 ? u32(b, 4) : b.length; }
    const key = id - id % 2, from = this.blocks.find(key) < 0 ? this.freed : this.blocks, i = from.find(key); return i < 0 ? 0 : Math.floor(from.at(i, 2) / 65536) || from.at(i, 2) % 65536;
  }
  /** All of a node's data. Unreadable blocks become zeros, so the rest of a big attachment still lines up. */
  bytes(id: number): Buffer { const p = this.pieces(id), gap = Buffer.alloc(this.layout.max); return p.length === 1 ? p[0]! : Buffer.concat(p.map(x => x ?? gap)); }
  subnodes(id: number): Map<number, NodeRef> {
    const out = new Map<number, NodeRef>(), seen = new Set<number>(), wide = this.layout.wide, w = wide ? 8 : 4, num = (b: Buffer, o: number) => wide ? u64(b, o) : u32(b, o);
    const visit = (id: number, depth: number) => {
      if (seen.has(id) || depth > 4) { this.faults++; return; } seen.add(id);
      let b: Buffer; try { b = this.block(id); } catch (e) { if (!(e instanceof PstError) || this.left.blocks < 0) throw e; this.faults++; return; }
      if (b[0] !== 2 || b.length < w) { this.faults++; return; }
      const leaf = b[1] === 0, size = leaf ? w * 3 : w * 2;
      for (let i = 0, o = w; i < u16(b, 2) && o + size <= b.length; i++, o += size) if (leaf) out.set(u32(b, o), { data: num(b, o + w), sub: num(b, o + w * 2) }); else visit(num(b, o + w), depth + 1);
    };
    if (id) visit(id, 0);
    return out;
  }
  /** True when what is known about a node comes from a damaged index page, or from an old one and nothing shows that it is still so. Data that the file still lists is not old: changing anything stores it under a new id. */
  doubt(id: number): boolean {
    if (!within(this.undated, id)) return false;
    const n = this.node(id), lost = (ranges: Range[]) => !n || [n.data, n.sub].some(b => b && within(ranges, b - b % 2));
    return within(this.doubtful, id) || lost(within(this.outdated, id) || within(this.overtaken, id) ? this.unlisted : this.stale);
  }
  node(id: number): (NodeRef & { parent: number }) | null { const i = this.nodes.find(id); return i < 0 ? null : { data: this.nodes.at(i, 1), sub: this.nodes.at(i, 2), parent: this.nodes.at(i, 3) }; }
  private family(): Uint32Array {
    if (this.byParent) return this.byParent;
    let n = 0; const ours = (i: number) => { const t = this.nodes.at(i, 0) & 31; return (t === 2 || t === 4) && this.nodes.at(i, 3) !== this.nodes.at(i, 0); };
    for (let i = 0; i < this.nodes.n; i++) if (ours(i)) n++;
    const a = new Uint32Array(n); n = 0; for (let i = 0; i < this.nodes.n; i++) if (ours(i)) a[n++] = i;
    return this.byParent = a.sort((x, y) => this.nodes.at(x, 3) - this.nodes.at(y, 3) || x - y);
  }
  /** Folders (type 2) or messages (type 4) kept in a folder, by id. The index itself records this, so it survives a broken folder. */
  children(parent: number, type: 2 | 4): number[] {
    const f = this.family(), out: number[] = []; let a = 0, b = f.length;
    while (a < b) { const m = (a + b) >>> 1; if (this.nodes.at(f[m]!, 3) < parent) a = m + 1; else b = m; }
    for (; a < f.length && this.nodes.at(f[a]!, 3) === parent; a++) { const id = this.nodes.at(f[a]!, 0); if ((id & 31) === type) out.push(id); }
    return out;
  }
  /** Folders or messages whose own folder is missing from the index. */
  orphans(type: 2 | 4): number[] {
    const out: number[] = []; let parent = -1, missing = false;
    for (const i of this.family()) { const p = this.nodes.at(i, 3); if (p !== parent) { parent = p; missing = this.nodes.find(p) < 0; } if (missing && (this.nodes.at(i, 0) & 31) === type) out.push(this.nodes.at(i, 0)); }
    return out;
  }
  heap(ref: NodeRef): Heap { return new Heap(this, ref); }
  props(ref: NodeRef): Props { return this.heap(ref).props(); }
}
function valid(b: Buffer, o: number, l: Layout): boolean {
  const t = o + l.page - l.trailer, kind = b[t];
  return (kind === NODES || kind === BLOCKS) && b[t + 1] === kind && u32(b, l.wide ? t + 4 : t + 8) === checksum(b.subarray(o, t));
}

// ---- heaps, property lists and tables --------------------------------------------------------------
interface Cell { type: number; data?: Buffer; ref?: number }
const FIXED: Record<number, number> = { 2: 2, 3: 4, 4: 4, 10: 4, 11: 1, 5: 8, 6: 8, 7: 8, 20: 8, 64: 8 };
const MAX_ROWS = 5_000_000;

export class Heap {
  readonly file: PstFile;
  readonly subs: Map<number, NodeRef>;
  private parts: (Buffer | null)[];
  private kind: number;
  private root: number;
  constructor(file: PstFile, ref: NodeRef) {
    this.file = file; this.parts = file.pieces(ref.data); this.subs = file.subnodes(ref.sub);
    const b = this.parts[0]; if (!b || b.length < 12 || b[2] !== 0xec) throw new PstError('This item\'s details are damaged.');
    this.kind = b[3]!; this.root = u32(b, 4);
  }
  get(id: number): Buffer {
    if (!id) return Buffer.alloc(0);
    const big = this.file.layout.big, b = this.parts[big ? id >>> 19 : id >>> 16], n = (id >>> 5) & (big ? 0x3fff : 0x7ff);
    if (!b || b.length < 2 || !n) throw new PstError('Part of this item could not be read.');
    const map = u16(b, 0); if (map + 6 + n * 2 > b.length || n > u16(b, map)) throw new PstError('Part of this item is damaged.');
    const from = u16(b, map + 2 + n * 2), to = u16(b, map + 4 + n * 2); if (to < from || to > b.length) throw new PstError('Part of this item is damaged.');
    return b.subarray(from, to);
  }
  /** A value kept in this heap, or in a node of its own when it is large. */
  value(id: number): Buffer { if (!(id & 31)) return this.get(id); const s = this.subs.get(id); if (!s) throw new PstError('Part of this item is missing.'); return this.file.bytes(s.data); }
  private *records(id: number): Generator<Buffer> {
    const h = this.get(id), file = this.file, seen = new Set<number>(), get = (id: number) => this.get(id);
    if (h.length < 8 || h[0] !== 0xb5 || h[3]! > 8) throw new PstError('This item\'s details are damaged.');
    const key = h[1]!, size = h[2]!;
    function* level(id: number, depth: number): Generator<Buffer> {
      const w = depth ? key + 4 : key + size; if (!w || seen.has(id)) { file.faults++; return; } seen.add(id);
      let b: Buffer; try { b = get(id); } catch { file.faults++; return; }
      for (let o = 0; o + w <= b.length; o += w) if (depth) yield* level(u32(b, o + key), depth - 1); else yield b.subarray(o, o + w);
    }
    if (u32(h, 4)) yield* level(u32(h, 4), h[3]!);
  }
  props(): Props {
    if (this.kind !== 0xbc) throw new PstError('This item\'s details are damaged.');
    const cells = new Map<number, Cell>();
    for (const r of this.records(this.root)) if (r.length >= 8) { const type = u16(r, 2), n = FIXED[type]; cells.set(u16(r, 0), n !== undefined && n <= 4 ? { type, data: r.subarray(4, 8) } : { type, ref: u32(r, 4) }); }
    return new Props(this, cells);
  }
  /** The rows of a table, each with its id under 0x67f2. */
  *rows(): Generator<Props> {
    const h = this.kind === 0x7c ? this.get(this.root) : null; if (!h || h.length < 22 || h[0] !== 0x7c) throw new PstError('This list is damaged.');
    const n = h[1]!, bits = u16(h, 6), width = u16(h, 8), at = u32(h, 14); if (!at || width < 4) return;
    const cols = Array.from({ length: Math.min(n, Math.floor((h.length - 22) / 8)) }, (_, i) => ({ type: u16(h, 22 + i * 8), id: u16(h, 24 + i * 8), at: u16(h, 26 + i * 8), size: h[28 + i * 8]!, bit: h[29 + i * 8]! }));
    const index = new Map<number, number>(); try { for (const r of this.records(u32(h, 10))) { if (r.length >= 6) index.set(u32(r, 0), r.length >= 8 ? u32(r, 4) : u16(r, 4)); if (index.size > MAX_ROWS) break; } } catch { this.file.faults++; }
    const parts = at & 31 ? this.file.pieces(this.subs.get(at)?.data ?? 0) : [this.get(at)], per = Math.floor((parts[0]?.length ?? this.file.layout.max) / width);
    for (const [k, p] of parts.entries()) if (p) for (let i = 0; (i + 1) * width <= p.length && k * per + i < MAX_ROWS; i++) {
      const row = p.subarray(i * width, (i + 1) * width), id = u32(row, 0);
      if (index.size && index.get(id) !== k * per + i) continue; // left over from a deleted row
      const cells = new Map<number, Cell>([[0x67f2, { type: 3, data: row.subarray(0, 4) }]]);
      for (const c of cols) if (c.at + c.size <= width && row[bits + (c.bit >> 3)]! & (128 >> (c.bit & 7))) cells.set(c.id, FIXED[c.type] !== undefined ? { type: c.type, data: row.subarray(c.at, c.at + c.size) } : { type: c.type, ref: c.size >= 4 ? u32(row, c.at) : 0 });
      yield new Props(this, cells);
    }
  }
}

const CHARSETS: Record<number, string> = { 874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 1200: 'utf-16le', 1201: 'utf-16be', 10000: 'macintosh', 20866: 'koi8-r', 21866: 'koi8-u', 50220: 'iso-2022-jp', 50221: 'iso-2022-jp', 50222: 'iso-2022-jp', 51932: 'euc-jp', 51949: 'euc-kr', 54936: 'gb18030', 65001: 'utf-8' };
/** Text without the zeros that fill up its field. */
export const unpad = (s: string) => { let n = s.length; while (n && s.charCodeAt(n - 1) === 0) n--; return s.slice(0, n); };
export function decodeText(b: Uint8Array, codepage: number): string {
  const name = CHARSETS[codepage] ?? (codepage >= 1250 && codepage <= 1258 ? `windows-${codepage}` : codepage > 28591 && codepage <= 28605 ? `iso-8859-${codepage - 28590}` : 'windows-1252');
  try { return new TextDecoder(name).decode(b); } catch { return Buffer.from(b).toString('latin1'); }
}
/** Windows counts 100-nanosecond steps from 1601. */
export const fileTime = (b: Buffer) => { const t = u64(b, 0) / 1e4 - 11_644_473_600_000; return t > -11_644_473_600_000 && t < 4e13 ? Math.round(t) : null; };

/** An item's properties by number. A property that is missing or unreadable is simply absent. */
export class Props {
  readonly heap: Heap;
  readonly cells: Map<number, Cell>;
  codepage: number;
  constructor(heap: Heap, cells: Map<number, Cell>) { this.heap = heap; this.cells = cells; this.codepage = heap.file.codepage; this.codepage = this.num(0x3ffd) || this.num(0x3fde) || this.codepage; }
  type(id: number) { return this.cells.get(id)?.type; }
  bytes(id: number): Buffer | null {
    const c = this.cells.get(id); if (!c) return null; if (c.data) return c.data;
    try { return this.heap.value(c.ref!); } catch (e) { if (!(e instanceof PstError)) throw e; this.heap.file.faults++; return null; }
  }
  num(id: number): number | undefined { const c = this.cells.get(id), b = c && this.bytes(id); return !b ? undefined : c.type === 2 && b.length >= 2 ? b.readInt16LE(0) : c.type === 11 ? b[0]! : c.type === 3 && b.length >= 4 ? b.readInt32LE(0) : undefined; }
  flag(id: number): boolean { return Boolean(this.num(id)); }
  date(id: number): number | null { const b = this.type(id) === 64 ? this.bytes(id) : null; return b && b.length >= 8 ? fileTime(b) : null; }
  text(id: number): string {
    const type = this.type(id); if (type !== 0x1f && type !== 0x1e) return '';
    const b = this.bytes(id); return b ? unpad(type === 0x1f ? b.toString('utf16le') : decodeText(b, this.codepage)) : '';
  }
  /** A property holding several texts. */
  texts(id: number): string[] { const type = this.type(id); return type !== 0x101f && type !== 0x101e ? [] : this.list(id).map(b => unpad(type === 0x101f ? b.toString('utf16le') : decodeText(b, this.codepage))); }
  list(id: number): Buffer[] {
    const b = this.bytes(id); if (!b || b.length < 4) return [];
    const n = Math.min(u32(b, 0), Math.floor((b.length - 4) / 4)), at = (i: number) => i < n ? u32(b, 4 + i * 4) : b.length;
    return Array.from({ length: n }, (_, i) => b.subarray(at(i), Math.max(at(i), at(i + 1))));
  }
  /** The node behind an embedded message or object. */
  object(id: number): NodeRef | null { const b = this.type(id) === 13 ? this.bytes(id) : null; return b && b.length >= 4 ? this.heap.subs.get(u32(b, 0)) ?? null : null; }
  /** A large value's node, so it can be sized before it is read. */
  external(id: number): NodeRef | null { const c = this.cells.get(id); return c?.ref !== undefined && c.ref & 31 ? this.heap.subs.get(c.ref) ?? null : null; }
}
