// The pictures in the README, taken from the sample mailbox: npm run screenshots
// Never point this at real mail.
import electron from 'electron';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron, type Page } from 'playwright-core';

const out = path.resolve('docs/images'), data = mkdtempSync(path.join(tmpdir(), 'outlookout-shots-')), only = process.argv[2];
mkdirSync(out, { recursive: true });
const app = await _electron.launch({ executablePath: electron as unknown as string, args: [path.join(path.resolve(process.env.OUTLOOKOUT_OUT ?? 'dist'), 'main/main.cjs'), `--data=${data}`, '--hidden=1', '--demo', '--force-device-scale-factor=2'] });
const page = await app.firstWindow();
const call = <T = unknown>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as string, a as unknown[]), [method, args] as const) as Promise<T>;
const rest = (p: Page = page, ms = 900) => p.waitForTimeout(ms);
const size = (title: string, width: number, height: number) => app.evaluate(({ BrowserWindow }, [t, w, h]) => { for (const b of BrowserWindow.getAllWindows()) if (b.getTitle().includes(t as string)) b.setContentSize(w as number, h as number); }, [title, width, height] as const);
async function shot(name: string, p: Page = page) {
  if (only && !name.includes(only)) return;
  await rest(p); const png = path.join(data, `${name}.png`); await p.screenshot({ path: png });
  execFileSync('cwebp', ['-quiet', '-q', '88', '-m', '6', '-sharp_yuv', png, '-o', path.join(out, `${name}.webp`)]); console.log(name);
}
const look = async (theme: string, skin = 'modern') => { await call('settings.set', { theme, skin }); await rest(page, 1200); };
const go = async (name: string) => { await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name }).click(); await rest(page, 1200); };

try {
  await page.locator('[role=option]').first().waitFor(); await size('Outlookout', 1360, 850); await call('settings.set', { animations: false }); await rest(page, 1500);
  const pick = Number(process.env.OUTLOOKOUT_SHOT_ROW ?? 3); await page.locator('[role=option]').nth(pick).click(); await rest(page, 2500);
  await shot('mail');
  await look('black'); await shot('mail-dark');
  await look('clermont-digital'); await shot('mail-clermont');
  await look('solar-juice'); await shot('mail-solar-juice');
  await look('forest', 'classic'); await shot('mail-classic');
  await look('colorful'); await call('settings.set', { conversations: true }); await page.locator('.mw-twist').first().waitFor(); await rest(page, 1500);
  // The longest one on the screen, open.
  const long = await page.locator('.mw-row').evaluateAll(rows => rows.filter(r => r.querySelector('.mw-twist')).map(r => ({ id: r.id, n: Number(/, (\d+) messages/.exec(r.getAttribute('aria-label') ?? '')?.[1] ?? 0), y: r.getBoundingClientRect().bottom })).filter(r => r.y < innerHeight - 250).sort((a, b) => b.n - a.n)[0]!.id);
  await page.locator(`#${long} .mw-twist`).click(); await rest(page, 800); await page.locator(`#${long}`).click(); await rest(page, 2500); await shot('conversations');
  await call('settings.set', { conversations: false }); await rest(page, 1500);
  await look('colorful'); await go('Calendar');
  await page.locator('.cal-view').evaluate(el => { el.scrollTop = 7.75 * 48; }); await shot('calendar'); // the working day, whatever the time is now
  await go('Mail');
  const id = Number((await page.locator('[role=option]').nth(pick).getAttribute('id'))!.replace(/\D/g, ''));
  const [reply] = await Promise.all([app.waitForEvent('window'), call('host.compose', { mode: 'reply', sourceId: id })]);
  await reply.locator('.cw-page').waitFor(); await rest(reply); await reply.setViewportSize({ width: 1000, height: 720 }).catch(() => {});
  await reply.locator('.cw-page').click(); await reply.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home'); await reply.keyboard.type('Thanks, that works for us. I will bring the updated drawings on Thursday.');
  await rest(reply, 2500); await shot('compose', reply); await call('compose.discard', Number(new URL(reply.url()).searchParams.get('id'))); await reply.close();
} finally { await app.close(); rmSync(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
