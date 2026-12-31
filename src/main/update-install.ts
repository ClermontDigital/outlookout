import { execFile, spawn } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, rm, rmdir, statfs, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { APP_ID, APP_NAME } from '../shared/brand.ts';
import { compare, ROOM, UpdateError, type Installer } from './update.ts';

// Putting a new version in the place of this one. A running program can't be replaced safely, so the last step is left to something that
// waits until it has ended: on Windows the ordinary installer, on a Mac a few lines of shell. Until then nothing of the present version is touched.

const run = (program: string, args: string[], signal?: AbortSignal, ms = 5 * 60_000) => new Promise<string>((ok, no) => execFile(program, args, { signal, timeout: ms, maxBuffer: 1 << 22 }, (e, out, said) => {
  if (!e) ok(out); else no(/no space left/i.test(said) ? Object.assign(e, { code: 'ENOSPC' }) : Object.assign(e, { message: `${path.basename(program)}: ${said.trim().slice(-300) || e.message}` }));
}));
const may = (file: string) => access(file, constants.W_OK).then(() => true, () => false);
/** Starts something that outlives this process. Resolves once it is really running. */
const leave = (program: string, args: string[], cwd: string) => new Promise<number>((ok, no) => {
  const p = spawn(program, args, { cwd, detached: true, stdio: 'ignore' }); // never from inside our own folder: that would hold on to it
  p.once('error', no); p.once('spawn', () => { p.unref(); ok(p.pid!); });
});

/** The temporary folder and the one with programs can be on different disks. */
const room = async (...dirs: string[]) => { for (const d of dirs) { const s = await statfs(d); if (s.bavail * s.bsize < ROOM) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } };
/** How the last step went, as far as whatever did it could say. */
const OUTCOME = 'outcome', said = async (dir: string) => ((await readFile(path.join(dir, OUTCOME), 'utf8').catch(() => '')).trim() || null) as Awaited<ReturnType<Installer['outcome']>>;

/** exe: the running program. dir: where updates are kept. */
export function installerFor(platform: string, exe: string, dir: string, system: string): Installer { return platform === 'win32' ? windows(exe, dir) : mac(exe, dir, system); }

// ---- Windows -----------------------------------------------------------------------------------
const uninstaller = (exe: string) => path.join(path.dirname(exe), `Uninstall ${APP_NAME}.exe`);
/** Only what the installer put there can be replaced by it. */
export const installedOnWindows = (exe: string) => existsSync(uninstaller(exe));
const RUNNING = 'installer.pid', OPEN = 'open';
/** Where the installer writes down what it put where. electron-builder makes this number out of APP_ID. */
export const LISTED = 'Software\\76ef0737-bf5e-53ab-b706-da9431464b17';
/** Only whether it's there: what it says isn't in letters that can be read here, if there's an é in it. */
/** Windows' own tools by their full path. A bare name would also be looked for in the folder Outlookout was started from. */
// Windows' own, by their full path: never a program of the same name that happens to be found first. (Anywhere else only the tests come here.)
const own = (tool: string) => process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', tool) : path.basename(tool, '.exe');
const listed = (...what: string[]) => run(own('reg.exe'), ['query', ...what], undefined, 10_000).then(() => true, () => false);

function windows(exe: string, dir: string): Installer {
  const everyone = `${APP_NAME} was installed for everyone who uses this computer, so an administrator has to install new versions.`;
  return {
    byHand: async () => {
      // The installer goes to the folder Windows has for this person's copy. If that isn't this one, there would be two of them afterwards.
      if (!await listed(`HKCU\\${LISTED}`, '/f', path.dirname(exe), '/d', '/e')) return await listed(`HKLM\\${LISTED}`, '/v', 'InstallLocation') ? everyone : `Windows doesn’t have this copy of ${APP_NAME} in its list of apps, so new versions have to be installed by hand.`;
      // Asking for it is the only way to know: what Windows says about a folder's permissions isn't what happens.
      const probe = path.join(path.dirname(exe), `.${process.pid}.tmp`), ok = await writeFile(probe, '').then(() => true, () => false); await rm(probe, { force: true }).catch(() => {});
      return ok ? null : everyone;
    },
    note: async () => null,
    prepare: () => room(os.tmpdir(), path.dirname(exe)),
    // What electron-builder's own updater passes on. /S: no questions. --updated: keep shortcuts and settings, and wait for the program to end. --force-run: start it afterwards.
    finish: async (file, again) => { for (const f of [OPEN, OUTCOME]) await rm(path.join(dir, f), { force: true }); await writeFile(path.join(dir, RUNNING), String(await leave(file, ['/S', '/currentuser', '--updated', ...(again ? ['--force-run'] : [])], dir))); },
    undo: async () => {},
    outcome: () => said(dir),
    tidy: async () => { for (const f of [RUNNING, OPEN, OUTCOME]) await rm(path.join(dir, f), { force: true }); },
  };
}
/**
 * Somebody opens Outlookout while it is being replaced. The installer would end it a moment later, without a word. So it leaves a note
 * and makes way, and the installer opens the new version when it is done (build/installer.nsh). That takes the number away before it looks
 * for a note: if the number is gone by now, the note may have come too late, and there is nothing to make way for any more.
 */
