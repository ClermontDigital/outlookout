import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import { launch } from './app.ts';

// A copy with no accounts. The addresses used are ones Lookout knows by heart, so nothing is looked up on the internet.
let app: ElectronApplication, page: Page;
const dialog = () => page.locator('dialog[open]'), button = (name: string | RegExp) => dialog().getByRole('button', { name });
/** From the first page to the second, with this address. */
async function enter(address: string) { await dialog().getByLabel('Email address').fill(address); await button('Continue').click(); await button('Back').waitFor(); }

before(async () => { ({ app, page } = await launch({ demo: false })); page.setDefaultTimeout(10_000); await dialog().waitFor({ timeout: 30_000 }); });
after(async () => { await app?.close(); });

test('an address leads to the page where you sign in', async () => {
  await enter('someone@icloud.com');
  assert.ok(await dialog().getByLabel('Password').isVisible());
  assert.equal(await dialog().getByLabel('Server').first().inputValue(), 'imap.mail.me.com');
  await button('Back').click(); await dialog().getByLabel('Email address').waitFor();
});

test('after "Not now" the empty list leads back to adding an account', async () => {
  await button('Not now').click(); await dialog().waitFor({ state: 'detached' });
  const list = page.locator('.mw-list-pane'); await list.getByText('No email account yet').waitFor();
  assert.equal((await page.locator('.mw-status-text').innerText()).trim(), '');
  await list.getByRole('button', { name: 'Add account' }).click(); await dialog().getByLabel('Email address').waitFor();
});
