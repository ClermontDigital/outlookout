import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import type { MessageRow } from '../../src/shared/types.ts';
import { launch } from './app.ts';

let app: ElectronApplication, page: Page;
const problems: string[] = [], MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.lookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const row = (i: number) => page.locator(`.mw-row[data-index="${i}"]`), line = (name: string) => page.locator('.mw-line').filter({ has: page.getByText(name, { exact: true }) }).first();
const picked = () => page.locator('.mw-row.mw-sel').evaluateAll(e => e.map(x => Number((x as HTMLElement).dataset.index)));
/** What has the keyboard: the area it is in, and the thing itself. */
const at = () => page.evaluate(() => { const e = document.activeElement!; return { area: e.closest<HTMLElement>('[data-pane]')?.dataset.pane ?? null, tag: e.tagName, name: e.getAttribute('aria-label') ?? e.textContent }; });

before(async () => {
  ({ app, page } = await launch()); page.setDefaultTimeout(6000);
  page.on('pageerror', e => problems.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/^Loading the image '.*Content Security Policy/.test(m.text())) problems.push(m.text()); });
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 30_000 });
});
after(async () => { await app?.close(); });

test('the arrow keys work from the start, and again on coming back to Mail', async () => {
  assert.equal((await at()).area, 'list');
  await page.keyboard.press('ArrowDown'); assert.deepEqual(await picked(), [1]);
  await page.keyboard.press(`${MOD}+2`); await page.locator('.calendar-main').waitFor();
  await page.keyboard.press(`${MOD}+1`); await until('the list to have the keyboard', async () => (await at()).area === 'list');
  await page.keyboard.press('ArrowUp'); assert.deepEqual(await picked(), [0]);
});

test('F6 goes round every area, and Shift+F6 goes back the same way', async () => {
  const there: string[] = [], back: string[] = [];
  for (let i = 0; i < 7; i++) { await page.keyboard.press('F6'); there.push((await at()).area!); }
  assert.deepEqual(there, ['reading', 'status', 'search', 'apps', 'ribbon', 'folders', 'list']);
  for (let i = 0; i < 7; i++) { await page.keyboard.press('Shift+F6'); back.push((await at()).area!); if (back.at(-1) === 'search') assert.equal((await at()).tag, 'INPUT', 'the search box itself, ready for typing'); }
  assert.deepEqual(back, ['folders', 'ribbon', 'apps', 'search', 'status', 'reading', 'list']);
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.keyboard.press('Shift+F6'); assert.equal((await at()).area, 'status', 'backwards from nowhere starts at the end');
  await page.keyboard.press(`${MOD}+4`); await page.locator('.task-list').waitFor();
  const areas = new Set<string>(); for (let i = 0; i < 8; i++) { await page.keyboard.press('F6'); areas.add(await page.evaluate(() => document.activeElement!.closest('[data-pane]')?.getAttribute('aria-label') ?? '')); }
  assert.ok(areas.has('Task lists') && areas.has('Tasks') && areas.has('Apps'), [...areas].join());
  await page.keyboard.press(`${MOD}+1`);
});

test('nothing went wrong behind the scenes', () => assert.deepEqual(problems, []));
