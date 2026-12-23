import { deflateSync } from 'node:zlib';
import { checksum, signature, unscramble } from '../../src/engine/importers/pst-file.ts';

// Writes small Outlook data files for tests, in all three layouts and all three ways of scrambling, following [MS-PST].

export type Layout = 'ansi' | 'unicode' | 'big';
type Value = { type: number; data: Buffer };
export type Props = Record<number, Value>;
export interface File { props: Props; message?: Item }
export interface Item { props: Props; to?: Props[]; files?: File[] }
export interface Folder { name: string; kind?: string; hidden?: boolean; items?: Item[]; folders?: Folder[] }
export interface Pst { layout?: Layout; crypt?: 0 | 1 | 2; folders: Folder[]; /** Named properties: [set, number or text]. The first gets 0x8000. */ names?: [set: string, key: number | string][]; password?: number }

export const text = (s: string): Value => ({ type: 0x1f, data: Buffer.from(s, 'utf16le') }), ansi = (s: string | Buffer): Value => ({ type: 0x1e, data: Buffer.from(s as string, 'latin1') });
export const int = (n: number): Value => { const data = Buffer.alloc(4); data.writeInt32LE(n | 0); return { type: 3, data }; }, bool = (v: boolean): Value => ({ type: 11, data: Buffer.from([Number(v), 0, 0, 0]) }), bin = (data: Buffer): Value => ({ type: 0x102, data });
export const time = (t: number): Value => { const data = Buffer.alloc(8); data.writeBigUInt64LE(BigInt(t + 11_644_473_600_000) * 10_000n); return { type: 64, data }; };

const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }, u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }, u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const pad = (b: Buffer, n: number) => Buffer.concat([b, Buffer.alloc(Math.max(0, n - b.length))]), chunks = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

const ALL = Buffer.from(Array.from({ length: 256 }, (_, i) => i)), PLAIN = Buffer.from(ALL); unscramble(PLAIN, 0, 1); const ENCODE = Buffer.alloc(256); PLAIN.forEach((v, i) => { ENCODE[v] = i; });
function scramble(data: Buffer, id: number, how: number): Buffer { const b = Buffer.from(data); if (how === 1) b.forEach((v, i) => { b[i] = ENCODE[v]!; }); else unscramble(b, id, how); return b; }

