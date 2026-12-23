import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import type { Contact } from '../../src/shared/types.ts';
import { launch } from './app.ts';

// The names at the top of a message: what they offer, with the mouse and with the keyboard.
let app: ElectronApplication, page: Page;
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const item = (name: string) => page.getByRole('menuitem', { name, exact: true });
const sender = () => page.locator('.mw-msg-from .mw-person'), address = async () => (await sender().getAttribute('title'))!;

before(async () => {
  ({ app, page } = await launch()); page.setDefaultTimeout(30_000);
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 30_000 });
  await page.locator('.mw-row', { hasText: 'Corrigal Library' }).first().click(); await page.locator('.mw-msg-from', { hasText: 'Corrigal Library' }).waitFor();
});
after(async () => { await app?.close(); });

test('someone new can be added to the contacts, and is found there', async () => {
  const who = await address(); for (const c of await call<Contact[]>('contacts.list', who)) await call('contacts.delete', c.id);
  await sender().click(); await page.getByRole('menuitem').first().waitFor(); assert.deepEqual(await page.getByRole('menuitem').allInnerTexts(), ['New email', 'Add to contacts', 'Copy address', 'Find mail from this person']);
  await item('Add to contacts').click(); await page.getByText('is in your contacts now').waitFor();
  assert.deepEqual((await call<Contact[]>('contacts.list', who)).map(c => [c.name, c.emails]), [['Corrigal Library', [who]]]);
  // With the keyboard this time.
  await sender().focus(); await page.keyboard.press('Enter'); await item('Open contact').click();
  await page.locator('.people-card h1', { hasText: 'Corrigal Library' }).waitFor(); await page.getByRole('button', { name: 'Mail', exact: true }).first().click();
});

test('the address can be copied, written to, and searched for', async () => {
  const who = await address();
  // Not the real clipboard: somebody may be using this computer.
  await app.evaluate(({ clipboard }) => { clipboard.writeText = async text => { (globalThis as { copied?: string }).copied = text; }; });
  await sender().click({ button: 'right' }); await item('Copy address').click(); await page.getByText('Address copied').waitFor();
  assert.equal(await app.evaluate(() => (globalThis as { copied?: string }).copied), who);
  const opened = app.waitForEvent('window'); await sender().click(); await item('New email').click();
  const w = await opened; await w.getByText('Corrigal Library').first().waitFor(); await w.close();
  await sender().click(); await item('Find mail from this person').click();
  await page.locator('.mw-status-bar', { hasText: 'Results:' }).waitFor(); assert.ok((await page.locator('.mw-row .mw-from').allInnerTexts()).every(t => t === 'Corrigal Library'));
});

test('the people it went to can be clicked as well', async () => {
  await page.locator('.mw-row').first().click(); await page.locator('.mw-people .mw-person').first().click(); await item('Copy address').waitFor(); await page.keyboard.press('Escape');
});
