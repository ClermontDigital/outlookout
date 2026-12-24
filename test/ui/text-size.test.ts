import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import { SKINS } from '../../src/shared/themes.ts';
import type { Draft, MessageRow, Settings } from '../../src/shared/types.ts';
import { launch } from './app.ts';

let app: ElectronApplication, page: Page, data: string;
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
/** What main says about each of its windows, by the view it shows. */
const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => ({ view: new URL(w.webContents.getURL()).searchParams.get('view'), zoom: Math.round(w.webContents.getZoomFactor() * 100), min: w.getMinimumSize() })));
/** Ctrl or Cmd with this key in the main window, as the system sends it: these are caught in the main process. The first window in the list can be one that is still closing. */
const press = (keyCode: string) => app.evaluate(({ BrowserWindow }, keyCode) => { const c = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.webContents; for (const type of ['keyDown', 'keyUp'] as const) c.sendInputEvent({ type, keyCode, modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] }); }, keyCode);
const shrink = (view: string) => app.evaluate(({ BrowserWindow }, view) => { const w = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes(`view=${view}`))!; w.setSize(...w.getMinimumSize() as [number, number]); }, view);
const setSize = async (textSize: number) => { await call('settings.set', { textSize }); await until(`${textSize}%`, async () => (await windows()).every(w => w.zoom === textSize)); };

/** Buttons, fields, tabs and headings that stick out of the window, are sliced by something around them, or lie on top of each other. */
const measure = (p: Page) => p.evaluate(() => {
  const out: string[] = [], name = (e: Element) => `${e.tagName.toLowerCase()}${e.className && typeof e.className === 'string' ? `.${e.className.split(' ')[0]}` : ''} “${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().slice(0, 30)}”`;
  const top = [...document.querySelectorAll('dialog[open]')].at(-1) ?? document, all = [...top.querySelectorAll<HTMLElement>('button, input, select, [role=tab], h1, h2, h3')].filter(e => e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !e.closest('.rb-measure, .ghost, .sr, [inert], .mw-quick, .tg-body')), seen: { e: HTMLElement; r: DOMRect }[] = [];
  for (const e of all) {
    const r = e.getBoundingClientRect(); if (!r.width || !r.height) continue;
    if (r.left < -1 || r.right > innerWidth + 1) out.push(`sticks out of the window: ${name(e)}`);
    let hidden = false;
    for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p), b = p.getBoundingClientRect(); if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
      if (r.bottom <= b.top + 1 || r.top >= b.bottom - 1 || r.right <= b.left + 1 || r.left >= b.right - 1) { hidden = true; break; }
      // What scrolls can be brought into view; text that ends in dots says that there is more.
      if (s.overflowX !== 'auto' && s.overflowX !== 'scroll' && s.textOverflow !== 'ellipsis' && (r.left < b.left - 1 || r.right > b.right + 1)) out.push(`sliced at the side by ${name(p)}: ${name(e)}`);
      if (/auto|scroll/.test(s.overflowX + s.overflowY)) break;
    }
    if (!hidden && !e.matches('input[type=radio], input[type=checkbox], input[type=range]')) seen.push({ e, r });
  }
  seen.forEach((a, i) => { for (const b of seen.slice(i + 1)) if (!a.e.contains(b.e) && !b.e.contains(a.e) && Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left) > 2 && Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top) > 2 && a.e.closest('[data-pane], header, footer') === b.e.closest('[data-pane], header, footer')) out.push(`on top of each other: ${name(a.e)} / ${name(b.e)}`); });
  if (document.documentElement.scrollWidth > innerWidth + 1 || document.documentElement.scrollHeight > innerHeight + 1) out.push('the page scrolls');
  return [...new Set(out)];
});
/** On a busy computer something may still be moving into place, so whatever is found has to be there a second time. */
const cutOff = async (p: Page) => { if (!(await measure(p)).length) return []; await p.waitForTimeout(600); return measure(p); };

before(async () => { ({ app, page, data } = await launch()); page.setDefaultTimeout(60_000); await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 }); });
after(async () => { await app?.close(); });

