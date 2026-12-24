// The key to the mail, in the real app: a mailbox from before is encrypted, and one that this computer can't open waits for the recovery key without touching anything.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import type { KeyStatus } from '../../src/shared/types.ts';
import { launch } from './app.ts';

const made: string[] = []; after(() => { for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });
const call = <T>(page: Page, method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m, a), [method, args] as const) as Promise<T>;
const until = async (what: () => Promise<unknown>, ms = 90_000) => { for (const t = Date.now(); !await what().catch(() => false);) { if (Date.now() - t > ms) throw new Error(`waited too long for ${what}`); await new Promise(r => setTimeout(r, 200)); } };
const files = (dir: string) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(f => path.join(dir, f)).filter(f => statSync(f, { throwIfNoEntry: false })?.isFile());
/** Where the text of the mail can be read by anyone. */
const legible = (dir: string) => files(dir).filter(f => /Zanzibar|quentin@|CREATE TABLE (messages|blobs)|\x1f\x8b\x08\0\0\0\0\0/.test(readFileSync(f).toString('latin1')));
/** A mailbox as version 0.2.0 leaves it, with mail that no server has. */
function before() {
  const data = mkdtempSync(path.join(tmpdir(), 'outlookout-locked-')); made.push(data); const s = new MailStore(path.join(data, 'Mail')), folder = s.createFolder(s.localId(), null, 'Old job').id;
  for (let n = 0; n < 40; n++) { const id = s.insert(s.localId(), folder, { remoteId: null, messageId: `<${n}@example.com>`, subject: `Zanzibar ${n}`, from: { name: 'Quentin', address: 'quentin@example.com' }, to: [], received: Date.now() - n * 60_000, size: 900, isRead: true, flag: 0, hasAttachments: false }); s.saveBodies([{ id, raw: Buffer.from(`From: quentin@example.com\r\nSubject: Zanzibar ${n}\r\n\r\nHello ${n}`) }]); }
  s.close(); return data;
}
const open = async (data: string) => { const { app, page } = await launch({ demo: false, data }); return { app, page }; };
const mail = async (page: Page) => (await call<{ name: string; total: number }[]>(page, 'folders.list')).find(f => f.name === 'Old job')?.total;
const status = (page: Page) => call<KeyStatus>(page, 'key.status');
/** As if it had been locked by another computer. */
const lose = (data: string) => { for (const f of files(path.join(data, 'Mail')).filter(f => path.basename(f) === 'key.json')) writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), locked: Buffer.from('v10 from somewhere else entirely, and long enough').toString('base64'), spare: undefined })); };
const title = (page: Page) => page.getByRole('heading', { name: 'Your mail is locked' });
const answers = (app: ElectronApplication) => app.evaluate(({ dialog }) => { dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as never; });

test('a mailbox from before is encrypted at the second start, and stays the same for whoever uses it', async () => {
  const data = before(), dir = path.join(data, 'Mail'); let { app, page } = await open(data); await until(async () => await mail(page) === 40);
  assert.equal((await status(page)).state, 'next'); assert.ok(existsSync(path.join(dir, 'key.json'))); await app.close(); assert.ok(legible(dir).length);
  ({ app, page } = await open(data)); await until(async () => (await status(page)).state === 'on'); assert.equal(await mail(page), 40); assert.deepEqual(legible(dir), []);
  const key = await call<string>(page, 'key.show'); for (const f of files(data)) assert.ok(!readFileSync(f).includes(key), f);
  // Nobody else has these messages, so the person is asked to keep the key.
  const bar = page.getByText('Save your recovery key.'); await bar.waitFor(); await page.keyboard.press('Escape'); await page.getByRole('button', { name: 'Show recovery key' }).click();
  await page.locator('.recovery-key').getByText(key.slice(0, 4)).first().waitFor(); const file = path.join(data, 'kept.txt'); await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as never; }, file);
  await page.getByRole('button', { name: 'Save to a file…' }).click(); await until(async () => existsSync(file)); assert.ok(readFileSync(file, 'utf8').includes(key)); await bar.waitFor({ state: 'detached' }); assert.ok((await status(page)).kept); await app.close(); assert.deepEqual(legible(dir), []);
});

