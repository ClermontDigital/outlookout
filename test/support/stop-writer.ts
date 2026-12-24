// Encrypts a mailbox, and is gone just before the given change to its files: no cleaning up, as in a power cut. node:fs is changed before the app's code asks for it.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const [dir, key, stop] = process.argv.slice(2) as [string, string, string]; let n = 0;
const step = () => { if (++n === Number(stop)) process.kill(process.pid, 'SIGKILL'); };
for (const name of ['renameSync', 'rmSync', 'fsyncSync', 'copyFileSync'] as const) { const was = fs[name] as (...a: unknown[]) => unknown; (fs as unknown as Record<string, unknown>)[name] = (...a: unknown[]) => { if (name !== 'rmSync' || fs.existsSync(String(a[0]))) step(); return was(...a); }; }
syncBuiltinESMExports();
const { MailStore } = await import('../../src/engine/store/mailstore.ts'), { Key } = await import('../../src/engine/store/keys.ts'), { Db } = await import('../../src/engine/store/db.ts');
const s = new MailStore(dir, { key: Key.read(key) });
for (const f of s.content.exposed()) await s.content.seal(f, async () => { step(); return true; });
await s.backup(async (f, lock) => { const d = new Db(f, { shared: true, lock }); try { return d.check('full'); } finally { d.close(); } });
s.close(); console.log('finished');