test('nothing is cut off in the smallest window, at any text size', async () => {
  const [first] = await call<MessageRow[]>('messages.page', { folder: 'inboxes', filter: 'all', sort: 'date', desc: true }, 0, 1), bad: string[] = [];
  const [message] = await Promise.all([app.waitForEvent('window'), call('host.openMessage', first!.id)]); await message.locator('article.mw-reading').waitFor();
  const draft = await call<Draft>('compose.create', { mode: 'reply', sourceId: first!.id }), [compose] = await Promise.all([app.waitForEvent('window'), call('host.openCompose', draft.id)]); await compose.locator('.cw-page').waitFor();
  await page.locator('.mw-row').nth(1).click();
  // The sizes in between only have more room.
  for (const n of [80, 125, 150]) {
    await setSize(n); for (const view of ['main', 'message', 'compose']) await shrink(view);
    for (const { id: skin } of SKINS) for (const ribbon of ['classic', 'simplified']) {
      await call('settings.set', { skin, ribbon }); await page.waitForTimeout(350);
      for (const module of ['Calendar', 'People', 'Tasks', 'Mail']) {
        await page.locator('.mw-app-bar').getByRole('button', { name: module }).click(); await page.waitForTimeout(180);
        bad.push(...(await cutOff(page)).map(x => `${n}% ${skin} ${ribbon} ${module}: ${x}`));
      }
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.webContents.send('event', { type: 'command', command: 'dialog:options {"page":"appearance"}' })); await page.locator('dialog[open]').waitFor(); await page.waitForTimeout(150);
      bad.push(...(await cutOff(page)).map(x => `${n}% ${skin} ${ribbon} Options: ${x}`)); await page.keyboard.press('Escape'); await until('the dialog to close', async () => !await page.locator('dialog[open]').count());
      bad.push(...(await cutOff(message)).map(x => `${n}% ${skin} ${ribbon} message window: ${x}`), ...(await cutOff(compose)).map(x => `${n}% ${skin} ${ribbon} compose window: ${x}`));
    }
  }
  for (const w of [message, compose]) await w.close({ runBeforeUnload: false }); await call('compose.discard', draft.id);
  await call('settings.set', { skin: 'modern', ribbon: 'classic', textSize: 100 });
  assert.deepEqual(bad, []);
});

test('the text size goes for every window, by key or by choice, and is remembered', async () => {
  const saved = async () => (await call<Settings>('settings.get')).textSize, all = async (n: number) => until(`${n}% everywhere`, async () => await saved() === n && (await windows()).every(w => w.zoom === n));
  await press('='); await all(110); await press('Plus'); await all(125);
  // A window opened now starts at this size, and its keys count for all of them.
  const [message] = await Promise.all([app.waitForEvent('window'), page.locator('.mw-row').first().dblclick()]); await message.locator('article.mw-reading').waitFor();
  assert.deepEqual((await windows()).map(w => [w.view, w.zoom]).sort(), [['main', 125], ['message', 125]]);
  await app.evaluate(({ BrowserWindow }) => { const c = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=message'))!.webContents; c.sendInputEvent({ type: 'keyDown', keyCode: '-', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] }); });
  await all(110); await message.close({ runBeforeUnload: false });
  await press('0'); await all(100);
  for (let i = 0; i < 4; i++) await press('-'); await all(80);
  // From the ribbon.
  await page.getByRole('tab', { name: 'View', exact: true }).click(); await page.getByRole('button', { name: 'Text Size' }).click(); await page.getByRole('menuitemcheckbox', { name: '150%' }).click(); await all(150);
  const small = (await windows())[0]!.min; assert.deepEqual(small, [960, 600]);
  // Everything grew, but not the letters of the message on top of that: that has a setting of its own.
  assert.equal((await call<Settings>('settings.get')).zoom, 100);
  await page.waitForTimeout(700); await app.close();
  ({ app, page } = await launch({ data })); page.setDefaultTimeout(60_000);
  assert.deepEqual((await windows()).map(w => w.zoom), [150], 'right from the start, before the settings are read');
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 }); assert.equal(await saved(), 150);
});
