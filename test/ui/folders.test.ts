// Moving, deleting and restoring folders, in the real window.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { ElectronApplication, Locator, Page } from 'playwright-core';
import type { Folder, Rule } from '../../src/shared/types.ts';
import { launch } from './app.ts';

let app: ElectronApplication, page: Page, data: string;
const problems: string[] = [];
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const folders = () => call<Folder[]>('folders.list'), folder = async (name: string, account?: string) => (await folders()).find(f => f.name === name && (!account || f.accountId === account))!;
/** A folder's line in the tree; the first account's, if both have one. */
const line = async (name: string) => page.locator(`[data-key="f:${(await folder(name)).id}"]`);
/** With the mouse alone. Playwright's dragTo may scroll the pane while the button is down, and then something else is under the pointer. */
const drag = async (from: Locator, to: Locator) => {
  await to.scrollIntoViewIfNeeded(); await from.scrollIntoViewIfNeeded(); // on a small screen not everything fits
  const [a, z] = await Promise.all([from, to].map(async l => { const r = await l.boundingBox(); assert.ok(r, 'both are on the screen'); return [r.x + r.width / 2, r.y + r.height / 2] as const; })) as [readonly [number, number], readonly [number, number]];
  for (const [l, [x, y]] of [[from, a], [to, z]] as const) assert.ok(await l.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [x, y] as const), 'and nothing is in front of them');
  await page.mouse.move(...a); await page.mouse.down(); await page.mouse.move(...z, { steps: 8 }); await page.waitForTimeout(80); await page.mouse.up();
};
/** Until the pane shows a folder inside another one, or at the top. The engine knows a moment sooner. */
const shown = async (name: string, parent: string | null) => { const key = `f:${(await folder(name)).id}`, want = parent && `f:${(await folder(parent)).id}`; await page.waitForFunction(([key, want]) => {
  const all = [...document.querySelectorAll('.mw-folder-tree [role="treeitem"]')], i = all.findIndex(x => x.getAttribute('data-key') === key), level = (x: Element) => Number(x.getAttribute('aria-level')); if (i < 0) return false;
  const over = all.slice(0, i).findLast(x => level(x) < level(all[i]!)); return want ? over?.getAttribute('data-key') === want : !over?.getAttribute('data-key')?.startsWith('f:');
}, [key, want] as const); };
/** Answer the next question the computer asks, and return what it was. */
const answer = (yes = true) => app.evaluate(({ dialog }, yes) => new Promise<string>(done => { const was = dialog.showMessageBox; dialog.showMessageBox = (async (...a: unknown[]) => { const o = a.at(-1) as Electron.MessageBoxOptions; dialog.showMessageBox = was; done(`${o.message}\n${o.detail ?? ''}`); const no = o.cancelId ?? o.buttons!.length - 1; return { response: yes ? [0, 1].find(i => i !== no)! : no, checkboxChecked: false }; }) as typeof was; }), yes);
const toast = (text: string | RegExp) => page.locator('.toast', { hasText: text }).last();
const shot = async (name: string) => { if (process.env.OUTLOOKOUT_SHOTS) await page.screenshot({ path: `${process.env.OUTLOOKOUT_SHOTS}/${name}.png` }); };

before(async () => {
  ({ app, page, data } = await launch()); page.setDefaultTimeout(60_000); page.on('pageerror', e => problems.push(e.message));
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 }); await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(1440, 900));
});
after(async () => { await app?.close(); if (data) rmSync(data, { recursive: true, force: true }); });

