// Gets the mail out of a mailbox without the app, for when the app can't do it: every message as an .eml file, in folders like those it was in.
//   node scripts/open-mailbox.ts <mail folder> <empty folder>
// The mail folder is the one with "content" in it. It is only read, never changed. If it's encrypted, the recovery key is asked for.
// It needs no index: each message says by itself where it belongs. A damaged message is left out, and all others are saved.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileName } from '../src/engine/importers/export.ts';
import { summarize } from '../src/engine/mime.ts';
import { ContentStore, type Origin } from '../src/engine/store/content.ts';
import { kindOf } from '../src/engine/store/db.ts';
import { Cabinet, Key } from '../src/engine/store/keys.ts';
import { unsealFile } from '../src/engine/store/sealing.ts';

const stop = (why: string): never => { console.error(why); process.exit(1); };
const [from = '', to = ''] = process.argv.slice(2).map(p => path.resolve(p)), content = path.join(from, 'content');
if (!from || !to) stop('Usage: node scripts/open-mailbox.ts <mail folder> <empty folder>');
if (!existsSync(content)) stop(`There is no mail in ${from}. Choose the folder that has "content" in it.`);
if (`${to}${path.sep}`.startsWith(`${from}${path.sep}`)) stop('Save the messages somewhere outside the mail folder.');
mkdirSync(to, { recursive: true }); if (readdirSync(to).length) stop(`${to} isn't empty.`);

/** The mail files, with those that were set aside because they were damaged after the others: most of what is in them was saved long ago. */
const files = [...readdirSync(content).filter(f => /^\d+\.db$/.test(f)).sort().map(f => ({ file: path.join(content, f), n: parseInt(f) })),
  ...(existsSync(path.join(from, 'quarantine')) ? readdirSync(path.join(from, 'quarantine')) : []).flatMap(f => { const n = /^(content-(\d+)-\d+\.db)(\.sealed)?$/.exec(f); return n ? [{ file: path.join(from, 'quarantine', n[1]!), n: Number(n[2]) }] : []; })];
let key: Key | null = null;
if (existsSync(path.join(from, 'index.db')) || files.some(f => ['sealed', 'other'].includes(kindOf(f.file, null)) || existsSync(`${f.file}.sealed`))) {
  // Without the encrypted index it can also be a file of an ordinary mailbox that has lost its beginning.
  const sure = existsSync(path.join(from, 'index.db')), ask = createInterface({ input: process.stdin, output: process.stdout }), typed = await ask.question(`Recovery key${sure ? '' : ' (or only Enter, if this mail was never encrypted)'}: `); ask.close();
  if (sure || typed.trim()) try { key = Key.read(typed); } catch (e) { stop((e as Error).message); }
  // Any one of these is enough to know the key, because the others may be what is damaged.
  const right = [() => !key, () => files.some(f => kindOf(f.file, key!.lock(`content/${f.n}`)) === 'sealed'), () => new Cabinet(from, key).read('profile') !== null, ...['', 'content', 'backup'].map(d => () => (JSON.parse(readFileSync(path.join(from, d, 'key.json'), 'utf8')) as { check: string }).check === key!.check)];
  if (!right.some(is => { try { return is(); } catch { return false; } })) stop('This is a recovery key, but not the one for this mail.');
}

