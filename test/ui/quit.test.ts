import type { ElectronApplication, Page } from 'playwright-core';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launch } from './app.ts';

type Unsent = { id: number; subject: string; to: string; sending: boolean; error?: string };
const call = <T,>(page: Page, method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const soon = <T,>(p: Promise<T>, what: string) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error(`Waited too long for ${what}`)), 30_000))]);

async function open(data?: string) {
  const { app, page, data: at } = await launch({ data }); page.setDefaultTimeout(30_000);
  await page.locator('.ribbon').waitFor();
  return { app, page, data: at, gone: new Promise<void>(r => app.on('close', () => r())) };
}
/** Presses Send on a message that can still be pulled back for a while. */
async function queue(page: Page, subject: string) {
  await call(page, 'settings.set', { undoSendSeconds: 300 });
  const { accountId } = (await call<{ accountId: string; role: string }[]>(page, 'folders.list')).find(f => f.role === 'outbox')!;
  const d = await call<{ id: number }>(page, 'compose.create', { mode: 'new', accountId, to: [{ name: 'Ana Example', address: 'ana@example.com' }] });
  await call(page, 'compose.save', { ...d, subject, html: '<p>Hello</p>' }); await call(page, 'compose.send', d.id);
  return d.id;
}
const quit = (app: ElectronApplication) => app.evaluate(({ app }) => { app.quit(); });
const ask = async (app: ElectronApplication) => { const [w] = await Promise.all([app.waitForEvent('window', { timeout: 30_000 }), quit(app)]); w.setDefaultTimeout(30_000); await w.getByRole('heading').waitFor(); return w; };
const press = (w: Page, name: string) => w.getByRole('button', { name, exact: true }).click();
/** Answers calls about the Outbox ourselves, for what the sample mailbox can't do. */
const pretend = (app: ElectronApplication, answers: Record<string, unknown>) => app.evaluate(({ ipcMain }, answers) => {
  const g = globalThis as { realCall?: (...a: unknown[]) => unknown }; g.realCall ??= (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers.get('call')!;
  ipcMain.removeHandler('call'); ipcMain.handle('call', (e, m: string, a: unknown[]) => m in answers ? answers[m] : g.realCall!(e, m, a));
}, answers);

test('quitting with mail that can still be pulled back asks first, and leaves it alone when told to', async () => {
  const one = await open(), id = await queue(one.page, 'Not gone yet');
  let w = await ask(one.app);
  assert.equal(await w.getByRole('heading').innerText(), '1 message hasn’t been sent yet'); await w.getByText('Not gone yet to Ana Example').waitFor();
  assert.equal(await w.evaluate(() => document.activeElement?.textContent), 'Send and quit');
  // Asking to quit again doesn't ask twice, and doesn't get past the question.
  await quit(one.app); await new Promise(r => setTimeout(r, 500)); assert.equal(one.app.windows().length, 2);
  await press(w, 'Cancel').catch(() => {}); await soon(w.isClosed() ? Promise.resolve() : w.waitForEvent('close').then(() => {}), 'the question to go');
  assert.equal((await call<Unsent[]>(one.page, 'outbox.unsent')).length, 1, 'still open, still waiting');

  w = await ask(one.app); await w.keyboard.press('Escape').catch(() => {}); await soon(w.isClosed() ? Promise.resolve() : w.waitForEvent('close').then(() => {}), 'Escape to do the same');
  w = await ask(one.app); await press(w, 'Quit without sending').catch(() => {}); await soon(one.gone, 'Outlookout to quit');
  const two = await open(one.data);
  assert.deepEqual((await call<Unsent[]>(two.page, 'outbox.unsent')).map(m => m.id), [id], 'it stayed in the Outbox');
});

test('sending first lets everything go and then quits by itself', async () => {
  const one = await open(), ids = [await queue(one.page, 'First'), await queue(one.page, 'Second')];
  const w = await ask(one.app); assert.equal(await w.getByRole('heading').innerText(), '2 messages haven’t been sent yet');
  await press(w, 'Send and quit').catch(() => {}); await soon(one.gone, 'Outlookout to quit');
  const two = await open(one.data), sent = (await call<{ id: number; role: string }[]>(two.page, 'folders.list')).filter(f => f.role === 'sent').map(f => f.id);
  for (const id of ids) assert.ok(sent.includes((await call<{ folderId: number }>(two.page, 'messages.get', id)).folderId), 'gone, and among the sent mail');
  assert.equal((await call<Unsent[]>(two.page, 'outbox.unsent')).length, 0);
});

test('a server that does not answer, or refuses, never keeps Outlookout open', async () => {
  const { app, page, gone } = await open(), id = await queue(page, 'Stuck'), stuck = { id, subject: 'Stuck', to: 'Ana Example', sending: false };
  await pretend(app, { 'outbox.unsent': [{ ...stuck, error: 'Couldn’t reach smtp.example.com.' }], 'outbox.sendNow': null });
  let w = await ask(app); await press(w, 'Send and quit');
  await w.getByRole('heading', { name: 'Sending 1 of 1…' }).or(w.getByText('Sending 1 of 1…')).first().waitFor(); await w.getByText('Couldn’t reach smtp.example.com.').waitFor(); await w.getByText('what is left stays in the Outbox').waitFor();
  await pretend(app, { 'outbox.unsent': [{ ...stuck, sending: true }], 'outbox.sendNow': null });
  await w.getByText('This is taking longer than usual.').waitFor({ timeout: 40_000 }); await w.getByText('no telling whether the message being sent will arrive').waitFor();
  await press(w, 'Don’t quit').catch(() => {}); await soon(w.isClosed() ? Promise.resolve() : w.waitForEvent('close').then(() => {}), 'the window to go'); assert.ok(!page.isClosed());

  await pretend(app, { 'outbox.unsent': [stuck], 'outbox.sendNow': null }); w = await ask(app); await press(w, 'Send and quit');
  await pretend(app, { 'outbox.unsent': [], 'messages.get': { id, subject: 'Stuck', outbox: { state: 'failed', error: 'The server refused the address ana@example.com.', sendAfter: 0 } } });
  await w.getByText('“Stuck” wasn’t sent. The server refused the address ana@example.com.').waitFor();
  await press(w, 'Quit anyway').catch(() => {}); await soon(gone, 'Outlookout to quit');
});

test('nobody is asked when nothing is waiting, or when the computer is shutting down', async () => {
  const one = await open(); let asked = 0; one.app.on('window', () => asked++);
  await quit(one.app); await soon(one.gone, 'Outlookout to quit');
  const two = await open(one.data); two.app.on('window', () => asked++); await queue(two.page, 'Later');
  await two.app.evaluate(({ app, powerMonitor }) => { powerMonitor.emit('shutdown'); app.quit(); }); await soon(two.gone, 'Outlookout to make way');
  // The question is already there when the shutdown starts.
  const three = await open(one.data); await ask(three.app); await three.app.evaluate(({ powerMonitor }) => { powerMonitor.emit('shutdown'); }); await soon(three.gone, 'Outlookout to make way');
  assert.equal(asked, 0);
});

// On a Mac, Outlookout stays open without windows.
test('closing the last window asks while it is still there', { skip: process.platform === 'darwin' }, async () => {
  const { app, page, gone } = await open(); await queue(page, 'Not gone yet');
  const close = () => app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.close(); });
  let [w] = await Promise.all([app.waitForEvent('window', { timeout: 30_000 }), close()]); await w.getByRole('heading').waitFor(); assert.ok(!page.isClosed());
  await press(w, 'Cancel').catch(() => {}); await soon(w.isClosed() ? Promise.resolve() : w.waitForEvent('close').then(() => {}), 'the question to go'); assert.ok(!page.isClosed());
  [w] = await Promise.all([app.waitForEvent('window', { timeout: 30_000 }), close()]); await press(w, 'Quit without sending').catch(() => {}); await soon(gone, 'Outlookout to quit');
});
