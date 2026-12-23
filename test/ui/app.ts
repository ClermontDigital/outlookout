import { _electron, type ElectronApplication, type Page } from 'playwright-core';
import electron from 'electron';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const out = path.resolve(process.env.LOOKOUT_OUT ?? 'dist');

/** Start the built app on a throwaway profile. Windows stay hidden so tests don't take over the screen. */
export async function launch(opts: { demo?: boolean; data?: string; args?: string[] } = {}): Promise<{ app: ElectronApplication; page: Page; data: string }> {
  const data = opts.data ?? mkdtempSync(path.join(tmpdir(), 'lookout-ui-'));
  const app = await _electron.launch({
    executablePath: electron as unknown as string,
    args: [path.join(out, 'main/main.cjs'), `--data=${data}`, '--hidden=1', ...(opts.demo === false ? [] : ['--demo']), ...(opts.args ?? [])],
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { app, page, data };
}