// Where the folders were. Without this copy there are still the names that the messages carry.
interface Named { id: number; account_id: string; parent_id: number | null; name: string; remote_id: string | null }
const folders = new Map<number, Named>(), accounts = new Map<string, string>(), cabinet = new Cabinet(from, key);
for (const name of ['profile', 'calendar']) try {
  const text = cabinet.read(name); if (text === null) continue; writeFileSync(path.join(to, `${name}.json`), text, { mode: 0o600 });
  if (name === 'profile') { const p = JSON.parse(text) as { accounts: { id: string; email: string; name: string }[]; folders: Named[] }; for (const a of p.accounts) accounts.set(a.id, a.email || a.name); for (const f of p.folders) folders.set(f.id, f); }
} catch (e) { console.error(`${name}: ${(e as Error).message}`); }
const byRemote = new Map([...folders.values()].map(f => [`${f.account_id} ${f.remote_id}`, f]));
function place(o: Origin): string[] {
  const names: string[] = []; let f = folders.get(o.folderId ?? -1) ?? byRemote.get(`${o.account} ${o.folder}`);
  for (let i = 0; f && i < 50; i++) { names.unshift(f.name); f = folders.get(f.parent_id ?? -1); }
  return [accounts.get(o.account) ?? 'Mail', ...o.gone ? ['No longer on the server'] : [], ...names.length ? names : o.path?.length ? o.path : [o.role ?? 'Other']].map(n => fileName(n, 60));
}

const work = mkdtempSync(path.join(to, 'working-')), had = new Set<string>(), taken = new Set<string>(); let saved = 0, damaged = 0;
process.on('exit', () => rmSync(work, { recursive: true, force: true, maxRetries: 10 }));
async function write(raw: Buffer, origin: Origin) {
  const { subject } = await summarize(raw).catch(() => ({ subject: '' })), when = new Date(origin.received || Date.now()), name = fileName(`${when.toLocaleDateString('sv')} ${subject || '(no subject)'}`);
  for (const o of [origin, ...origin.also ?? []]) {
    const at = path.join(to, ...place(o)); mkdirSync(at, { recursive: true });
    for (let i = 1; ; i++) { const out = path.join(at, `${name}${i > 1 ? ` (${i})` : ''}.eml`), called = out.toLowerCase(); if (taken.has(called)) continue; taken.add(called); writeFileSync(out, raw, { mode: 0o600 }); utimesSync(out, when, when); break; }
  }
}
for (const { file, n } of files) {
  // A copy is opened, so that nothing here can be the reason why something can't be read any more.
  const dir = mkdtempSync(path.join(work, 'file-')), copy = path.join(dir, `${String(n).padStart(4, '0')}.db`), lost = new Set<string>(); let got = 0, why = '';
  try {
    for (const part of ['', '-wal']) if (existsSync(file + part)) copyFileSync(file + part, copy + part); else if (key && existsSync(`${file}${part}.sealed`)) unsealFile(`${file}${part}.sealed`, copy + part, key);
    const store = new ContentStore(dir, path.join(dir, 'set-aside'), undefined, key);
    const save = async (hash: string, shard: number, origin: Origin) => { if (had.has(hash) || origin.kind === 'file') return; let raw: Buffer; try { raw = store.get({ hash, shard }); } catch { lost.add(hash); return; } await write(raw, origin); had.add(hash); lost.delete(hash); got++; };
    try {
      try { for await (const some of store.walk(n)) for (const { hash, origin } of some) await save(hash, n, origin); } catch (e) { why = (e as Error).message; }
      // Damaged. Then it is gone through once more, the way the app repairs a file.
      if (why || lost.size) for (const [hash, shard] of (await store.repair(n)).saved) { const origin = store.labelOf({ hash, shard }); if (origin) await save(hash, shard, origin); }
    } finally { store.close(); }
  } catch (e) { why = (e as Error).message; }
  rmSync(dir, { recursive: true, force: true, maxRetries: 10 }); saved += got; damaged += lost.size;
  console.log(`${path.relative(from, file)}: ${got.toLocaleString()} saved${lost.size ? `, ${lost.size.toLocaleString()} damaged` : ''}${why ? ` (${why})` : ''}`);
}
console.log(`${saved.toLocaleString()} ${saved === 1 ? 'message is' : 'messages are'} in ${to} now, and not encrypted there.${damaged ? ` ${damaged.toLocaleString()} could not be read.` : ''}`);
process.exitCode = saved || !files.length ? 0 : 1;
