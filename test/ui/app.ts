import { _electron, type ElectronApplication, type Page } from 'playwright-core';
import electron from 'electron';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

const out = path.resolve(process.env.OUTLOOKOUT_OUT ?? 'dist');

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
    args: [path.join(out, 'main/main.cjs'), `--data=${data}`, '--hidden=1', ...(opts.demo === false ? [] : ['--demo']), ...(opts.args ?? [])],
    env: { ...process.env, ...opts.env } as Record<string, string>,
  });
  if (!opts.data) folders.add(data);
  running.add(app); app.on('close', () => running.delete(app));
  // As when the computer shuts down, so mail a test left in the Outbox doesn't bring up the question about it. Quit from within the app to see that.
  const close = app.close.bind(app);
  app.close = async () => { if (running.has(app)) await app.evaluate(({ powerMonitor }) => { powerMonitor.emit('shutdown'); }).catch(() => {}); await close(); };
  // Windows redraws a window that was never shown only once a second. So there they are shown, but see-through and out of the mouse's way.
  if (process.platform === 'win32') await app.evaluate(({ app, BrowserWindow }) => {
    const show = (w: Electron.BrowserWindow) => { if (w.isDestroyed()) return; w.setOpacity(0); w.setIgnoreMouseEvents(true); w.showInactive(); };
    BrowserWindow.getAllWindows().forEach(show); app.on('browser-window-created', (_e, w) => setImmediate(show, w));
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { app, page, data };
}