test('mail that this computer can\'t open waits for the recovery key, and nothing happens to it meanwhile', async () => {
  const data = before(), dir = path.join(data, 'Mail'); let { app, page } = await open(data); await until(async () => await mail(page) === 40); const key = await call<string>(page, 'key.show'); await app.close();
  ({ app, page } = await open(data)); await until(async () => (await status(page)).state === 'on'); await app.close(); lose(data); const now = () => files(dir).map(f => [f, readFileSync(f).toString('base64')]), was = now();
  ({ app, page } = await open(data)); await title(page).waitFor(); const field = page.getByLabel('Or enter your recovery key'), go = page.getByRole('button', { name: 'Open my mail' });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'colorful', 'the chosen look is locked too, so this is the usual one');
  await field.fill('ABCD-EFGH'); await go.click(); await page.getByText('36 letters and digits, and this has 8').waitFor();
  await field.fill(key.replace(/^./, c => c === '7' ? '8' : '7')); await go.click(); await page.getByText('typing mistake').waitFor(); assert.deepEqual(now(), was);
  // Trying again is a new start of the whole app: a Mac doesn't ask the same program twice.
  await app.evaluate(({ app }) => { const g = globalThis as { again?: number }, quit = app.quit; app.quit = () => { g.again = 1; app.quit = quit; }; }); await page.getByRole('button', { name: 'Try again' }).click(); await until(() => app.evaluate(() => (globalThis as { again?: number }).again === 1));
  await field.fill(` ${key.toLowerCase().replace(/-/g, ' ')} `); await go.click(); await title(page).waitFor({ state: 'detached' }); await until(async () => await mail(page) === 40); await app.close().catch(() => {});
  ({ app, page } = await open(data)); await until(async () => await mail(page) === 40); assert.equal(await title(page).count(), 0, 'and from then on by itself'); await app.close();
});

test('without the recovery key there is a way to begin again, and the locked mail is kept and opens next to it', async () => {
  const data = before(), dir = path.join(data, 'Mail'); let { app, page } = await open(data); await until(async () => await mail(page) === 40); const key = await call<string>(page, 'key.show'); await app.close(); ({ app, page } = await open(data)); await until(async () => (await status(page)).state === 'on'); await app.close(); lose(data);
  ({ app, page } = await open(data)); await title(page).waitFor(); await answers(app); await page.getByRole('button', { name: 'I don’t have the recovery key' }).click(); await page.getByRole('button', { name: 'Start with an empty mailbox…' }).click();
  await page.locator('.mw-main-window').waitFor(); assert.equal(await mail(page), undefined); assert.equal((await status(page)).state, 'on'); const old = readdirSync(dir).find(f => f.startsWith('locked-'))!; assert.ok(existsSync(path.join(dir, old, 'index.db'))); assert.ok(existsSync(path.join(dir, old, 'content/0001.db')) || readdirSync(path.join(dir, old, 'content')).length > 0);
  await app.close(); ({ app, page } = await open(data)); await page.locator('.mw-main-window').waitFor();
  // As docs/RECOVERY.md says: a copy of it in another folder, while the new mailbox is open.
  const data2 = mkdtempSync(path.join(tmpdir(), 'outlookout-locked-')); made.push(data2); cpSync(path.join(dir, old), path.join(data2, 'Mail'), { recursive: true }); const two = await open(data2);
  await two.page.getByLabel('Or enter your recovery key').fill(key); await two.page.getByRole('button', { name: 'Open my mail' }).click(); await until(async () => await mail(two.page) === 40); assert.equal(await mail(page), undefined); await two.app.close(); await app.close();
});

test('on Windows the mail opens even when the app has lost its note of how its safe is opened', { skip: process.platform !== 'win32' && 'only Windows has one' }, async () => {
  const data = before(); let { app, page } = await open(data); await until(async () => await mail(page) === 40); await app.close(); ({ app, page } = await open(data)); await until(async () => (await status(page)).state === 'on'); await app.close();
  const kept = JSON.parse(readFileSync(path.join(data, 'Mail/key.json'), 'utf8')) as { spare?: string; locked: string }; assert.ok(kept.spare, 'the note is kept with the key'); rmSync(path.join(data, 'Window/Local State'));
  for (const start of ['first', 'second']) { ({ app, page } = await open(data)); await until(async () => await mail(page) === 40); assert.equal(await title(page).count(), 0, start); await app.close(); }
  assert.notEqual((JSON.parse(readFileSync(path.join(data, 'Mail/key.json'), 'utf8')) as { locked: string }).locked, kept.locked, 'and it is locked again with the new one');
});
