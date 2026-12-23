import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import { launch } from './app.ts';

// A copy with no accounts. The addresses used are ones Outlookout knows by heart, so nothing is looked up on the internet.
let app: ElectronApplication, page: Page;
const dialog = () => page.locator('dialog[open]'), button = (name: string | RegExp) => dialog().getByRole('button', { name });
/** From the first page to the second, with this address. */
async function enter(address: string) { await dialog().getByLabel('Email address').fill(address); await button('Continue').click(); await button('Back').waitFor(); }

before(async () => { ({ app, page } = await launch({ demo: false })); page.setDefaultTimeout(30_000); await dialog().waitFor({ timeout: 30_000 }); });
after(async () => { await app?.close(); });

test('an address leads to the page where you sign in', async () => {
  await enter('someone@icloud.com');
  assert.ok(await dialog().getByLabel('Password').isVisible());
  assert.equal(await dialog().getByLabel('Server').first().inputValue(), 'imap.mail.me.com');
  await button('Back').click(); await dialog().getByLabel('Email address').waitFor();
});

test('a Microsoft address says what is needed before there is anything to press, and takes the ID right there', async () => {
  await enter('someone@outlook.com');
  assert.match(await dialog().innerText(), /needs an ID first[\s\S]*Ask whoever looks after your computers/);
  assert.equal(await button(/Sign in with Microsoft/).count(), 0); assert.equal(await button(/Use a password/).count(), 0, 'a password can not work');
  await dialog().getByLabel('Application ID').fill('1234'); await button('Save and continue').click(); await dialog().getByText('That isn’t a complete ID').waitFor();
  await dialog().getByLabel('Application ID').fill(' 11111111-2222-3333-4444-555555555555 '); await button('Save and continue').click();
  await button(/Sign in with Microsoft/).waitFor(); assert.equal(await button(/Use a password/).count(), 0);
  // From now on, as in a copy that comes with an ID, there is only the button.
  await button('Back').click(); await enter('someone@hotmail.com'); await button(/Sign in with Microsoft/).waitFor(); assert.doesNotMatch(await dialog().innerText(), /ID first/);
  await button('Back').click();
});

test('without an ID for Google, a Gmail address goes straight to the password that works', async () => {
  await enter('someone@gmail.com'); assert.ok(await dialog().getByLabel('Password').isVisible()); assert.equal(await button(/Sign in with Google/).count(), 0); assert.match(await dialog().innerText(), /app password/i);
  await button('Back').click();
});

test('after "Not now" the empty list leads back to adding an account', async () => {
  await button('Not now').click(); await dialog().waitFor({ state: 'detached' });
  const list = page.locator('.mw-list-pane'); await list.getByText('No email account yet').waitFor();
  assert.equal((await page.locator('.mw-status-text').innerText()).trim(), '');
  await list.getByRole('button', { name: 'Add account' }).click(); await dialog().getByLabel('Email address').waitFor();
});