export function writePst(spec: Pst): Buffer {
  const kind = spec.layout ?? 'unicode', wide = kind !== 'ansi', big = kind === 'big', crypt = spec.crypt ?? 0, align = big ? 512 : 64, tail = big ? 24 : wide ? 16 : 12, max = big ? 65512 : wide ? 8176 : 8180, page = big ? 4096 : 512, id = (n: number) => wide ? u64(n) : u32(n), w = wide ? 8 : 4;
  const file: Buffer<ArrayBufferLike>[] = [Buffer.alloc(big ? 8192 : 1024)]; let at = file[0]!.length, next = 4, index = 0x400;
  const blocks: [id: number, at: number, stored: number, full: number][] = [], nodes: [id: number, data: number, sub: number, parent: number][] = [];
  const append = (b: Buffer) => { file.push(b); at += b.length; };
  const block = (data: Buffer<ArrayBufferLike>, inner = false): number => {
    const bid = next + (inner ? 2 : 0), full = data.length; next += 4;
    if (!inner && crypt) data = scramble(data, bid, crypt); else if (big && full > 200) { const z = deflateSync(data); if (z.length < full) data = z; }
    const size = Math.ceil((data.length + tail) / align) * align, sum = u32(checksum(data)), head = [u16(data.length), u16(signature(at, bid))];
    blocks.push([bid, at, data.length, full]); append(Buffer.concat([pad(data, size - tail), ...head, ...wide ? [sum, u64(bid)] : [u32(bid), sum], ...big ? [u16(0), u16(full), u32(0)] : []])); return bid;
  };
  const store = (data: Buffer): number => {
    if (data.length <= max) return block(data);
    const parts: number[] = []; for (let o = 0; o < data.length; o += max) parts.push(block(data.subarray(o, o + max)));
    const list = (level: number, ids: number[], total: number) => block(Buffer.concat([Buffer.from([1, level]), u16(ids.length), u32(total), ...ids.map(id)]), true), fit = Math.floor((max - 8) / w);
    return parts.length <= fit ? list(1, parts, data.length) : list(2, chunks(parts, fit).map((c, i, all) => list(1, c, i < all.length - 1 ? fit * max : data.length - i * fit * max)), data.length);
  };
  const subs = (list: [nid: number, data: number, sub: number][]): number => !list.length ? 0 : block(Buffer.concat([Buffer.from([2, 0]), u16(list.length), ...wide ? [u32(0)] : [], ...list.sort((a, b) => a[0] - b[0]).flatMap(([n, d, s]) => [id(n), id(d), id(s)])]), true);

  /** A heap with one block of small things. What does not fit goes into nodes of its own. */
  class Heap {
    items: Buffer<ArrayBufferLike>[] = [Buffer.alloc(8)]; size = 20; apart: [number, number, number][] = [];
    add(b: Buffer): number { if (!b.length) return 0; if (b.length > 3000 || this.size + b.length + this.items.length * 2 + 200 > max) { const nid = (index++ << 5) | 0x1f; this.apart.push([nid, store(b), 0]); return nid; } this.items.push(b); this.size += b.length; return this.items.length << 5; }
    /** The heap's one sorted list. Its head comes first, where Outlook puts it. */
    list(records: Buffer[], key: number, entry: number): number { this.items[0] = Buffer.concat([Buffer.from([0xb5, key, entry, 0]), u32(records.length ? this.add(Buffer.concat(records)) : 0)]); return 0x20; }
    close(client: number, root: number): Buffer { let o = 12; const map = [u16(this.items.length), u16(0), ...this.items.map(i => { const at = u16(o); o += i.length; return at; }), u16(o)], even = o % 2 ? Buffer.alloc(1) : Buffer.alloc(0); return Buffer.concat([u16(o + even.length), Buffer.from([0xec, client]), u32(root), u32(0), ...this.items, even, ...map]); }
  }
  const bag = (p: Props, more: [number, number, number][] = [], object?: (h: Heap) => Buffer): [data: number, sub: number] => {
    const h = new Heap(), records: Buffer<ArrayBufferLike>[] = Object.entries(p).map(([k, v]) => [Number(k), v] as const).sort((a, b) => a[0] - b[0]).map(([k, v]) => { const v2 = kind === 'ansi' && v.type === 0x1f ? ansi(v.data.toString('utf16le')) : v; return Buffer.concat([u16(k), u16(v2.type), v2.data.length === 4 && [3, 11, 2, 4].includes(v2.type) ? v2.data : u32(h.add(v2.data))]); });
    if (object) records.push(object(h)); records.sort((a, b) => a.readUInt16LE(0) - b.readUInt16LE(0));
    const root = h.list(records, 2, 6), data = store(h.close(0xbc, root)); return [data, subs([...h.apart, ...more])];
  };
  const table = (rows: { id: number; props: Props }[], columns: [id: number, type: number][]): [data: number, sub: number] => {
    const h = new Heap(), cols = [[0x67f2, 3], [0x67f3, 3], ...columns.filter(c => c[1] !== 11), ...columns.filter(c => c[1] === 11)] as [number, number][]; let o = 0; const places = cols.map(([, t]) => { const n = t === 64 ? 8 : t === 11 ? 1 : 4, p = { at: o, n }; o += n; return p; }), fours = places.filter(p => p.n > 1).reduce((n, p) => n + p.n, 0), width = o + Math.ceil(cols.length / 8);
    const body = rows.map(r => { const b = Buffer.alloc(width); cols.forEach(([c, t], i) => { let v: Value | undefined = c === 0x67f2 ? int(r.id) : c === 0x67f3 ? int(1) : r.props[c]; if (!v) return; if (kind === 'ansi' && v.type === 0x1f) v = ansi(v.data.toString('utf16le')); (t === 3 || t === 11 || t === 64 ? v.data : u32(h.add(v.data))).copy(b, places[i]!.at, 0, places[i]!.n); b[o + (i >> 3)]! |= 128 >> (i & 7); }); return b; });
    const per = Math.floor(max / width), data = Buffer.concat(chunks(body, per).map((c, i, all) => i < all.length - 1 ? pad(Buffer.concat(c), max) : Buffer.concat(c)));
    const order = h.list(rows.map((r, i) => ({ id: r.id >>> 0, i })).sort((a, b) => a.id - b.id).map(r => Buffer.concat([u32(r.id), wide ? u32(r.i) : u16(r.i)])), 4, wide ? 4 : 2), where = h.add(data);
    const info = h.add(Buffer.concat([Buffer.from([0x7c, cols.length]), u16(fours), u16(fours), u16(o), u16(width), u32(order), u32(where), u32(0), ...cols.map(([c, t], i) => ({ c, t: kind === 'ansi' && t === 0x1f ? 0x1e : t, i })).sort((a, b) => a.c - b.c).map(({ c, t, i }) => Buffer.concat([u16(t), u16(c), u16(places[i]!.at), Buffer.from([places[i]!.n, i])]))]));
    const main = store(h.close(0x7c, info)); return [main, subs(h.apart)];
  };
  const content = (m: Item): [data: number, sub: number] => {
    const more: [number, number, number][] = [], columns = (rows: Props[]) => [...new Map(rows.flatMap(r => Object.entries(r).map(([k, v]) => [Number(k), v.type] as [number, number])))];
    if (m.to) more.push([0x692, ...table(m.to.map((props, i) => ({ id: i + 1, props })), columns(m.to))]);
    if (m.files) {
      const list = m.files.map(f => { const nid = (index++ << 5) | 5; let inner: [number, number, number] | undefined; if (f.message) inner = [(index++ << 5) | 4, ...content(f.message)]; more.push([nid, ...bag(f.props, inner && [inner], inner && (h => Buffer.concat([u16(0x3701), u16(13), u32(h.add(Buffer.concat([u32(inner[0]), u32(0)])))])))]); return { id: nid, props: { 0xe20: int(1), 0x3705: f.props[0x3705] ?? int(1) } }; });
      more.push([0x671, ...table(list, [[0xe20, 3], [0x3705, 3]])]);
    }
    return bag(m.props, more);
  };
  const put = (nid: number, parent: number, [data, sub]: [number, number]) => { nodes.push([nid, data, sub, parent]); };
  const folder = (nid: number, parent: number, f: Folder) => {
    const below = (f.folders ?? []).map(x => ({ nid: (index++ << 5) | 2, x })), items = (f.items ?? []).map(x => ({ nid: (index++ << 5) | 4, x }));
    put(nid, parent, bag({ 0x3001: text(f.name), 0x3602: int(items.length), 0x3603: int(0), 0x360a: bool(below.length > 0), ...f.kind ? { 0x3613: text(f.kind) } : {}, ...f.hidden ? { 0x10f4: bool(true) } : {} } as Props));
    put(nid + 11, 0, table(below.map(b => ({ id: b.nid, props: { 0x3001: text(b.x.name) } })), [[0x3001, 0x1f]])); put(nid + 12, 0, table(items.map(i => ({ id: i.nid, props: { 0x37: i.x.props[0x37] ?? text('') } })), [[0x37, 0x1f]])); put(nid + 13, 0, table([], [[0x37, 0x1f]]));
    for (const i of items) put(i.nid, nid, content(i.x)); for (const b of below) folder(b.nid, nid, b.x);
  };
  const sets = [...new Set((spec.names ?? []).map(n => n[0]))].filter(s => s !== PUBLIC), strings: Buffer[] = []; let o = 0;
  const entries = (spec.names ?? []).map(([set, key], i) => { const n = set === PUBLIC ? 2 : sets.indexOf(set) + 3; if (typeof key === 'number') return Buffer.concat([u32(key), u16(n << 1), u16(i)]); const t = Buffer.from(key, 'utf16le'), b = pad(Buffer.concat([u32(t.length), t]), Math.ceil((t.length + 4) / 4) * 4), here = o; strings.push(b); o += b.length; return Buffer.concat([u32(here), u16(n << 1 | 1), u16(i)]); });
  put(0x61, 0, bag({ 1: int(251), 2: bin(Buffer.concat(sets.map(s => Buffer.from(s, 'hex')))), 3: bin(Buffer.concat(entries)), 4: bin(Buffer.concat(strings)) }));
  const main = (index++ << 5) | 2; put(0x21, 0, bag({ 0xff9: bin(Buffer.alloc(16, 7)), 0x3001: text('Test'), 0x35e0: bin(Buffer.concat([Buffer.alloc(20), u32(main)])), ...spec.password ? { 0x67ff: int(spec.password) } : {} } as Props));
  put(0x122, 0x122, bag({ 0x3001: text(''), 0x3602: int(0), 0x3603: int(0), 0x360a: bool(true) })); put(0x12d, 0, table([{ id: main, props: { 0x3001: text('Top of Outlook data file') } }], [[0x3001, 0x1f]])); put(0x12e, 0, table([], [[0x37, 0x1f]])); put(0x12f, 0, table([], [[0x37, 0x1f]]));
  folder(main, 0x122, { name: 'Top of Outlook data file', folders: spec.folders });

  // The two indexes, each a tree of pages.
  let pages = 1; const room = big ? 4056 : wide ? 488 : 496;
  const sheet = (type: number, level: number, entries: Buffer[], size: number): [key: Buffer, id: number, at: number] => {
    append(Buffer.alloc((page - at % page) % page)); const bid = pages++ * 4, cap = Math.floor(room / size), counts = big ? [u16(entries.length), u16(cap), Buffer.from([size, level, 0, 0])] : [Buffer.from([entries.length, cap, size, level])], body = pad(Buffer.concat([pad(Buffer.concat(entries), room), ...counts]), page - tail), sum = u32(checksum(body)), here = at;
    append(Buffer.concat([body, Buffer.from([type, type]), u16(signature(at, bid)), ...wide ? [sum, u64(bid)] : [u32(bid), sum], ...big ? [Buffer.alloc(8)] : []])); return [entries[0]!.subarray(0, w), bid, here];
  };
  const tree = (type: number, entries: Buffer[], size: number) => { let level = 0, row = chunks(entries, Math.floor(room / size)).map(c => sheet(type, 0, c, size)); while (row.length > 1) { level++; row = chunks(row, Math.floor(room / (w * 3))).map(c => sheet(type, level, c.map(([k, b, a]) => Buffer.concat([k, id(b), id(a)])), w * 3)); } return row[0]!; };
  const [, nid, nat] = tree(0x81, nodes.sort((a, b) => a[0] - b[0]).map(([n, d, s, p]) => Buffer.concat([id(n), id(d), id(s), u32(p), ...wide ? [u32(0)] : []])), wide ? 32 : 16);
  const [, bid, bat] = tree(0x80, blocks.sort((a, b) => a[0] - b[0]).map(([b, a, n, f]) => Buffer.concat([id(b), id(a), u16(n), ...big ? [u16(f), u16(2), u16(0)] : [u16(2), ...wide ? [u32(0)] : []]])), wide ? 24 : 12);
  const h = file[0]!; h.write('!BDN', 0, 'latin1'); h.write('SM', 8, 'latin1'); h.writeUInt16LE(big ? 36 : wide ? 23 : 14, 10); h.writeUInt16LE(19, 12); h[14] = h[15] = 1;
  if (wide) { u64(at).copy(h, 184); u64(nid).copy(h, 216); u64(nat).copy(h, 224); u64(bid).copy(h, 232); u64(bat).copy(h, 240); h[512] = 0x80; h[513] = crypt; } else { u32(at).copy(h, 168); u32(nid).copy(h, 184); u32(nat).copy(h, 188); u32(bid).copy(h, 192); u32(bat).copy(h, 196); h[460] = 0x80; h[461] = crypt; }
  u32(checksum(h.subarray(8, 479))).copy(h, 4); return Buffer.concat(file);
}
export const PUBLIC = '2903020000000000c000000000000046';