test('deleting a folder says what is in it, moves all of it to Deleted Items, and Undo brings it back', async () => {
  const jobs = await folder('Jobs'), below = (await folders()).filter(f => f.parentId === jobs.id), mail = below.reduce((n, f) => n + f.total, jobs.total), rule = await call<Rule>('rules.save', { name: 'Creek', enabled: true, stop: false, conditions: { subject: 'creek' }, actions: { moveTo: below[0]!.id } });
  let asked = answer(); await (await line('Jobs')).click(); await page.keyboard.press('Delete');
  const said = await asked; assert.match(said, /^Delete the folder "Jobs"\?\nIt goes to Deleted Items with the 8 subfolders and \d+ messages in it, and you can move it back/); assert.ok(said.includes(` ${mail} messages`)); assert.match(said, /The rule “Creek” will stop sorting mail into it/);
  await until('it to be in Deleted Items', async () => (await folder('Jobs')).parentId === (await folder('Deleted Items', jobs.accountId)).id); assert.equal((await folders()).filter(f => f.parentId === jobs.id).length, 8); await shot('folder-deleted');
  await toast('is in Deleted Items now').getByRole('button', { name: 'Undo' }).click(); await until('it to be back', async () => (await folder('Jobs')).parentId === jobs.parentId);
  // For good this time.
  asked = answer(); await (await line('Jobs')).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Delete folder' }).click(); await asked; await until('it to be in Deleted Items again', async () => (await folder('Jobs')).parentId !== jobs.parentId);
  asked = answer(false); await (await line('Deleted Items')).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Empty folder' }).click(); assert.match(await asked, /everything in Deleted Items\?\n9 folders and \d+ messages will be gone for good/); assert.ok(await folder('Jobs'));
  asked = answer(); await (await line('Jobs')).click(); await page.keyboard.press('Delete'); assert.match(await asked, /^Permanently delete the folder "Jobs"\?\nThe folder and the 8 subfolders and \d+ messages in it will be gone for good/);
  await until('it to be gone', async () => !(await folder('Jobs'))); assert.equal((await folders()).filter(f => f.parentId === jobs.id).length, 0); await call('rules.delete', rule.id);
});

