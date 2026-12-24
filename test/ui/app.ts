import { _electron, type ElectronApplication, type Page } from 'playwright-core';
import electron from 'electron';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

const out = path.resolve(process.env.OUTLOOKOUT_OUT ?? 'dist');
/** Run every test with a slow engine, to find what only goes right when it is quick: OUTLOOKOUT_SLOW=40 npm run test:ui */
const SLOW = Number(process.env.OUTLOOKOUT_SLOW ?? 0);
/** From now on the mail engine takes this many milliseconds for each answer, one after the other, as on a busy or old computer. Without a number it is as usual again. */
export const slowly = (app: ElectronApplication, ms = SLOW) => app.evaluate(async ({ ipcMain }, ms) => {
  type Handler = (e: unknown, method: string, args: unknown[]) => unknown;
  const g = globalThis as { slow?: number };
  if (g.slow === undefined) {
    // On a busy computer this can be here before the app has got round to it, which then couldn't start any more.
    const all = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
    while (!all.has('call')) await new Promise(r => setTimeout(r, 10));
    if (g.slow !== undefined) { g.slow = ms; return; }
    const real = all.get('call')!;
    let turn = Promise.resolve();
    ipcMain.removeHandler('call');
    ipcMain.handle('call', async (e, method: string, args: unknown[]) => { if (g.slow && !method.startsWith('host.')) await (turn = turn.then(() => new Promise(r => setTimeout(r, g.slow)))); return real(e, method, args); });
  }
  g.slow = ms;
}, ms);

/** Run tests with other settings than the usual ones, such as OUTLOOKOUT_SETTINGS='{"conversations":true}'. */
const SETTINGS = process.env.OUTLOOKOUT_SETTINGS;

const running = new Set<ElectronApplication>(), folders = new Set<string>();
// Also after a failed test: an app left open would keep the test run alive for ever. Windows refuses to remove a folder
// that is in use, so the apps go first, and their last processes get a moment to let go.
after(async () => {
  for (const app of running) await app.close().catch(() => {});
  for (const dir of folders) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

/** Start the built app on a throwaway profile, which is cleaned up at the end of the test file. Windows stay hidden so tests don't take over the screen. */
export async function launch(opts: { demo?: boolean; data?: string; args?: string[]; env?: Record<string, string> } = {}): Promise<{ app: ElectronApplication; page: Page; data: string }> {
  const data = opts.data ?? mkdtempSync(path.join(tmpdir(), 'outlookout-ui-'));
  const app = await _electron.launch({
    executablePath: electron as unknown as string,
    args: [path.join(out, 'main/main.cjs'), `--data=${data}`, '--hidden=1', '--use-mock-keychain', ...(opts.demo === false ? [] : ['--demo']), ...(opts.args ?? [])],
    env: { ...process.env, ...opts.env } as Record<string, string>,
  });
  if (!opts.data) folders.add(data);
  // What the app says about its engine is worth knowing when a test fails somewhere this can't be looked at.
  app.process().stderr?.on('data', d => { for (const l of String(d).split('\n')) if (/engine|repair|mail store/.test(l)) console.error(`[app] ${l.slice(0, 300)}`); });
  running.add(app); app.on('close', () => running.delete(app));
  // As when the computer shuts down, so mail a test left in the Outbox doesn't bring up the question about it. Quit from within the app to see that.
  const close = app.close.bind(app);
  app.close = async () => { if (running.has(app)) await app.evaluate(({ powerMonitor }) => { powerMonitor.emit('shutdown'); }).catch(() => {}); await close(); };
  // Windows redraws a window that was never shown only once a second. So there they are shown, but see-through and out of the mouse's way.
  if (process.platform === 'win32') await app.evaluate(({ app, BrowserWindow }) => {
    const show = (w: Electron.BrowserWindow) => { if (w.isDestroyed()) return; w.setOpacity(0); w.setIgnoreMouseEvents(true); w.showInactive(); };
    BrowserWindow.getAllWindows().forEach(show); app.on('browser-window-created', (_e, w) => setImmediate(show, w));
  });
  if (SLOW) await slowly(app, SLOW);
  // A computer that is shared with others can stand still for half a minute.
  const page = await app.firstWindow({ timeout: 60_000 }); page.setDefaultTimeout(60_000);
  await page.waitForLoadState('domcontentloaded');
  if (SETTINGS) await page.evaluate(s => window.outlookout.call('settings.set' as never, [s] as never), JSON.parse(SETTINGS));
  return { app, page, data };
}
