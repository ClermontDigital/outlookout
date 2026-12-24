import type { ElectronApplication, Page } from 'playwright-core';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UpdateStatus } from '../../src/shared/types.ts';
import { launch } from './app.ts';

type Told = [method: string, ...args: unknown[]];
const status = (state: UpdateStatus['state'], more: Partial<UpdateStatus> = {}): UpdateStatus => ({ state, version: null, progress: null, message: null, checked: null, ...more });
/** Plays the updater: says where it stands, tells every window when that changes, and writes down what it is asked. */
async function updater(app: ElectronApplication, first: UpdateStatus) {
  await app.evaluate(({ ipcMain }, first) => {
    const g = globalThis as unknown as { update: unknown; told: unknown[] }, real = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers.get('call')!;
    g.update = first; g.told = []; ipcMain.removeHandler('call');
    ipcMain.handle('call', (e, m: string, a: unknown[]) => { if (m === 'host.update') return g.update; if (['host.checkUpdate', 'host.installUpdate', 'host.openLink'].includes(m)) { g.told.push([m, ...a]); return g.update; } return real(e, m, a); });
  }, first);
  return {
    say: (u: UpdateStatus) => app.evaluate(({ BrowserWindow }, update) => { (globalThis as unknown as { update: unknown }).update = update; for (const w of BrowserWindow.getAllWindows()) w.webContents.send('event', { type: 'update', update }); }, u),
    told: () => app.evaluate(() => { const g = globalThis as unknown as { told: unknown[] }, t = g.told; g.told = []; return t as Told[]; }),
  };
}
const bar = (page: Page) => page.locator('.mw-update-bar'), button = (page: Page, name: string) => bar(page).getByRole('button', { name, exact: true });
const none = (page: Page) => bar(page).waitFor({ state: 'detached' });

test('a new version is offered in a bar, and it can wait', async () => {
  const { app, page } = await launch(); await page.locator('.ribbon').waitFor();
  assert.equal(await bar(page).count(), 0, 'nothing to say, no bar');
  const u = await updater(app, status('current'));
  await u.say(status('ready', { version: '0.2.1', message: 'Afterwards your Mac may ask for the password you unlock it with. Choose Always Allow.' }));
  assert.equal(await bar(page).locator('span').innerText(), 'Update available: Outlookout 0.2.1 is ready. Afterwards your Mac may ask for the password you unlock it with. Choose Always Allow.');
  assert.deepEqual(await bar(page).getByRole('button').allInnerTexts(), ['Restart now', 'Later', 'What’s new']);
  assert.equal(await bar(page).locator('xpath=..').getAttribute('role'), 'status', 'read out when it comes');
  await button(page, 'What’s new').press('Enter'); assert.deepEqual(await u.told(), [['host.openLink', 'https://github.com/ClermontDigital/outlookout/releases/tag/v0.2.1']]); assert.equal(await bar(page).count(), 1);

  await button(page, 'Later').press('Enter'); await none(page);
  assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.mw-list-scroll')), 'the keyboard goes on in the list');
  await u.say(status('ready', { version: '0.2.1' })); await page.waitForTimeout(300); assert.equal(await bar(page).count(), 0, 'later means later');
  await page.reload(); await page.locator('.ribbon').waitFor(); await page.waitForTimeout(500); assert.equal(await bar(page).count(), 0, 'also after a restart');
  await u.say(status('ready', { version: '0.2.2' })); await bar(page).getByText('0.2.2 is ready.').waitFor(); // but the next one is news

  await button(page, 'Restart now').press('Enter'); assert.deepEqual(await u.told(), [['host.installUpdate']]);
  await u.say(status('installing', { version: '0.2.2' })); await bar(page).getByText('closes in a moment and opens again by itself').waitFor(); assert.equal(await bar(page).getByRole('button').count(), 0);
  assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.mw-list-scroll')), 'and here too');
  await u.say(status('failed', { version: '0.2.2', message: 'There isn’t enough free space on this computer for the new version.' })); await bar(page).getByText('0.2.2. There isn’t enough free space').waitFor(); assert.deepEqual(await bar(page).getByRole('button').allInnerTexts(), ['Later', 'What’s new']);
  await u.say(status('manual', { version: '0.2.2', message: 'It isn’t made for this kind of computer.' })); await button(page, 'Download page').press('Enter'); assert.deepEqual(await u.told(), [['host.openLink', 'https://github.com/ClermontDigital/outlookout/releases/latest']]);
  await u.say(status('failed', { message: 'Outlookout couldn’t reach github.com.' })); await none(page); // no reason to interrupt anybody
  const lost = status('manual', { message: 'Outlookout hasn’t been able to look for a new version for more than a month.' }); await u.say(lost); // but this is
  await bar(page).getByText('Updates: Outlookout hasn’t been able to look').waitFor(); assert.deepEqual(await bar(page).getByRole('button').allInnerTexts(), ['Download page', 'Later']);
  await button(page, 'Later').press('Enter'); await none(page); await u.say({ ...lost }); await page.waitForTimeout(300); assert.equal(await bar(page).count(), 0, 'for a week');
  await u.say(status('manual', { version: '0.2.2', message: 'It isn’t made for this kind of computer.' })); await bar(page).waitFor(); // which says nothing about one that is there
  await app.close();
});

