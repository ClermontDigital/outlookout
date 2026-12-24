// Searching in the running app: what the results show, what was left out, and coming back to the same place.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import type { Folder, ListLayout, MessageRow } from '../../src/shared/types.ts';
import { launch, slowly } from './app.ts';

let app: ElectronApplication, page: Page;
const problems: string[] = [], MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const shot = async (name: string) => { if (process.env.OUTLOOKOUT_SHOTS) await page.screenshot({ path: `${process.env.OUTLOOKOUT_SHOTS}/${name}.png` }); };
const folder = async (name: string) => (await call<Folder[]>('folders.list')).find(f => f.name === name)!;
const line = async (name: string) => page.locator(`[data-key="f:${(await folder(name)).id}"]`);
const box = () => page.getByRole('combobox', { name: /^Search/ }), rows = () => page.locator('.mw-row:not(.mw-skeleton)'), status = () => page.locator('.mw-status-bar .mw-num').first().textContent();
const search = async (text: string) => { await page.keyboard.press(`${MOD}+e`); await page.keyboard.type(text, { delay: 5 }); };
const results = async (n: RegExp = /^Results: [1-9]/) => until('results', async () => n.test((await status())!));
/** What the list shows and where: the first message in view, how far down it is, and what is selected. */
const place = () => page.evaluate(() => {
  const list = document.querySelector('.mw-list-scroll')!, top = list.getBoundingClientRect().top, row = [...list.querySelectorAll('.mw-row')].map(r => ({ id: r.id, y: Math.round(r.getBoundingClientRect().top - top) })).filter(r => r.y >= 0).sort((a, b) => a.y - b.y)[0];
  return { row, selected: [...list.querySelectorAll('.mw-sel')].map(r => r.id), reading: document.querySelector('.mw-msg-title h1')?.textContent };
});

before(async () => {
  ({ app, page } = await launch()); page.setDefaultTimeout(60_000);
  page.on('pageerror', e => problems.push(e.message));
  await rows().first().waitFor({ timeout: 60_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(1440, 900));
});
after(async () => { await app?.close(); });
beforeEach(async () => { if (await box().inputValue()) await page.getByRole('button', { name: 'Clear search' }).click(); await page.locator('.mw-line').filter({ hasText: 'All Inboxes' }).first().click(); await until('the inbox', async () => /^Items/.test((await status())!) && await rows().count()); });

test('a date of two words needs no quotes, and each result says which folder it is in, with the words marked', async () => {
  await search('received:last week the'); await results();
  assert.equal(await page.locator('.mw-list-note', { hasText: 'left out' }).count(), 0);
  await until('marks', () => page.locator('.mw-row mark').count());
  for (const m of await page.locator('.mw-row mark').allTextContents()) assert.equal(m.toLowerCase(), 'the');
  const names = new Set((await call<Folder[]>('folders.list')).map(f => f.name));
  for (const n of await page.locator('.mw-row').evaluateAll(e => e.map(r => r.querySelector('.mw-in')?.textContent ?? ''))) assert.ok(names.has(n), `“${n}” is a folder`);
  assert.match((await rows().first().getAttribute('aria-label'))!, /, in [A-Z]/);
  await shot('search-results');
  await rows().first().click(); const frame = page.frameLocator('.mw-msg-body iframe');
  await until('marks in the message', async () => await frame.locator('mark').count()); assert.match((await frame.locator('mark').first().textContent())!, /^the$/i);
  await shot('search-message');
});

test('leaving a search before its last letters were looked for does not bring it back', async () => {
  await search('br'); await results(); await page.keyboard.type('idge');
  await page.locator('.mw-list-scroll').dispatchEvent('keydown', { key: 'Escape' }); await page.waitForTimeout(700);
  assert.match((await status())!, /^Items/); assert.equal(await box().inputValue(), '');
});

test('dates and folders are suggested while they are typed', async () => {
  await search('received:'); const hints = page.getByRole('option').filter({ hasText: 'Received' });
  await until('the dates', async () => (await hints.count()) === 8).catch(async e => { throw new Error(`${e.message}, with “${await box().inputValue()}” in the box and ${await page.getByRole('option').count()} suggestions`); }); await shot('search-dates');
  await page.keyboard.type('last'); await until('fewer dates', async () => (await hints.count()) === 3);
  await page.waitForTimeout(500); assert.match((await status())!, /^Items/, 'half a date is not searched for');
  await page.getByRole('option', { name: /Received last month/ }).click(); await results(); assert.equal((await box().inputValue()).trim(), 'received:last month');
  await page.getByRole('button', { name: 'Clear search' }).click();
  await search('in:sen'); await page.locator('.mw-search-hints').getByRole('option', { name: /Sent Items/ }).click(); await results();
  for (const n of await page.locator('.mw-in').allTextContents()) assert.equal(n, 'Sent Items');
});

test('what was searched for is offered again, and kept with the mail rather than in the window', async () => {
  await search('Riverbend'); await page.keyboard.press('Enter'); await results(); await page.keyboard.press(`${MOD}+e`); await page.keyboard.press('Escape'); await page.keyboard.press(`${MOD}+e`);
  await page.getByRole('option', { name: 'Riverbend', exact: true }).first().waitFor(); assert.equal((await call<string[]>('searches.list'))[0], 'Riverbend'); assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes('Riverbend')), false);
});

