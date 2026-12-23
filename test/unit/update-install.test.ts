import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { installerFor, LAST_STEP, makingWay, SWAP } from '../../src/main/update-install.ts';

const mac = { skip: process.platform !== 'darwin' && 'only on a Mac' };
const folder = (t: TestContext) => { const d = mkdtempSync(path.join(tmpdir(), 'outlookout-last-')); t.after(() => { writable(d); rmSync(d, { recursive: true, force: true }); }); return d; };
const writable = (d: string) => { for (const f of [d, path.join(d, 'home')]) if (existsSync(f)) chmodSync(f, 0o755); };

/** The last step of an update on a Mac, with two folders for the programs, and with something for `open` that writes down what it was asked. */
async function last(t: TestContext, o: { again?: string[]; swap?: string; open?: string; before?: (home: string) => void } = {}) {
  const dir = folder(t), home = path.join(dir, 'home'), app = path.join(home, 'Outlookout.app'), next = path.join(home, '.Outlookout-0.2.1-1.app'), opened = path.join(dir, 'opened'), open = path.join(dir, 'open'), said = path.join(dir, 'outcome');
  for (const [at, what] of [[app, 'old'], [next, 'new']] as const) { mkdirSync(path.join(at, 'Contents'), { recursive: true }); writeFileSync(path.join(at, 'Contents', 'is'), what); }
  writeFileSync(open, `#!/bin/sh\necho "$(cat '${app}/Contents/is') $*" >> '${opened}'\n${o.open ?? ''}\n`, { mode: 0o755 }); o.before?.(home);
  // It waits for a process: one that ends a moment later, as Outlookout does.
  const closing = spawn('/bin/sleep', ['0.5']), code = await new Promise<number | null>(r => spawn('/bin/sh', ['-c', LAST_STEP.replaceAll('/usr/bin/open', open), 'sh', String(closing.pid), app, next, said, o.swap ?? SWAP, o.again ? '1' : '0', app, '--args', ...(o.again ?? [])], { stdio: 'inherit' }).on('exit', r));
  assert.ok(closing.exitCode !== null, 'not before the old one has ended');
  const read = (f: string) => existsSync(f) ? readFileSync(f, 'utf8').trim() : null;
  return { code, app: read(path.join(app, 'Contents', 'is')), beside: read(path.join(`${next}.old`, 'Contents', 'is')), others: readdirSync(home).length, said: read(said), opened: read(opened)?.split('\n').map(l => l.replace(app, 'APP')) ?? [] };
}

test('the last step puts the new version in place, and opens it only when asked', mac, async t => {
  assert.deepEqual(await last(t), { code: 0, app: 'new', beside: 'old', others: 2, said: 'done', opened: [] });
  assert.deepEqual(await last(t, { again: ['--hidden=1', 'mailto:ana@example.com?subject=It’s "here"'] }), { code: 0, app: 'new', beside: 'old', others: 2, said: 'done', opened: ['new -n APP --args --hidden=1 mailto:ana@example.com?subject=It’s "here"'] });
});
test('a disk that can’t exchange two folders in one step gets it in two', mac, async t => {
  const r = await last(t, { swap: 'function run() { return -1; }' }); assert.deepEqual([r.app, r.beside, r.others, r.said], ['new', 'old', 2, 'done']);
});
test('when the system doesn’t allow it, the old version stays and opens again', mac, async t => {
  const r = await last(t, { again: [], before: home => chmodSync(home, 0o555) }); assert.deepEqual([r.app, r.said, r.opened], ['old', 'refused', ['old -n APP --args']]);
});
test('when the new version won’t open, the old one comes back', mac, async t => {
  const r = await last(t, { again: [], open: 'grep -q new "$(dirname "$0")/home/Outlookout.app/Contents/is" && exit 1; exit 0' });
  assert.deepEqual([r.app, r.beside, r.others, r.said, r.opened], ['old', null, 1, 'failed', ['new -n APP --args', 'old -n APP --args']]);
});

test('Outlookout makes way for an installer that is at work, and only then', async t => {
  const dir = folder(t); assert.equal(await makingWay(dir), false, 'nothing going on');
  writeFileSync(path.join(dir, 'installer.pid'), '999999999'); assert.equal(await makingWay(dir), false); assert.equal(existsSync(path.join(dir, 'installer.pid')), false, 'one that has ended is forgotten');
  writeFileSync(path.join(dir, 'installer.pid'), String(process.pid)); assert.equal(await makingWay(dir), false, 'a number that belongs to something else by now'); assert.equal(existsSync(path.join(dir, 'open')), false);
});

test('a copy that can’t be replaced says why', mac, async t => {
  const dir = folder(t), home = path.join(dir, 'home'), exe = path.join(home, 'Outlookout.app/Contents/MacOS/Outlookout'), why = (e: string) => installerFor('darwin', e, dir, '26.0').byHand(); mkdirSync(path.dirname(exe), { recursive: true });
  assert.equal(await why(exe), null);
  assert.match((await why('/private/var/folders/x/T/AppTranslocation/1-2/d/Outlookout.app/Contents/MacOS/Outlookout'))!, /^Drag Outlookout to your Applications folder/);
  chmodSync(home, 0o555); assert.match((await why(exe))!, home.startsWith('/Volumes/') ? /^Drag/ : /aren’t allowed to change the folder/); chmodSync(home, 0o755); // on another disk it is most likely the image it came in
  chmodSync(path.join(home, 'Outlookout.app'), 0o555); assert.match((await why(exe))!, /Somebody else who uses this Mac/); chmodSync(path.join(home, 'Outlookout.app'), 0o755);
});
