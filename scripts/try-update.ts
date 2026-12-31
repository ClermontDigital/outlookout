// Proves on a real computer that one version of Outlookout replaces itself with the next: it builds two, installs the older one, and lets it find
// the newer one on a server in here. Those copies ask that server and believe its keys, which is fixed when they are built; everything else is as in
// what people get.
//   node scripts/try-update.ts [folder for everything it makes]    OUTLOOKOUT_TRY_ONLY=<part of a step's name> in front does only that one
// On a Mac it stays inside that folder and shows no window. On Windows it installs Outlookout for whoever runs it, so there it only runs on a build machine.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { LISTED } from '../src/main/update-install.ts';
import { Key } from '../src/engine/store/keys.ts';
import { Look } from '../test/support/mailbox.ts';
import { sigstore } from '../test/support/sigstore.ts';
// @ts-expect-error Plain JavaScript, because the job that makes a release runs it without installing anything.
import { list, offer } from './update-file.mjs';

const win = process.platform === 'win32', work = path.resolve(process.argv[2] ?? mkdtempSync(path.join(tmpdir(), 'outlookout-try-'))), arch = win ? 'x64' : process.arch;
if (win && !process.env.CI) throw new Error('This installs and removes Outlookout for real. On Windows it only runs on a build machine.');
const OLD = '0.9.1', NEW = '0.9.2', NAME = win ? `Outlookout-Windows-${arch}.exe` : `Outlookout-Mac-${arch}.dmg`;
const home = win ? path.join(process.env.LOCALAPPDATA!, 'Programs', 'Outlookout') : path.join(work, 'Applications'), app = win ? path.join(home, 'Outlookout.exe') : path.join(home, 'Outlookout.app');
/** The copy an installer starts again gets no arguments on Windows, so there the ordinary folder has to do. */
const data = win ? path.join(process.env.LOCALAPPDATA!, 'Outlookout') : path.join(work, 'Data');
const wait = (ms: number) => new Promise(r => setTimeout(r, ms)), say = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
const run = (program: string, args: string[], env: NodeJS.ProcessEnv = {}) => new Promise<string>((ok, no) => execFile(program, args, { env: { ...process.env, ...env }, maxBuffer: 1 << 26 }, (e, out, err) => e ? no(new Error(`${path.basename(program)} ${args.join(' ').slice(0, 200)}: ${err || out || e.message}`)) : ok(out)));
async function until<T>(what: string, look: () => T | Promise<T>, seconds = 120): Promise<NonNullable<T>> {
  for (const end = Date.now() + seconds * 1000; ;) { const v = await look(); if (v) return v; if (Date.now() > end) throw new Error(`Waited ${seconds} seconds for ${what}`); await wait(300); }
}
const equal = (a: unknown, b: unknown, what: string) => { if (a !== b) throw new Error(`${what}: ${JSON.stringify(a)}, and it should be ${JSON.stringify(b)}`); };

