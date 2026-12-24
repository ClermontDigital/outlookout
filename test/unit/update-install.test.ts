import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, promises, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { APP_ID } from '../../src/shared/brand.ts';
import { installerFor, LAST_STEP, LISTED, makingWay, SWAP } from '../../src/main/update-install.ts';

const mac = { skip: process.platform !== 'darwin' && 'only on a Mac' };
const folder = (t: TestContext, at = tmpdir()) => { const d = mkdtempSync(path.join(at, 'outlookout-last-')); t.after(() => { writable(d); rmSync(d, { recursive: true, force: true }); }); return d; };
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

/** Programs of Windows, played by a line of shell each. */
function windows(t: TestContext, programs: Record<string, string>) {
  const dir = folder(t), bin = path.join(dir, 'bin'), home = path.join(dir, 'home'), was = process.env.PATH; mkdirSync(bin); mkdirSync(home); for (const [name, line] of Object.entries(programs)) writeFileSync(path.join(bin, name), `#!/bin/sh\n${line}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${was}`; t.after(() => { process.env.PATH = was; }); return { dir, home, exe: path.join(home, 'Outlookout.exe'), installer: installerFor('win32', path.join(home, 'Outlookout.exe'), dir, '') };
}
const notWindows = { skip: process.platform === 'win32' && 'the real ones are there' };
test('Outlookout makes way only for as long as the installer looks for a note', notWindows, async t => {
  const pid = (dir: string) => path.join(dir, 'installer.pid'), busy = windows(t, { tasklist: `echo '"Outlookout-Windows-x64.exe","${process.pid}"'` }); writeFileSync(pid(busy.dir), String(process.pid));
  assert.equal(await makingWay(busy.dir), true); assert.ok(existsSync(path.join(busy.dir, 'open')));
  const done = windows(t, { tasklist: `rm "$(dirname "$0")/../installer.pid"; echo '"Outlookout-Windows-x64.exe","${process.pid}"'` }); writeFileSync(pid(done.dir), String(process.pid)); assert.equal(await makingWay(done.dir), false, 'it finished in between');
});
test('on Windows only the copy that Windows has in its list replaces itself', notWindows, async t => {
  // Its own answer: 0 if it's there, 1 if not.
  const reg = (own: string, all: boolean) => ({ reg: `[ "$2" = 'HKCU\\${LISTED}' ] && [ "$3" = /f ] && [ "$4" = "${own.replace('HOME', '$(cd "$(dirname "$0")/../home" && pwd)')}" ] && exit 0; [ "$2" = 'HKLM\\${LISTED}' ] && exit ${all ? 0 : 1}; exit 1` });
  const why = (own: string, all: boolean) => windows(t, reg(own, all)).installer.byHand();
  assert.equal(await why('HOME', false), null); assert.equal(await why('HOME', true), null, 'a copy for everyone somewhere else doesn’t matter to this one');
  assert.match((await why('', true))!, /installed for everyone/); assert.match((await why('C:\\elsewhere', false))!, /list of apps/); assert.match((await why('', false))!, /list of apps/);
  const x = windows(t, reg('HOME', false)); chmodSync(x.home, 0o555); assert.match((await x.installer.byHand())!, /installed for everyone/);
  const { UUID } = createRequire(import.meta.url)('builder-util-runtime') as { UUID: { v5: (name: string, space: Buffer) => string; parse: (s: string) => Buffer } };
  assert.equal(LISTED, `Software\\${UUID.v5(APP_ID, UUID.parse('50e065bc-3134-11e6-9bab-38c9862bdaf3'))}`, 'as electron-builder makes it');
});
/** Every disk has this much free, by its folder. */
function disks(t: TestContext, gigabytes: (dir: string) => number) { const real = promises.statfs; promises.statfs = (async (d: string) => ({ bavail: gigabytes(d) * 2 ** 20, bsize: 1024 })) as unknown as typeof real; syncBuiltinESMExports(); t.after(() => { promises.statfs = real; syncBuiltinESMExports(); }); }
test('nothing is installed on Windows without room for all of it, where it is unpacked and where it goes', async t => {
  const dir = folder(t), exe = path.join(dir, 'home', 'Outlookout.exe'), asked: string[] = []; let little = ''; mkdirSync(path.dirname(exe)); disks(t, d => { asked.push(d); return d === little ? 1.4 : 1.6; });
  const prepare = () => installerFor('win32', exe, dir, '').prepare('', '0.2.1', new AbortController().signal); await prepare(); assert.deepEqual(asked, [tmpdir(), path.dirname(exe)]);
  for (little of [tmpdir(), path.dirname(exe)]) await assert.rejects(prepare(), { code: 'ENOSPC' });
});
test('what the installer says about it is read once, and counts for nothing when it was cut short', async t => {
  const dir = folder(t), i = installerFor('win32', path.join(dir, 'home', 'Outlookout.exe'), dir, ''); assert.equal(await i.outcome(), null); for (const f of ['outcome', 'open', 'installer.pid']) writeFileSync(path.join(dir, f), 'busy'); assert.equal(await i.outcome(), 'busy'); await i.tidy(); assert.deepEqual(readdirSync(dir), []);
});

test('a copy that can’t be replaced says why', mac, async t => {
  const dir = folder(t), home = path.join(dir, 'home'), exe = path.join(home, 'Outlookout.app/Contents/MacOS/Outlookout'), why = (e: string) => installerFor('darwin', e, dir, '26.0').byHand(); mkdirSync(path.dirname(exe), { recursive: true });
  assert.equal(await why(exe), null);
  assert.match((await why('/private/var/folders/x/T/AppTranslocation/1-2/d/Outlookout.app/Contents/MacOS/Outlookout'))!, /^Drag Outlookout to your Applications folder/);
  chmodSync(home, 0o555); assert.match((await why(exe))!, home.startsWith('/Volumes/') ? /^Drag/ : /aren’t allowed to change the folder/); chmodSync(home, 0o755); // on another disk it is most likely the image it came in
  chmodSync(path.join(home, 'Outlookout.app'), 0o555); assert.match((await why(exe))!, /Somebody else who uses this Mac/); chmodSync(path.join(home, 'Outlookout.app'), 0o755);
});
/** A new version for the last checks on a Mac, in an image: the least that is a program, with a file of machine code beside app.asar, as a database of its own would be. */
function image(t: TestContext, spoil = (_native: string) => {}) {
  // The system's own temporary folder, because an image can't be opened inside a disk that is one itself.
  const dir = folder(t, execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim()), home = path.join(dir, 'home'), exe = path.join(home, 'Outlookout.app/Contents/MacOS/Outlookout'), file = path.join(dir, 'new.dmg'), inside = path.join(dir, 'inside'), app = path.join(inside, 'Outlookout.app'), native = path.join(app, 'Contents/Resources/app.asar.unpacked/node_modules/sqlite/sqlite.node'), sign = (what: string) => execFileSync('codesign', ['--force', '--sign', '-', what], { stdio: 'ignore' });
  for (const f of [exe, native, path.join(app, 'Contents/MacOS/Outlookout')]) mkdirSync(path.dirname(f), { recursive: true }); disks(t, () => 2);
  writeFileSync(path.join(app, 'Contents/MacOS/Outlookout'), '#!/bin/sh\nexec "$(dirname "$0")/../Resources/app.asar.unpacked/node_modules/sqlite/sqlite.node"\n', { mode: 0o755 }); writeFileSync(path.join(app, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${Object.entries({ CFBundleIdentifier: APP_ID, CFBundleShortVersionString: '0.2.1', CFBundleExecutable: 'Outlookout', LSMinimumSystemVersion: '15.2' }).map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join('')}</dict></plist>`);
  execFileSync('clang', ['-x', 'c', '-o', native, '-'], { input: 'int main(void) { return 0; }' }); sign(native); sign(app); spoil(native);
  // On the build machines this fails now and then because something is still looking at the files.
  for (let n = 1; ; n++) try { execFileSync('hdiutil', ['create', '-quiet', '-ov', '-fs', 'HFS+', '-srcfolder', inside, file]); break; } catch (e) { if (n === 5) throw e; execFileSync('sleep', ['2']); }
  return { home, on: (system: string) => { const i = installerFor('darwin', exe, dir, system); return i.prepare(file, '0.2.1', new AbortController().signal).finally(() => i.undo()); } };
}
test('a version that needs a newer macOS than this Mac has isn’t put in place', mac, async t => {
  const { home, on } = image(t); await assert.rejects(on('15.1.9'), /Version 0\.2\.1 needs macOS 15\.2 or later, and this Mac has 15\.1\.9/); await on('15.2'); await on('26.0'); assert.deepEqual(readdirSync(home), ['Outlookout.app']);
});
test('what a version has beside app.asar is checked like the rest of it', mac, async t => {
  const { home, on } = image(t, native => writeFileSync(native, 'x', { flag: 'a' })); await assert.rejects(on('26.0'), /couldn’t be installed/); assert.deepEqual(readdirSync(home), ['Outlookout.app']);
});
