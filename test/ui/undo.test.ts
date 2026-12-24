import assert from 'node:assert/strict';
import { before, beforeEach, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import type { Folder, MessageDetail, MessageRow } from '../../src/shared/types.ts';
import { launch } from './app.ts';

let app: ElectronApplication, page: Page;
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control', KEY = process.platform === 'darwin' ? '⌘Z' : 'Ctrl+Z';
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const row = (i: number) => page.locator(`.mw-row[data-index="${i}"]`), idAt = async (i: number) => Number((await row(i).getAttribute('id'))!.slice(2));
const message = (id: number) => call<MessageDetail | null>('messages.get', id), folders = () => call<Folder[]>('folders.list');
const role = async (id: number) => { const m = await message(id); return (await folders()).find(f => f.id === m?.folderId)?.role; };
const button = () => page.locator('.mw-title-left button').nth(1), offers = (name: string) => until(`the button to say "${name}"`, async () => await button().getAttribute('title') === `${name} (${KEY})`);
const toast = (text: string | RegExp) => page.locator('.toast:not(.leaving)', { hasText: text });
/** Answers the system's own question the next time it is asked, and gives back what it said. */
const answer = (n: number) => app.evaluate(({ dialog }, n) => { const g = globalThis as unknown as { said: string }; g.said = ''; dialog.showMessageBox = (async (...a: unknown[]) => { const o = a.at(-1) as { message: string; detail: string }; g.said = `${o.message} ${o.detail}`; return { response: n, checkboxChecked: false }; }) as typeof dialog.showMessageBox; }, n);
const said = () => app.evaluate(() => (globalThis as unknown as { said: string }).said);

before(async () => {
  ({ app, page } = await launch()); page.setDefaultTimeout(60_000);
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(1440, 900)); await call('settings.set', { markReadSeconds: 0 });
});
beforeEach(async () => { await page.locator('.mw-list-scroll').focus(); await page.keyboard.press('Home'); await until('the first message', async () => await row(0).count() && await row(3).count()); await page.waitForTimeout(300); });

test('Undo in a notice takes back what that notice is about, and the shortcut takes back the last thing', async () => {
  await offers('Undo'); assert.ok(await button().isDisabled(), 'nothing has been done yet');
  await row(2).click(); const first = await idAt(2); await page.keyboard.press(process.platform === 'darwin' ? 'Control+e' : 'Backspace'); await toast('archived').waitFor();
  await until('the row to go', async () => !await page.locator(`#m-${first}`).count());
  await row(4).click(); const second = await idAt(4); await page.keyboard.press('Delete'); await toast('Deleted Items').waitFor(); await offers('Undo: Delete 1 message');
  await toast('archived').getByRole('button', { name: 'Undo' }).click(); await toast('Undone: Archive 1 message').waitFor();
  assert.deepEqual([await role(first), await role(second)], ['inbox', 'trash']);
  await page.locator('.mw-list-scroll').focus(); await page.keyboard.press(`${MOD}+z`); await toast('Undone: Delete 1 message').waitFor(); assert.equal(await role(second), 'inbox');
  await until('the notice that offered the same to go', async () => !await toast('moved to Deleted Items').count());
  await offers('Undo'); assert.ok(await button().isDisabled()); assert.equal(await button().getAttribute('aria-label'), 'Undo');
});

test('categories can be undone, and the buttons say so', async () => {
  await row(1).click(); await row(3).click({ modifiers: ['Shift'] }); const ids = [await idAt(1), await idAt(2), await idAt(3)], sets = () => Promise.all(ids.map(async i => (await message(i))!.categories)), was = await sets();
  await page.getByLabel('messages selected').getByRole('button', { name: 'Categorize' }).click(); await page.getByRole('menuitemcheckbox', { name: 'Purple category' }).or(page.getByRole('menuitem', { name: 'Purple category' })).click();
  await until('the category', async () => (await sets()).every(c => c.includes('Purple category'))); await offers('Undo: Categorize 3 messages');
  assert.ok(await page.locator('.rb[title^="Undo: Categorize 3 messages"]:visible').count(), 'in the ribbon as well');
  await button().click(); await until('the old categories', async () => JSON.stringify(await sets()) === JSON.stringify(was));
});

test('in Calendar, Undo leaves mail alone', async () => {
  await row(2).click(); const id = await idAt(2); await page.keyboard.press('Delete'); await offers('Undo: Delete 1 message'); await toast('Deleted Items').getByRole('button', { name: 'Dismiss' }).click();
  await page.keyboard.press(`${MOD}+2`); await offers('Undo'); assert.ok(await button().isDisabled());
  await page.keyboard.press(`${MOD}+z`); await page.waitForTimeout(400); assert.equal(await role(id), 'trash');
  await page.keyboard.press(`${MOD}+1`); await offers('Undo: Delete 1 message'); await button().click(); await until('the message', async () => await role(id) === 'inbox');
});

test('deleting from the Outbox is for good, so it asks first and doesn\'t offer to undo it', async () => {
  const outbox = (await folders()).find(f => f.role === 'outbox')!; await call('settings.set', { undoSendSeconds: 60 });
  const d = await call<{ id: number }>('compose.create', { mode: 'new', accountId: outbox.accountId, to: [{ name: '', address: 'someone@example.com' }] }); await call('compose.save', { ...d, subject: 'Not yet', html: '<p>x</p>' }); await call('compose.send', d.id);
  await page.locator('.mw-line').filter({ has: page.getByText('Outbox', { exact: true }) }).first().click(); await page.locator(`#m-${d.id}`).click();
  await answer(1); await page.keyboard.press('Delete'); await until('the question', said); assert.match(await said(), /^Delete this message without sending\? It hasn't been sent, and you won't be able to get it back\. To keep it, open it and choose Stop and edit\.$/); assert.ok(await message(d.id), 'cancelled');
  await answer(0); await page.keyboard.press('Delete'); await toast('permanently deleted').waitFor(); assert.equal(await toast('permanently deleted').getByRole('button', { name: 'Undo' }).count(), 0); assert.equal(await message(d.id), null);
});