// ---- the server --------------------------------------------------------------------------------
const own = await sigstore(), given = { release: '', folder: '', cut: 0, asked: [] as string[] };
const server = createServer((q, a) => {
  given.asked.push(`${q.url} ${q.headers.range ?? ''} ${JSON.stringify(q.headers)}`);
  if (q.url === '/latest/download/Outlookout-Update.json') { a.end(given.release); return; }
  const file = path.join(given.folder, path.basename(q.url!)); if (!existsSync(file)) { a.writeHead(404).end(); return; }
  const all = readFileSync(file), from = Number(/^bytes=(\d+)-$/.exec(q.headers.range ?? '')?.[1] ?? 0);
  a.writeHead(from ? 206 : 200, { 'content-length': all.length - from, ...(from ? { 'content-range': `bytes ${from}-${all.length - 1}/${all.length}` } : {}) });
  if (given.cut) { a.write(all.subarray(from, from + given.cut), () => setTimeout(() => a.destroy(), 200)); given.cut = 0; } else a.end(all.subarray(from));
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
async function publish(folder: string, version = NEW) { const l = list(folder, version); given.folder = folder; given.release = offer(l, JSON.stringify(await own.vouch(l))); }

// ---- the two versions --------------------------------------------------------------------------
async function build() {
  const project = path.join(work, 'project'), trust = path.join(work, 'trust.json'), builder = path.resolve('node_modules/electron-builder/cli.js'), electron = JSON.parse(readFileSync('node_modules/electron/package.json', 'utf8')).version;
  mkdirSync(project, { recursive: true }); writeFileSync(trust, JSON.stringify({ base, keys: own.keys }));
  await run(process.execPath, ['scripts/build.mjs'], { OUTLOOKOUT_OUT: path.join(project, 'dist'), OUTLOOKOUT_UPDATE_TEST: trust });
  for (const f of ['electron-builder.yml', 'build', 'LICENSE']) cpSync(f, path.join(project, f), { recursive: true });
  writeFileSync(path.join(project, 'THIRD-PARTY-NOTICES.txt'), 'Only for a test.');
  const { devDependencies: _, scripts: _s, ...about } = JSON.parse(readFileSync('package.json', 'utf8'));
  for (const version of [OLD, NEW]) {
    writeFileSync(path.join(project, 'package.json'), JSON.stringify({ ...about, version }));
    await run(process.execPath, [builder, win ? '--win' : '--mac', win ? `nsis:${arch}` : `dmg:${arch}`, '--publish', 'never', '--projectDir', project, `-c.electronVersion=${electron}`, `-c.directories.output=${path.join(work, version)}`], { CSC_IDENTITY_AUTO_DISCOVERY: 'false' });
    say(`Built ${version}`);
  }
}

// ---- a computer --------------------------------------------------------------------------------
async function unpack(image: string, to: string) {
  const at = mkdtempSync(path.join(tmpdir(), 'outlookout-try-image-'));
  await run('hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', at, image]);
  try { await run('ditto', [path.join(at, 'Outlookout.app'), to]); } finally { await run('hdiutil', ['detach', at]); rmSync(at, { recursive: true, force: true }); }
}
async function install(version: string) {
  rmSync(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  if (win) { await run(path.join(work, version, NAME), ['/S', '/currentuser']); await until('the installer', () => existsSync(app)); }
  else { await run('/bin/chmod', ['-R', 'u+w', work]); rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }); await unpack(path.join(work, version, NAME), app); }
  equal(installed(), version, 'Installed');
}
function installed(): string {
  try { return win ? execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item '${app}').VersionInfo.ProductVersion`], { encoding: 'utf8' }).trim().split('.').slice(0, 3).join('.') : execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim(); } catch { return 'none'; }
}
/** The main programs that run from where it is installed. */
function running(): number[] {
  if (win) return execFileSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='Outlookout.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.ProcessId }`], { encoding: 'utf8' }).split(/\s+/).filter(Boolean).map(Number);
  return execFileSync('ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' }).split('\n').filter(l => l.trim().endsWith(`${app}/Contents/MacOS/Outlookout`)).map(l => parseInt(l, 10));
}
/** On Windows nobody may look at the program while the installer is at work: that alone would keep it from being replaced. */
const busy = () => win && execFileSync('tasklist', ['/FI', `IMAGENAME eq ${NAME}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }).includes('Outlookout-Windows'), replaced = async () => { await until('the new version', () => !busy() && installed() === NEW, 180); };
const kept = () => { try { return JSON.parse(readFileSync(path.join(data, 'Updates', 'state.json'), 'utf8')) as { ran: string; installing: unknown; ready: unknown; failed: { why: string; times: number } | null }; } catch { return null; } };
const left = () => win ? [] : readdirSync(home).filter(f => f !== 'Outlookout.app');
/** Something of a person's own, which has to be there afterwards too. */
const GROUP = { name: 'Crew', members: [{ name: 'Ana Example', address: 'ana@contoso.com' }] };
let recovery = '';
const groups = () => { const db = new Look(path.join(data, 'Mail', 'index.db'), Key.read(recovery)); try { return (db.prepare("SELECT COUNT(*) n FROM kv WHERE value LIKE '%ana@contoso.com%'").get() as { n: number }).n; } finally { db.close(); } };

interface Copy { pid: number; page: Page; call: <T = unknown>(method: string, ...args: unknown[]) => Promise<T>; close: () => Promise<void> }
async function start(env: NodeJS.ProcessEnv = {}): Promise<Copy> {
  const port = 20_000 + Math.floor(Math.random() * 20_000), args = [...(win ? [] : [`--data=${data}`]), '--hidden=1', `--remote-debugging-port=${port}`];
  // The way the system starts it, so that it stands on its own feet and has only its own permissions.
  if (win) spawn(app, args, { detached: true, stdio: 'ignore', env: { ...process.env, ...env } }).unref(); else await run('open', ['-n', '-gj', app, '--args', ...args]);
  const browser = await until('Outlookout to start', () => chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null), 90);
  const page = await until('its window', () => browser.contexts()[0]?.pages().find(p => p.url().includes('view=main')) ?? null, 60);
  await page.waitForFunction(() => 'outlookout' in window);
  const call = <T,>(method: string, ...a: unknown[]) => page.evaluate(([m, x]) => window.outlookout.call(m as string, x as unknown[]), [method, a] as const) as Promise<T>;
  recovery = await call<string>('key.show'); await until('it to have started', () => kept()?.ran, 60);
  return { pid: running()[0]!, page, call, close: () => browser.close().catch(() => {}) };
}
type Status = { state: string; version: string | null; message: string | null };
async function ready(c: Copy, state = 'ready') { await c.call('host.checkUpdate'); return until(`it to be ${state}`, async () => { const s = await c.call<Status>('host.update'); if (s.state === state) return s; if (!['checking', 'downloading', 'current'].includes(s.state)) throw new Error(`It is ${s.state}: ${s.message}`); return null; }); }
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
/** Quits it as a person does. The page has no way to, so on a Mac the system is asked, and on Windows its last window closes. */
async function quit(c: Copy) {
  if (win) void c.call('host.closeWindow').catch(() => {}); else await run('osascript', ['-l', 'JavaScript', '-e', `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${c.pid}).terminate`]);
  await until('it to close', () => gone(c.pid)); await c.close();
}
const kill = async () => { for (const pid of running()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone already */ } } await until('everything to end', () => !running().length); };

// ---- what has to work --------------------------------------------------------------------------
const steps: [string, () => Promise<void>][] = [
  ['closing Outlookout installs what is ready, and leaves it closed', async () => {
    await publish(path.join(work, NEW)); await install(OLD); given.cut = 30_000_000;
    const c = await start(); await c.call('groups.save', GROUP); equal((await ready(c)).version, NEW, 'On offer'); if (!given.asked.some(a => /bytes=/.test(a))) throw new Error('A download that was cut off should go on from there');
    if (given.asked.some(a => /Mac OS|Windows NT|Macintosh|Electron|cookie|sec-ch/i.test(a.replace(/^\S+/, '')))) throw new Error(`It says too much about the computer: ${given.asked.at(-1)}`);
    await quit(c); await replaced(); await wait(3000); equal(running().length, 0, 'Running'); equal(groups(), 1, 'Groups');
    const d = await start(); equal((await d.call<{ version: string }>('host.info')).version, NEW, 'It says it is'); equal(kept()!.ran, NEW, 'It ran as'); equal(kept()!.installing, null, 'Still to install'); equal((await ready(d, 'current')).state, 'current', 'After that it is');
    await until('it to clear up', () => !left().length && !readdirSync(path.join(data, 'Updates')).some(f => /\.(exe|dmg|part)$/.test(f)), 100); await quit(d);
  }],
  ['"Restart now" installs it and opens it again', async () => {
    await publish(path.join(work, NEW)); await install(OLD);
    const c = await start(); await c.call('groups.save', GROUP); await ready(c); void c.call('host.installUpdate').catch(() => {});
    await until('it to close', () => gone(c.pid)); await c.close(); await replaced(); await until('the new version to have started by itself', () => running().length && kept()?.ran === NEW); equal(installed(), NEW, 'Installed'); await kill(); equal(groups(), 1, 'Groups');
  }],
];
// ---- only on Windows ----
/** Whether Windows still has it in its list of apps, in the folder where it is. */
const listed = () => { try { execFileSync('reg', ['query', `HKCU\\${LISTED}`, '/f', home, '/d', '/e'], { stdio: 'ignore' }); execFileSync('reg', ['query', `HKCU\\${LISTED.replace('Software', 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall')}`, '/v', 'UninstallString'], { stdio: 'ignore' }); return true; } catch { return false; } };
const reg = (...what: string[]) => run('reg', what);
/** Where installers unpack, one folder each. One that is ended can't clear up after itself. */
const unpacking = () => readdirSync(tmpdir()).filter(f => /^ns.*\.tmp$/i.test(f)).map(f => path.join(tmpdir(), f, '7z-out')).filter(f => existsSync(f) && readdirSync(f).length);
/** The old version as it was: still there, still in the list, and with what is ready still ready. */
async function asBefore(failed: number | null) {
  equal(installed(), OLD, 'Installed'); equal(listed(), true, 'In the list of apps'); const c = await start(); await until('it to be ready still', async () => (await c.call<Status>('host.update')).state === 'ready', 30); equal(kept()!.failed?.times ?? null, failed, 'Counted as failed'); return c;
}
/** A disk of 300 MB: enough for the installer's packed files, and not for what comes out of them. */
async function smallDisk(use: (letter: string) => Promise<void>) {
  const file = path.join(work, 'small.vhdx'), script = path.join(work, 'diskpart.txt'), disk = (...lines: string[]) => { writeFileSync(script, lines.join('\r\n')); return run('diskpart', ['/s', script]); }; rmSync(file, { force: true });
  await disk(`create vdisk file="${file}" maximum=300 type=expandable`, 'attach vdisk', 'create partition primary', 'format fs=ntfs quick label=small', 'assign letter=Q');
  try { await until('the small disk', () => existsSync('Q:\\'), 30); await use('Q:\\'); } finally { await disk(`select vdisk file="${file}"`, 'detach vdisk'); }
}
if (win) steps.push(
  ['the installer replaces a program that is still running, and opens it again', async () => {
    await install(OLD); const c = await start(); await c.call('groups.save', GROUP); await c.close();
    await run(path.join(work, NEW, NAME), ['/S', '/currentuser', '--updated', '--force-run']); equal(installed(), NEW, 'Installed'); await replaced(); await until('the new version to have started by itself', () => running().length && kept()?.ran === NEW); await kill(); equal(groups(), 1, 'Groups');
  }],
  ['somebody who opens it while it is being replaced gets the new version a moment later', async () => {
    await publish(path.join(work, NEW)); await install(OLD); const c = await start(); await ready(c); await quit(c);
    spawn(app, [], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); await until('the new version to have started', () => !busy() && installed() === NEW && running().length && kept()?.ran === NEW, 180); await kill();
  }],
  ['an installer that is ended halfway leaves the old version as it was, and the next closing does it', async () => {
    await publish(path.join(work, NEW)); await install(OLD); const c = await start(); await c.call('groups.save', GROUP); await ready(c);
    // Looking starts while it closes: by the time that has been noticed, the installer can be done.
    const closed = quit(c); closed.catch(() => {}); const [half] = await until('it to unpack', () => { const u = unpacking(); return u.length ? u : null; }, 90); await run('taskkill', ['/F', '/T', '/IM', NAME]); await until('the installer to end', () => !busy()); await closed; rmSync(path.dirname(half!), { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    const d = await asBefore(1); await quit(d); await replaced(); equal(listed(), true, 'In the list of apps'); equal(groups(), 1, 'Groups'); equal(running().length, 0, 'Running');
  }],
  ['without room for all of it nothing is installed, and an installer that runs out of it stops before it replaces anything', async () => {
    await publish(path.join(work, NEW)); await install(OLD);
    await smallDisk(async letter => {
      const env = { TEMP: letter, TMP: letter }, said = await Promise.race([run(path.join(work, NEW, NAME), ['/S', '/currentuser', '--updated'], env).then(() => 'that it worked', () => 'no'), wait(180_000).then(() => 'nothing for three minutes')]); equal(said, 'no', 'The installer said'); equal(installed(), OLD, 'Installed'); equal(listed(), true, 'In the list of apps');
      const c = await start(env); await ready(c); await c.call('host.installUpdate'); const s = await c.call<Status>('host.update'); equal(s.state, 'failed', 'After that it is'); if (!/enough free space/.test(s.message ?? '')) throw new Error(`It says: ${s.message}`); equal(gone(c.pid), false, 'Closed for nothing');
      await quit(c); await wait(3000); equal(busy(), false, 'An installer at work');
    });
    equal(installed(), OLD, 'Installed'); const d = await start(); equal((await ready(d)).version, NEW, 'On offer again'); await quit(d); await replaced();
  }],
  ['when something holds on to the program, the installer gives up quietly, and the old version opens again', async () => {
    await publish(path.join(work, NEW)); await install(OLD); const c = await start(); await ready(c);
    const holder = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${app}', 'Open', 'Read', 'Read'); 'held'; Start-Sleep 600`], { stdio: ['ignore', 'pipe', 'inherit'] }); await new Promise<void>(r => holder.stdout.once('data', () => r()));
    try { void c.call('host.installUpdate').catch(() => {}); await until('it to close', () => gone(c.pid)); await c.close(); await until('the old version to open again', () => !busy() && running().length, 180); } finally { holder.kill(); }
    await wait(5000); await kill(); const d = await asBefore(null); await quit(d); await replaced();
  }],
  ['a copy that isn’t the one Windows knows about is left to the person', async () => {
    await publish(path.join(work, NEW)); await install(OLD); const own = `HKCU\\${LISTED}`, all = `HKLM\\${LISTED}`, c = await start(), says = async (what: RegExp) => { const s = await ready(c, 'manual'); if (!what.test(s.message ?? '')) throw new Error(`It says: ${s.message}`); };
    try { await reg('add', own, '/v', 'InstallLocation', '/d', 'C:\\Elsewhere', '/f'); await says(/list of apps/); await reg('add', all, '/v', 'InstallLocation', '/d', home, '/f'); await says(/installed for everyone/); }
    finally { await reg('delete', all, '/f').catch(() => {}); await reg('add', own, '/v', 'InstallLocation', '/d', home, '/f'); }
    await ready(c); await quit(c); await replaced();
  }],
);
else {
  /** A release with something wrong in it, made from the newer version. */
  const bad = async (name: string, version: string, spoil: (app: string) => Promise<unknown>) => {
    const folder = path.join(work, name), inside = path.join(folder, 'image'); rmSync(folder, { recursive: true, force: true }); mkdirSync(inside, { recursive: true }); await unpack(path.join(work, NEW, NAME), path.join(inside, 'Outlookout.app')); await spoil(path.join(inside, 'Outlookout.app'));
    // On the build machines this fails now and then because something is still looking at the files.
    const made = path.join(folder, NAME), image = () => run('hdiutil', ['create', '-ov', '-fs', 'APFS', '-volname', 'Outlookout', '-srcfolder', inside, made]); for (let n = 1; ; n++) { try { await image(); break; } catch (e) { if (n === 5) throw e; say(`Making the image again: ${(e as Error).message.split('\n').filter(Boolean).at(-1)}`); await wait(3000 * n); } }
    rmSync(inside, { recursive: true, force: true }); await publish(folder, version);
  };
  const named = (a: string, version: string) => run('plutil', ['-replace', 'CFBundleShortVersionString', '-string', version, path.join(a, 'Contents/Info.plist')]), sign = (a: string) => run('codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements,flags,identifier', a]);
  /** It says why, the old one is still there and works, and nothing is left lying about. */
  const stays = async (why: RegExp, restart: boolean) => {
    const c = await start(); await ready(c);
    if (restart) { await c.call('host.installUpdate'); const s = await c.call<Status>('host.update'); equal(s.state, 'manual', 'After that it is'); if (!why.test(s.message ?? '')) throw new Error(`It says: ${s.message}`); equal(gone(c.pid), false, 'Closed for nothing'); }
    await quit(c); await wait(2500); equal(installed(), OLD, 'Installed'); equal(left().join(), '', 'Left lying about'); equal(running().length, 0, 'Running');
    const d = await start(), s = kept()!.failed; if (!s || !why.test(s.why)) throw new Error(`Later it says: ${s?.why}`); await quit(d);
  };
  steps.push(
    ['a new version that doesn’t start on this computer never takes the place of one that does', async () => { await bad('dead', '0.9.3', async a => { await named(a, '0.9.3'); cpSync('/usr/bin/false', path.join(a, 'Contents/MacOS/Outlookout')); await sign(a); }); for (const restart of [true, false]) { await install(OLD); await stays(/doesn’t start on this Mac/, restart); } }],
    ['nor does one whose signature is broken', async () => { await bad('broken', '0.9.4', async a => { await named(a, '0.9.4'); }); await install(OLD); await stays(/couldn’t be installed/, true); }],
    ['nor one that is another version than it says', async () => { await bad('other', '0.9.5', async () => {}); await install(OLD); await stays(/something other than it should/, true); }],
    ['a folder that can’t be written to is noticed before anything is closed', async () => {
      await publish(path.join(work, NEW)); await install(OLD); const c = await start(); await ready(c); await run('/bin/chmod', ['555', home]);
      await c.call('host.installUpdate'); const s = await c.call<Status>('host.update'); equal(s.state, 'manual', 'After that it is'); if (!/aren’t allowed to change the folder/.test(s.message!)) throw new Error(`It says: ${s.message}`);
      await quit(c); await wait(2000); equal(installed(), OLD, 'Installed'); await run('/bin/chmod', ['755', home]);
    }],
    ['a second copy that is running from there is left alone, and it is done the next time', async () => {
      await publish(path.join(work, NEW)); await install(OLD); const c = await start(); await ready(c); const other = spawn(path.join(app, 'Contents/MacOS/Outlookout'), [`--data=${path.join(work, 'Other')}`, '--hidden=1'], { stdio: 'ignore' }); await wait(3000);
      await quit(c); await wait(14_000); equal(installed(), OLD, 'Installed'); equal(left().join(), '', 'Left lying about'); other.kill('SIGTERM'); await until('the other to end', () => other.exitCode !== null || other.signalCode !== null);
      const d = await start(); equal((await d.call<Status>('host.update')).state, 'ready', 'It is still'); await quit(d); await replaced(); await until('nothing more to do', () => !running().length);
    }],
    ['ended in the middle of it, the old one is there, works, and clears up', async () => {
      await publish(path.join(work, NEW)); await install(OLD); const c = await start(); await ready(c); void c.call('host.installUpdate').catch(() => {}); await until('the copy beside it', () => left().length); process.kill(c.pid, 'SIGKILL'); await c.close(); await wait(1500);
      equal(installed(), OLD, 'Installed'); const d = await start(); equal((await d.call<Status>('host.update')).state, 'ready', 'It is still'); await quit(d); await replaced(); await wait(1000); equal(left().filter(f => !f.endsWith('.app.old')).join(), '', 'Left lying about');
    }],
    ['while the computer shuts down nothing is touched', async () => {
      await publish(path.join(work, NEW)); await install(OLD); const c = await start(); await ready(c); process.kill(c.pid, 'SIGTERM'); await until('it to close', () => gone(c.pid)); await c.close(); await wait(3000); equal(installed(), OLD, 'Installed'); equal(left().join(), '', 'Left lying about');
      const d = await start(); await d.call('host.installUpdate').catch(() => {}); await until('the new version to have started by itself', () => installed() === NEW && running().length); await kill();
    }],
  );
}

let failed = 0;
try {
  await build();
  for (const [name, step] of steps) {
    if (process.env.OUTLOOKOUT_TRY_ONLY && !name.includes(process.env.OUTLOOKOUT_TRY_ONLY)) continue;
    given.asked.length = 0;
    try { const began = Date.now(); await step(); say(`✔ ${name} (${Math.round((Date.now() - began) / 1000)} s)`); }
    catch (e) { failed++; say(`✖ ${name}\n  ${(e as Error).stack}\n  ${JSON.stringify(kept())}\n  Installed: ${installed()}, running: ${running()}, beside it: ${left()}`); if (win) await run('taskkill', ['/F', '/T', '/IM', NAME]).catch(() => {}); await kill().catch(() => {}); }
  }
} finally { server.close(); server.closeAllConnections(); }
process.exit(failed ? 1 : 0);