export async function makingWay(dir: string): Promise<boolean> {
  const at = path.join(dir, RUNNING), pid = Number(await readFile(at, 'utf8').catch(() => '')); if (!pid) return false;
  try { process.kill(pid, 0); } catch { await rm(at, { force: true }).catch(() => {}); return false; }
  // A number like that may belong to something else by now.
  if (!(await run(own('tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], undefined, 10_000).catch(() => '')).includes(`${APP_NAME}-Windows`)) return false;
  await writeFile(path.join(dir, OPEN), ''); return existsSync(at);
}

// ---- Mac ---------------------------------------------------------------------------------------
const PREFIX = `.${APP_NAME}-`;
/** Exchanges two folders in one step, so there is no moment without a working program. Only the system's own call can, and this is a way to it. */
export const SWAP = "function run(a) { ObjC.bindFunction('renamex_np', ['int', ['char *', 'char *', 'unsigned int']]); return $.renamex_np(a[0], a[1], 2); }";
/**
 * $1 the process to wait for, $2 the program, $3 its replacement, $4 where to say how it went, $5 the exchange, $6 whether to open it again, and the rest is how.
 * Afterwards the old version is beside the new one until that has worked for a while. Its name no longer ends in .app, or the system might open it for a link.
 */
export const LAST_STEP = `
trap '' HUP INT TERM
p=$1 app=$2 new=$3 say=$4 swap=$5 again=$6; shift 6
used() { /bin/ps -axo comm= | /usr/bin/grep -qF "$app/Contents/"; }
start() { [ "$again" = 1 ] || return 0; /usr/bin/open -n "$@"; }
exchange() {
  [ "$(/usr/bin/osascript -l JavaScript -e "$swap" "$app" "$new" 2>/dev/null)" = 0 ] && return 0
  /bin/mv "$app" "$new.old" || return 1
  if /bin/mv "$new" "$app"; then /bin/mv "$new.old" "$new"; return 0; fi
  /bin/mv "$new.old" "$app"; return 1
}
n=0; while kill -0 "$p" 2>/dev/null && [ $n -lt 600 ]; do sleep 0.1; n=$((n+1)); done
n=0; while used && [ $n -lt 50 ]; do sleep 0.2; n=$((n+1)); done
if used; then echo busy > "$say"; /bin/rm -rf "$new"; start "$@"; exit; fi
if ! exchange; then echo refused > "$say"; /bin/rm -rf "$new"; start "$@"; exit; fi
echo done > "$say"
if start "$@"; then /bin/mv "$new" "$new.old"; exit; fi
exchange && { echo failed > "$say"; /bin/rm -rf "$new"; start "$@"; }
`;

/** Not with Node's own rm: in Electron that takes the app.asar in a program for a folder, and stops there. */
const scrap = (what: string) => run('/bin/rm', ['-rf', what]).then(() => {}, e => console.error('updates: left behind', (e as Error).message));

/** hdiutil is on its way out, and what replaces it isn't on every Mac yet. */
const either = (a: [string, string[]], b: [string, string[]]) => run(...a).catch(() => run(...b));

function mac(exe: string, dir: string, system: string): Installer {
  const app = path.resolve(exe, '../../..'), home = path.dirname(app), image = path.join(dir, 'image'); let fresh: string | null = null, trial: string | null = null;
  const close = async () => { if (existsSync(image)) { await either(['/usr/sbin/diskutil', ['eject', image]], ['/usr/bin/hdiutil', ['detach', '-force', image]]).catch(() => {}); await rmdir(image).catch(() => {}); } };
  /** What earlier updates left, or one that was ended halfway. Somebody else's can't be removed, and may be in use at this moment. */
  const sweep = async () => { await close(); for (const f of await readdir(dir).catch(() => [])) if (f.startsWith('trial-')) await scrap(path.join(dir, f)); for (const f of await readdir(home).catch(() => [])) if (f.startsWith(PREFIX) && /\.app(\.old)?$/.test(f) && path.join(home, f) !== fresh) await scrap(path.join(home, f)); };
  const undo = async () => { const was = [fresh, trial]; fresh = trial = null; for (const d of was) if (d) await scrap(d); };
  return {
    byHand: async () => {
      const move = `Drag ${APP_NAME} to your Applications folder and open it from there. After that it keeps itself up to date.`;
      if (app.includes('/AppTranslocation/')) return move; // opened where it was downloaded: the system runs it from a hidden copy
      if (!await may(home)) return app.startsWith('/Volumes/') ? move : `You aren’t allowed to change the folder ${APP_NAME} is in. Whoever looks after this Mac can install the new version.`;
      return await may(app) ? null : `Somebody else who uses this Mac installed ${APP_NAME}, so they have to install the new version.`;
    },
    // Without a certificate every version is a program of its own to the keychain, and this one's sign-ins belong to this one.
    note: async () => /=> .*\bcdhash\b/.test(await run('/usr/bin/codesign', ['-d', '-r-', app])) ? 'Afterwards your Mac may ask for the password you unlock it with. Choose Always Allow.' : null,
    prepare: async (file, version, signal) => {
      await sweep(); await room(home); const unfit = (why: string, cause?: unknown) => new UpdateError('unfit', why, cause), next = path.join(home, `${PREFIX}${version}-${process.pid}.app`);
      try {
        await mkdir(image); await either(['/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-noverify', '-mountpoint', image, file]], ['/usr/sbin/diskutil', ['image', 'attach', '--readOnly', '--nobrowse', '--mountPoint', image, file]]);
        signal.throwIfAborted();
        fresh = next; await run('/usr/bin/ditto', [path.join(image, `${APP_NAME}.app`), next], signal);
      } finally { await close(); }
      const says = async (key: string) => (await run('/usr/bin/plutil', ['-extract', key, 'raw', path.join(next, 'Contents/Info.plist')], signal)).trim();
      if (await says('CFBundleIdentifier') !== APP_ID || await says('CFBundleShortVersionString') !== version) throw unfit('The download holds something other than it should, so it wasn’t installed.');
      const least = await says('LSMinimumSystemVersion').catch(() => '0'); if (compare(`${least}.0.0`, `${system}.0.0`) > 0) throw unfit(`Version ${version} needs macOS ${least} or later, and this Mac has ${system}.`);
      await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', next], signal).catch(e => { signal.throwIfAborted(); throw unfit(`Version ${version} couldn’t be installed, so you still have the one you had.`, e); });
      // Whether it starts on this computer is better known before the old one goes. It gets an empty folder of its own, and nobody sees it.
      trial = await mkdtemp(path.join(dir, 'trial-'));
      await run(path.join(next, 'Contents/MacOS', APP_NAME), ['--trial', '--demo', '--hidden=1', `--data=${trial}`], signal, 2 * 60_000).catch(e => { signal.throwIfAborted(); throw unfit(`Version ${version} doesn’t start on this Mac, so you keep the one you have.`, e); });
      await scrap(trial); trial = null;
      await run('/bin/sync', [], signal); // all of it on the disk before anything depends on it
    },
    finish: async (_file, again) => {
      await rm(path.join(dir, OUTCOME), { force: true });
      const hidden = again?.some(a => a.startsWith('--hidden'));
      await leave('/bin/sh', ['-c', LAST_STEP, 'sh', String(process.pid), app, fresh!, path.join(dir, OUTCOME), SWAP, again ? '1' : '0', ...(hidden ? ['-gj'] : []), app, '--args', ...(again ?? [])], os.tmpdir());
    },
    undo,
    outcome: () => said(dir),
    tidy: async () => { await sweep(); await rm(path.join(dir, OUTCOME), { force: true }); },
  };
}
