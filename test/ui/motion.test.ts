import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import { launch } from './app.ts';

let app: ElectronApplication, page: Page;
before(async () => {
  ({ app, page } = await launch());
  await page.waitForSelector('.mw-row:not(.mw-skeleton)', { timeout: 30_000 });
  await page.waitForTimeout(1500);
});

const go = (n: number) => `document.querySelector('.mw-app-bar button:nth-child(${n})').click()`;
/** Do something, then report what is moving in the very next frame. */
const next = (act: string, look = `document.getAnimations().map(a => a.animationName ?? a.transitionProperty ?? 'glide')`) =>
  page.evaluate(`(async () => { ${act}; await new Promise(r => requestAnimationFrame(r)); return ${look}; })()`) as Promise<string[]>;
const still = () => page.waitForFunction(() => !document.getAnimations().length && !document.querySelector('.ghost'));

test('switching sections goes straight to a full page, with no empty one in between', async () => {
  for (const [n, name] of [[2, 'calendar'], [3, 'people'], [4, 'tasks']] as const) {
    assert.deepEqual(await next(go(n), `[!!document.querySelector('.mod.${name}'), document.querySelectorAll('.ribbon-tab').length > 1]`), [true, true], name);
    await still();
  }
  assert.ok((await next(go(1))).includes('m-rise'));
  await still();
});

test('a menu can be used while it is still opening, and nothing is left behind when it closes', async () => {
  assert.ok((await next(`document.querySelector('.mw-list-sort').click()`)).includes('m-unfold'));
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')?.startsWith('menuitem')), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.menu:not(.ghost)').count(), 0);
  await still();
});

test('rows close the gap after a delete, and scrolling never moves them', async () => {
  const moving = `[...document.querySelectorAll('.mw-row')].filter(r => r.getAnimations().length).length`;
  await page.locator('.mw-row').nth(2).click();
  await page.waitForTimeout(400);
  await page.evaluate(`(window.most = 0, window.watching = true, (function f() { most = Math.max(most, ${moving}); if (watching) requestAnimationFrame(f); })())`);
  await page.keyboard.press('Delete');
  await page.waitForFunction(() => (window as unknown as { most: number }).most > 3);
  await still();
  await page.evaluate(`most = 0; document.querySelector('.mw-list-scroll').scrollTop = 500`);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate('watching = false, most'), 0);
});

test('themes cross-fade, and end on the right colours', async () => {
  const bar = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--title-bg'));
  const was = await bar();
  await page.evaluate(`window.outlookout.call('settings.set', [{ theme: 'clermont-digital' }])`);
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'clermont-digital');
  await still();
  assert.notEqual(await bar(), was);
});

test('nothing moves when it is turned off in Options, or when the computer asks for less motion', async () => {
  const quiet = async () => {
    for (const act of [`document.querySelector('.mw-list-sort').click()`, go(2), go(1), `document.querySelectorAll('.ribbon-tab[data-tab]')[1].click()`]) assert.deepEqual(await next(act), []);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.ghost').count(), 0);
  };
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => document.documentElement.dataset.motion === 'off');
  await quiet();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.waitForFunction(() => document.documentElement.dataset.motion === 'on');
  await page.evaluate(`window.outlookout.call('settings.set', [{ animations: false }])`);
  await page.waitForFunction(() => document.documentElement.dataset.motion === 'off');
  await quiet();
});

test('a window in a dark theme starts dark, before its settings have arrived', async () => {
  const data = mkdtempSync(path.join(tmpdir(), 'outlookout-ui-look-')), page0 = (a: ElectronApplication) => a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => [w.getBackgroundColor(), new URL(w.webContents.getURL()).searchParams.get('page')]));
  try {
    let own = await launch({ data });
    assert.deepEqual(await page0(own.app), [['#F0F0F0', '#F0F0F0']]);
    await own.page.waitForSelector('.mw-row:not(.mw-skeleton)', { timeout: 30_000 });
    await own.page.evaluate(`window.outlookout.call('settings.set', [{ theme: 'black' }])`); await own.page.waitForFunction(() => document.documentElement.dataset.theme === 'black');
    await own.app.close(); own = await launch({ data });
    assert.deepEqual(await page0(own.app), [['#0F0F0F', '#0F0F0F']]);
    assert.equal(await own.page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(15, 15, 15)');
    await own.app.close();
  } finally { rmSync(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});