test('Options say where updates stand, and have the switch', async () => {
  const { app, page } = await launch(); await page.locator('.ribbon').waitFor();
  const u = await updater(app, status('current', { checked: Date.now() })), box = page.locator('.updates'), says = (t: string) => box.getByRole('status').getByText(t).waitFor(), press = (name: string) => box.getByRole('button', { name, exact: true });
  await u.say(status('current', { checked: Date.now() })); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await says('You have the newest version. Last checked');
  await press('Check now').click(); assert.deepEqual(await u.told(), [['host.checkUpdate']]);
  await u.say(status('checking')); await says('Looking for a new version…'); assert.equal(await press('Check now').getAttribute('aria-disabled'), 'true');
  await press('Check now').click({ force: true }); assert.deepEqual(await u.told(), [], 'once is enough');
  await u.say(status('downloading', { version: '0.2.1', progress: 0.4 })); await says('Downloading version 0.2.1.'); assert.equal(await box.getByRole('progressbar', { name: 'Downloaded' }).getAttribute('value'), '0.4');
  await u.say(status('ready', { version: '0.2.1', message: 'Afterwards your Mac may ask for the password you unlock it with. Choose Always Allow.' })); await says('It’s installed when you close Outlookout'); await box.getByText('you only have to sign in to your account again').waitFor();

  const keep = box.getByRole('checkbox', { name: 'Keep Outlookout up to date' }); assert.equal(await keep.isChecked(), true);
  await keep.press('Space'); await says('Restart now to install it.'); assert.equal((await page.evaluate(() => window.outlookout.call('settings.get', [])) as { updates: boolean }).updates, false);
  await press('Restart now').click(); assert.deepEqual(await u.told(), [['host.installUpdate']]);
  await u.say(status('off')); await says('Outlookout doesn’t look for new versions by itself.'); assert.equal(await press('Check now').count(), 1);
  await u.say(status('manual', { version: '0.2.1', message: 'It isn’t made for this kind of computer.' })); await says('There’s a new version, 0.2.1. It isn’t made for this kind of computer.'); await press('Download page').click(); assert.equal((await u.told()).length, 1);
  await u.say(status('manual', { message: 'Outlookout hasn’t been able to look for a new version for more than a month.', checked: Date.now() - 40 * 86_400_000 })); await says('for more than a month. Last checked'); assert.deepEqual(await box.getByRole('button').allInnerTexts(), ['Download page', 'Check now']);
  await u.say(status('failed', { message: 'Outlookout couldn’t reach github.com.' })); await says('couldn’t reach github.com');

  await page.getByRole('button', { name: 'About Outlookout' }).click(); await page.locator('.about .updates').getByText('couldn’t reach github.com').waitFor(); // the same in About
  await app.close();
});

test('Outlookout with sample mail says that it doesn’t update itself', async () => {
  const { app, page } = await launch(); await page.locator('.ribbon').waitFor();
  await page.getByRole('tab', { name: 'File' }).or(page.getByRole('button', { name: 'File' })).first().click(); await page.locator('.backstage').getByRole('tab', { name: 'About' }).click();
  const box = page.locator('.backstage .updates'); await box.getByText('Outlookout with sample mail doesn’t update itself.').waitFor();
  assert.equal(await box.getByRole('checkbox').count(), 0); assert.equal(await box.getByRole('button', { name: 'Check now' }).count(), 0); assert.equal(await bar(page).count(), 0);
  // Asked all the same, it stays as it is.
  assert.equal((await page.evaluate(() => window.outlookout.call('host.checkUpdate', [])) as UpdateStatus).state, 'off'); await page.evaluate(() => window.outlookout.call('host.installUpdate', [])); assert.equal(await page.locator('.ribbon').count(), 1);
  await app.close();
});