test('something it can\'t read is named, with the rest still searched for', async () => {
  await search('bridge received:lately'); await results(); await page.locator('.mw-list-note', { hasText: '“lately” isn\'t a date Outlookout can read, so it was left out.' }).waitFor(); await shot('search-note');
  await page.getByRole('button', { name: 'Clear search' }).click();
  await search('received:lately'); await page.keyboard.press('Enter'); const empty = page.locator('.mw-empty');
  await empty.filter({ hasText: 'isn\'t a date' }).waitFor(); await shot('search-empty');
});

test('Junk Email and Deleted Items stay out of a search of everything until asked for', async () => {
  const q = { folder: 'inboxes', filter: 'all', sort: 'date', desc: true, scope: 'all' }, junk = (await call<MessageRow[]>('messages.page', { ...q, folder: (await folder('Junk Email')).id, scope: 'folder' }, 0, 50))[0]!, word = junk.subject.split(/\W+/).filter(w => w.length > 4)[0]!;
  const without = await call<ListLayout>('messages.layout', { ...q, search: word }), all = await call<ListLayout>('messages.layout', { ...q, search: word, everywhere: true });
  assert.ok(without.found!.aside > 0 && all.total === without.total + without.found!.aside);
  await search(word); await results(new RegExp(`^Results: ${without.total}$`)); assert.equal(await page.locator(`#m-${junk.id}`).count(), 0);
  await shot('search-aside');
  await page.locator('.mw-list-note, .mw-empty').getByRole('button', { name: /^Show/ }).click(); await results(new RegExp(`^Results: ${all.total}$`));
  await page.getByRole('button', { name: 'Clear search' }).click(); await search(word); await results(new RegExp(`^Results: ${without.total}$`)); // that was for once
  const option = async () => { await page.getByRole('button', { name: /^Search in/ }).click(); await page.getByRole('menuitemcheckbox', { name: 'Include Junk Email and Deleted Items' }).click(); };
  await option(); await results(new RegExp(`^Results: ${all.total}$`));
  await page.getByRole('button', { name: 'Clear search' }).click(); await search(word); await results(new RegExp(`^Results: ${all.total}$`));
  await option(); await results(new RegExp(`^Results: ${without.total}$`));
});

test('Enter straight after typing goes to the first result, not to what was there before', async () => {
  await rows().nth(4).click(); const { selected } = await place(); await search('bridge'); await page.keyboard.press('Enter'); await results();
  await until('the first result', async () => { const p = await place(); return p.selected.length === 1 && p.selected[0] === p.row!.id && p.selected[0] !== selected[0]; });
  const id = Number((await place()).selected[0]!.slice(2)), first = await call<MessageRow[]>('messages.page', { folder: 'inboxes', filter: 'all', sort: 'date', desc: true, scope: 'all', search: 'bridge' }, 0, 1); assert.equal(id, first[0]!.id);
  await page.getByRole('button', { name: 'Clear search' }).click(); await until('the list', async () => /^Items/.test((await status())!));
});

test('leaving a search leads back to the same message at the same spot, from the results as well', async () => {
  await rows().first().click(); for (let i = 0; i < 37; i++) await page.keyboard.press('ArrowDown');
  await page.locator('.mw-list-scroll').evaluate(e => { e.scrollTop -= 133; }); await page.waitForTimeout(200);
  let was = await place(); await until('the list to come to rest', async () => { const now = await place(), same = JSON.stringify(now) === JSON.stringify(was); was = now; await page.waitForTimeout(150); return same && now.reading && JSON.stringify(await place()) === JSON.stringify(now); });
  assert.equal(was.selected.length, 1); assert.ok(was.reading);
  for (const leave of ['box', 'results'] as const) {
    await search('bridge'); await results(); await until('the first result', async () => (await place()).row!.id !== was.row!.id);
    if (leave === 'results') { await rows().nth(1).click(); await page.waitForTimeout(150); }
    for (let i = 0; i < 2 && await box().inputValue(); i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(100); }
    await until('the list', async () => /^Items/.test((await status())!) && (await place()).row); assert.equal(await box().inputValue(), '');
    await until(`the same place from the ${leave}`, async () => JSON.stringify(await place()) === JSON.stringify(was)).catch(async () => assert.deepEqual(await place(), was));
    assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('mw-list-scroll')), 'the arrow keys go on from there');
  }
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowUp'); assert.deepEqual((await place()).selected, was.selected);
  // Mail that changes at that very moment must not bring the results back.
  await page.waitForTimeout(300); const total = await status(), now = await place();
  for (let i = 0; i < 12; i++) {
    await search('bridge'); await results(); const id = Number((await rows().first().getAttribute('id'))!.slice(2)); await rows().nth(1).click();
    await page.evaluate(([id, on, wait]) => { void window.outlookout.call('messages.setFlag' as never, [[id], on] as never); return new Promise<void>(r => setTimeout(() => { document.querySelector('.mw-list-scroll')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); r(); }, wait)); }, [id, i % 2, 20 + i * 4] as const);
    await until('the list', async () => await status() === total); await page.waitForTimeout(450); assert.equal(await status(), total); assert.deepEqual(await place(), now, `round ${i}`);
  }
  // What was deleted meanwhile is not selected any more, and another folder starts at its own top.
  await search('bridge'); await results(); await call('messages.delete', [Number(was.selected[0]!.slice(2))]);
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await until('the next message', async () => { const p = await place(); return p.selected.length === 1 && p.selected[0] !== was.selected[0]; });
  await call('messages.undo');
  await search('bridge'); await results(); await (await line('Sent Items')).click(); await until('the first message', async () => (await page.locator('.mw-sel').getAttribute('data-index')) === '0');
});

test('nothing went wrong on the way', () => assert.deepEqual(problems, []));