test('what will be gone for good is counted when asking, not taken from what the window last heard', async () => {
  const { id } = await call<Folder>('folders.create', (await folder('Inbox')).accountId, null, 'Short-lived'); await (await line('Short-lived')).waitFor();
  const hold = (on: boolean) => app.evaluate(({ BrowserWindow }, on) => { const c = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.webContents as Electron.WebContents & { real?: Electron.WebContents['send'] }; c.real ??= c.send; c.send = on ? (channel, ...a) => { if ((a[0] as { type?: string })?.type !== 'folders') c.real!.call(c, channel, ...a); } : c.real; }, on);
  await hold(true);
  try { await call('folders.delete', id); const asked = answer(false); await (await line('Deleted Items')).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Empty folder' }).click(); assert.match(await asked, /\n1 folder and \d+ messages? will be gone for good/); }
  finally { await hold(false); await call('folders.delete', id); }
  await until('the folder gone from the pane', async () => !await page.locator(`[data-key="f:${id}"]`).count());
});

test('a folder is moved with the picker, and by dragging it', async () => {
  const council = await folder('Council'), news = await folder('Newsletters');
  await (await line('Council')).click({ button: 'right' }); await shot('folder-menu'); await page.getByRole('menuitem', { name: 'Move folder' }).click(); const box = page.getByRole('dialog', { name: /Move the folder/ });
  assert.equal(await box.getByRole('option', { name: 'Council' }).getAttribute('aria-disabled'), 'true'); await box.getByRole('option', { name: 'Newsletters' }).click(); await shot('folder-picker'); await box.getByRole('button', { name: 'Move' }).click();
  await until('it in Newsletters', async () => (await folder('Council')).parentId === news.id); await toast('is in Newsletters now').getByRole('button', { name: 'Undo' }).click(); await until('it back', async () => (await folder('Council')).parentId === council.parentId); await shown('Council', 'Inbox');
  await drag(await line('Council'), await line('Suppliers')); await until('it in Suppliers', async () => (await folder('Council')).parentId === (await folder('Suppliers')).id); await shown('Council', 'Suppliers');
  await drag(await line('Suppliers'), await line('Council')); await page.waitForTimeout(200); assert.equal((await folder('Suppliers')).parentId, council.parentId, 'not into its own subfolder');
  await page.locator('.mw-line.mw-top').filter({ hasText: 'you@harrowfinch.example' }).waitFor(); await drag(await line('Council'), page.locator('.mw-line.mw-top').filter({ hasText: 'you@harrowfinch.example' })); await until('it at the top', async () => (await folder('Council')).parentId === null); await shown('Council', null);
  await drag(await line('Council'), await line('Family')); await toast(/only be moved within its own account/).waitFor(); assert.equal((await folder('Council')).parentId, null);
  await (await line('Council')).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Move folder' }).click(); await box.getByRole('option', { name: 'Not in another folder' }).waitFor(); assert.equal(await box.getByRole('option', { name: 'Not in another folder' }).getAttribute('aria-disabled'), 'true'); await page.keyboard.type('inbox'); await page.keyboard.press('Enter'); await until('it in the Inbox', async () => (await folder('Council')).parentId === council.parentId); await shown('Council', 'Inbox');
});

test('messages are copied with the Move menu, and by dragging them with Ctrl or Option', async () => {
  await (await line('Inbox')).click(); const row = page.locator('.mw-row').first(); await row.click(); await page.locator('.mw-row[aria-selected="true"]').waitFor();
  const inbox = await folder('Inbox'), to = await folder('Suppliers'), total = async (id: number) => (await folders()).find(f => f.id === id)!.total;
  await row.click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Move', exact: true }).hover(); await page.getByRole('menuitem', { name: 'Copy to folder…' }).waitFor(); await shot('copy-menu'); await page.getByRole('menuitem', { name: 'Copy to folder…' }).click();
  const box = page.getByRole('dialog', { name: 'Copy message' }); await box.locator(`[data-id="${inbox.id}"][aria-disabled="true"]`).waitFor(); await box.locator(`[data-id="${to.id}"]`).click(); await shot('copy-picker'); await box.getByRole('button', { name: 'Copy', exact: true }).click();
  await toast('1 message copied to Suppliers').waitFor(); assert.deepEqual([await total(to.id), await total(inbox.id)], [to.total + 1, inbox.total]); assert.equal(await page.locator('.mw-row[aria-selected="true"]').count(), 1, 'the selection stays');
  await toast('1 message copied').getByRole('button', { name: 'Undo' }).click(); await until('the copy gone', async () => await total(to.id) === to.total); assert.equal(await total(inbox.id), inbox.total);
  const key = process.platform === 'darwin' ? 'Alt' : 'Control'; await page.keyboard.down(key); await drag(row, await line('Suppliers')); await page.keyboard.up(key); await until('the copy there', async () => await total(to.id) === to.total + 1); assert.equal(await total(inbox.id), inbox.total);
  await toast('1 message copied').getByRole('button', { name: 'Undo' }).click(); await until('that copy gone', async () => await total(to.id) === to.total);
  await drag(row, await line('Suppliers')); await until('without the key it moves', async () => await total(inbox.id) === inbox.total - 1); await call('messages.undo'); await until('back', async () => await total(inbox.id) === inbox.total);
});

test('a name that is taken is refused, and one that is cut off can be read in full', async () => {
  const id = (await folder('Council')).id; await (await line('Council')).click(); await page.keyboard.press('F2'); await page.locator('.mw-naming input').fill('suppliers'); await page.keyboard.press('Enter'); await toast('already a folder called suppliers').waitFor(); assert.equal((await folder('Council')).id, id);
  const long = 'Correspondence with the council about the bridge over the creek'; await call('folders.rename', id, long); await (await line(long)).getByText(long).waitFor(); await (await line(long)).hover(); await until('the full name', async () => await (await line(long)).getAttribute('title') === long); await (await line('Suppliers')).hover(); assert.ok(!await (await line('Suppliers')).getAttribute('title'));
});

test('a rule whose folder has been deleted says so', async () => {
  const f = await folder('Suppliers'); await call('rules.save', { name: 'Quotes', enabled: true, stop: false, conditions: { subject: 'quote' }, actions: { moveTo: f.id } }); await call('folders.delete', f.id);
  await page.getByRole('button', { name: 'Rules' }).first().click(); await page.getByRole('menuitem', { name: /Manage/ }).click(); const box = page.getByRole('dialog', { name: 'Rules' });
  await box.getByText('Its folder has been deleted, so this rule does nothing').waitFor(); await shot('rule-lost'); await box.getByRole('button', { name: /^Quotes/ }).click(); await page.getByText('The folder this rule moved mail to has been deleted').waitFor(); await shot('rule-lost-edit');
});

test('nothing went wrong in the window meanwhile', () => { assert.deepEqual(problems, []); });
