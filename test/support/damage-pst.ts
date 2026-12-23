// Breaks copies of Outlook data files in several ways and counts what our reader and the pst-extractor library still get out of them:
//   node test/support/damage-pst.ts <folder of samples> <empty folder for the broken copies> [part of a file name]
// Each reader runs in a process of its own with a time limit. An item counts as whole when it is exactly what the undamaged file gives.
// "Unmarked" is the number that must stay 0: items that differ from the original although our reader did not mark them as damaged.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PstItem } from '../../src/engine/importers/pst-items.ts';

const hash = (...x: (string | Uint8Array)[]) => { const h = createHash('sha256'); for (const v of x) h.update(v).update('\0'); return h.digest('hex').slice(0, 20); };
type Item = [key: string, marked: boolean, about: string];
/** aside: items in folders meant only for Outlook itself. They are not brought in, but once such a folder's own record is gone nothing tells it from any other. */
type Result = { items: Item[]; bad: number; error?: string; aside?: string[] };

async function ours(file: string, all: boolean): Promise<Result> {
  const { PstReader } = await import('../../src/engine/importers/pst-items.ts'), out: Result = { items: [], bad: 0 };
  try {
    const r = new PstReader(file, undefined, Date.UTC(2026, 0, 1)), view = (i: PstItem): Item | null => {
      // A message's own words and files. Addresses may differ when what they were looked up in is gone.
      if (i.type === 'message') { const text = Buffer.from(i.raw).toString('latin1'); return [hash(text.replace(/^(?:(?:from|to|cc|bcc|sender):|attendee[;:])[^\r\n]*(\r\n[ \t][^\r\n]*)*\r\n/gim, '').replace(/--=_[\w.-]+|boundary="[^"]*"/g, '')), i.damaged, `${i.path.join('/')}: ${i.meta.subject}`.slice(0, 80)]; }
      if (i.type === 'events') return [hash(JSON.stringify(i.events.map(e => ({ ...e, organizer: '', attendees: e.attendees.length })))), i.damaged, i.events[0]?.subject ?? ''];
      return i.type === 'contact' ? [hash(JSON.stringify(i.contact)), i.damaged, i.contact.name] : i.type === 'task' ? [hash(JSON.stringify(i.task)), i.damaged, i.task.subject] : null;
    };
    for (const i of r.items()) { if (i.type === 'bad') out.bad++; const v = view(i); if (v) out.items.push(v); }
    if (all) { const x = r as any, placed = new Set(x.places.flatMap((p: any) => p.ids)); out.aside = []; for (let n = 0; n < x.file.nodes.n; n++) { const id = x.file.nodes.at(n, 0); if ((id & 31) === 4 && !placed.has(id)) try { x.file.begin(); const v = view(x.item(id, { path: [], deleted: false })); if (v) out.aside.push(v[0]); } catch { /* not readable in the whole file either */ } } }
  } catch (e) { out.error = (e as Error).message; }
  return out;
}
function theirs(file: string): Result {
  const out: Result = { items: [], bad: 0 }, lib = createRequire(import.meta.url)('pst-extractor') as any;
  const visit = (f: any) => {
    try { for (let m = f.getNextChild(); m; m = f.getNextChild()) try {
      const files: Buffer[] = []; for (let i = 0; i < m.numberOfAttachments; i++) { const s = m.getAttachment(i).fileInputStream; if (s) for (let b = Buffer.alloc(8176), n = s.readBlock(b); n > 0; n = s.readBlock(b)) files.push(Buffer.from(b.subarray(0, n))); }
      out.items.push([hash(m.subject, String(m.clientSubmitTime), m.body, m.bodyHTML, ...files), false, m.subject]);
    } catch { out.bad++; } } catch { out.bad++; }
    let below: any[] = []; try { below = f.getSubFolders(); } catch { /* lost */ } for (const s of below) visit(s);
  };
  try { visit(new lib.PSTFile(file).getRootFolder()); } catch (e) { out.error = String((e as Error).message).slice(0, 100); }
  return out;
}

if (process.argv[2] === '--one') {
  const real = console.log; console.log = console.error = () => {}; const r = process.argv[3] !== 'lib' ? await ours(process.argv[4]!, process.argv[3] === 'all') : theirs(process.argv[4]!); real(JSON.stringify(r)); process.exit(0);
}
const [dir, work, only = ''] = process.argv.slice(2); if (!dir || !work) { console.error('Usage: node test/support/damage-pst.ts <folder of samples> <empty folder> [part of a file name]'); process.exit(2); }
const run = (who: string, file: string): Result & { ms: number } => { const t = performance.now(), r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--one', who, file], { encoding: 'utf8', timeout: 180_000, maxBuffer: 1e9 }), ms = Math.round(performance.now() - t); try { return { ...JSON.parse(r.stdout), ms }; } catch { return { items: [], bad: 0, error: r.error ? 'no answer in three minutes' : `the process died (${r.signal ?? r.status})`, ms }; } };
let seed = 1; const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }, noise = (b: Buffer, at: number, n: number) => { for (let i = at; i < Math.min(b.length, at + n); i++) b[i] = Math.floor(random() * 256); };
const pages = (share: number) => (b: Buffer) => { const big = b[10]! >= 36, size = big ? 4096 : 512; for (let i = 0; i < Math.ceil(b.length / size * share); i++) noise(b, Math.floor(random() * (b.length - 1024) / size) * size + 1024, size); return b; };
const root = (b: Buffer, at: number) => noise(b, Number(b.readBigUInt64LE(at)), b[10]! >= 36 ? 4096 : 512);
const DAMAGE: [string, (b: Buffer) => Buffer][] = [
  ['cut at 25 %', b => b.subarray(0, Math.floor(b.length * 0.25))], ['cut at 50 %', b => b.subarray(0, Math.floor(b.length / 2))], ['cut at 90 %', b => b.subarray(0, Math.floor(b.length * 0.9))],
  ['0.1 % of pages overwritten', pages(0.001)], ['1 % of pages overwritten', pages(0.01)], ['5 % of pages overwritten', pages(0.05)],
  ['header wiped', b => b.fill(0, 0, 1024)], ['root of the folder index gone', b => { root(b, 224); return b; }], ['root of the block index gone', b => { root(b, 240); return b; }], ['both roots gone', b => { root(b, 224); root(b, 240); return b; }],
];
let unmarked = 0; const cell = (n: number, of: number) => `${n}/${of}`.padStart(9);
for (const name of readdirSync(dir).filter(f => /\.(pst|ost)$/i.test(f) && f.includes(only)).sort()) {
  seed = 1; const file = path.join(dir, name), good = run('all', file), aside = new Set(good.aside), base = run('lib', file); if (good.items.length < 10) continue;
  const known = (r: Result) => { const m = new Map<string, number>(); for (const [k] of r.items) m.set(k, (m.get(k) ?? 0) + 1); return m; };
  const score = (r: Result, all: Map<string, number>) => { const left = new Map(all); let whole = 0, marked = 0; const odd: string[] = []; for (const [k, m, about] of r.items) { const n = left.get(k) ?? 0; if (n) { left.set(k, n - 1); whole++; } else if (m) marked++; else if (!aside.has(k)) odd.push(about); } return { whole, marked, odd }; };
  console.log(`\n${name}, ${good.items.length} items (library ${base.items.length})\n${' '.repeat(32)}     whole   marked  unmarked  reported lost     time |   library`);
  for (const [what, harm] of DAMAGE) {
    const copy = path.join(work, `broken${path.extname(name)}`); writeFileSync(copy, harm(readFileSync(file)));
    const a = run('ours', copy), b = run('lib', copy), s = score(a, known(good)), l = score(b, known(base)); unmarked += s.odd.length; rmSync(copy);
    console.log(`${what.padEnd(32)} ${cell(s.whole, good.items.length)} ${String(s.marked).padStart(8)} ${String(s.odd.length).padStart(9)} ${String(a.bad).padStart(14)} ${String(a.ms).padStart(6)}ms | ${cell(l.whole, base.items.length)}${l.odd.length ? ` and ${l.odd.length} wrong` : ''}${b.error ? ` (${b.error})` : ''}${a.error ? `   ours: ${a.error}` : ''}`);
    for (const o of s.odd.slice(0, 3)) console.log(`      unmarked: ${o}`);
  }
}
console.log(`\nItems presented as whole that were not: ${unmarked}`); process.exitCode = unmarked ? 1 : 0;
