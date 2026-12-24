// Shared mailboxes, in the real window.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import type { Account, CalendarEvent, Contact, Draft, Folder } from '../../src/shared/types.ts';
import { launch } from './app.ts';

const SHARED = 'enquiries@harrowfinch.example', WORK = 'you@harrowfinch.example';
let app: ElectronApplication, page: Page, data: string;
const problems: string[] = [];
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const account = async (email = SHARED) => (await call<Account[]>('accounts.list')).find(a => a.email === email), folder = async (role: string, email = SHARED) => { const a = await account(email); return (await call<Folder[]>('folders.list')).find(f => f.accountId === a?.id && f.role === role)!; };
const root = (name: string) => page.locator('.mw-line.mw-top', { hasText: name }), dialog = (name: string | RegExp) => page.getByRole('dialog', { name }), toast = (text: string | RegExp) => page.locator('.toast', { hasText: text }).last();
const go = (name: string) => page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name }).click();
const settings = async () => { await page.getByRole('button', { name: 'Settings', exact: true }).click(); await dialog('Options').getByRole('tab', { name: 'Accounts' }).click(); };
const shot = async (name: string, p = page) => { if (process.env.OUTLOOKOUT_SHOTS) await p.screenshot({ path: `${process.env.OUTLOOKOUT_SHOTS}/${name}.png` }); };
const add = async () => { if (!await account()) await call('accounts.addShared', (await account(WORK))!.id, SHARED); await root('Enquiries').waitFor(); };
const close = async () => { const a = await account(); if (a) await call('accounts.remove', a.id); await root('Enquiries').waitFor({ state: 'detached' }); };
/** Answer in place of the engine from now on. "wait" never answers. That has to be kept: Electron refuses the call as soon as nothing holds on to its answer any more. */
const instead = (method: string, reply: unknown) => app.evaluate(async ({ ipcMain }, [method, reply]) => {
  type Handler = (e: unknown, method: string, args: unknown[]) => unknown; const g = globalThis as { instead?: Map<string, unknown>; asked?: string[]; kept?: unknown[] };
  if (!g.instead) { const all = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers, real = all.get('call')!; g.instead = new Map(); g.asked = []; ipcMain.removeHandler('call');
    ipcMain.handle('call', (e, m: string, args: unknown[]) => { if (m.startsWith('accounts.')) g.asked!.push(m); const r = g.instead!.get(m); return r === undefined ? real(e, m, args) : r === 'wait' ? new Promise(answer => (g.kept ??= []).push(answer)) : typeof r === 'string' && r.startsWith('error:') ? Promise.reject(new Error(r.slice(6))) : r; }); }
  if (reply === null) g.instead.delete(method as string); else g.instead.set(method as string, reply);
}, [method, reply] as const), asked = () => app.evaluate(() => (globalThis as { asked?: string[] }).asked ?? []);

before(async () => {
  ({ app, page, data } = await launch()); page.setDefaultTimeout(60_000); page.on('pageerror', e => problems.push(e.message));
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 }); await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(1440, 900));
});
after(async () => { await app?.close(); if (data) rmSync(data, { recursive: true, force: true }); });

test('opened from the folder pane, with the keyboard alone; what is wrong is said where the address is', async () => {
  await root(WORK).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Open shared mailbox…' }).click(); const d = dialog('Open a shared mailbox'), field = d.getByLabel('Address of the shared mailbox'); await field.waitFor();
  await until('the cursor to be in the address', () => field.evaluate(el => el === document.activeElement));
  await page.keyboard.type('enquiries'); await page.keyboard.press('Enter'); await d.getByText('Enter the whole address').waitFor(); await until('the address to be selected', () => field.evaluate((el: HTMLInputElement) => el === document.activeElement));
  await page.keyboard.press('End'); await page.keyboard.type('@contoso.com'); await page.keyboard.press('Enter'); await d.getByText('There’s no mailbox with that address here').waitFor(); await shot('dialog-error'); assert.equal(await account(), undefined);
  await field.fill(SHARED); await page.keyboard.press('Enter'); await d.waitFor({ state: 'detached' }); await root('Enquiries').waitFor();
  await toast('Enquiries is open').getByRole('button', { name: 'Go to it' }).click(); await page.locator('.mw-row', { hasText: 'Where does our boundary run?' }).waitFor(); await shot('open');
  assert.equal(await page.locator('.mw-line[aria-selected=true]').getAttribute('data-key'), `f:${(await folder('inbox')).id}`);
  await until('the folder pane to show where you are', () => page.locator('.mw-line[aria-selected=true]').evaluate(el => { const a = el.getBoundingClientRect(), b = el.closest('.mw-folder-tree')!.getBoundingClientRect(); return a.top >= b.top && a.bottom <= b.bottom + 1; }));
});

test('it can also be opened from File and from Options', async () => {
  await close(); await page.locator('.ribbon-tab.file').click(); await page.getByRole('tab', { name: 'Open & Export' }).click(); await page.getByRole('button', { name: /Open a shared mailbox/ }).click(); await dialog('Open a shared mailbox').getByLabel('Address of the shared mailbox').fill(SHARED); await page.keyboard.press('Enter');
  await toast('Enquiries is open').getByRole('button', { name: 'Go to it' }).click(); await page.locator('.mw-row', { hasText: 'Where does our boundary run?' }).waitFor(); await page.locator('.backstage').waitFor({ state: 'detached' });
  await settings(); const row = page.locator('.accounts li', { hasText: SHARED }); await row.getByText('Shared mailbox, opened as you@harrowfinch.example').waitFor(); assert.match(await row.innerText(), /^Enquiries\n+enquiries@harrowfinch\.example/); await shot('accounts');
  await page.getByRole('button', { name: 'Open shared mailbox…' }).click(); await dialog('Open a shared mailbox').getByLabel('Address of the shared mailbox').fill(SHARED); await page.keyboard.press('Enter'); await dialog('Open a shared mailbox').getByText('is open already').waitFor(); await page.keyboard.press('Escape');
});

test('it is not in All Inboxes or the number of unread messages, and its mail isn’t sorted by your rules', async () => {
  await close(); const all = page.locator('.mw-line[data-key="all"]'), number = () => all.locator('.mw-unread-count').innerText(), before = await number(); await add(); await root('Enquiries').click(); await root('Enquiries').click(); assert.ok((await folder('inbox')).unread > 0); assert.equal(await number(), before);
  await all.click(); await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor(); await until('the count below', async () => (await page.locator('.mw-status-bar').innerText()).includes(`Unread: ${before}`)); assert.equal(await page.locator('.mw-row', { hasText: 'Levels for a new sandpit' }).count(), 0);
  await page.locator(`[data-key="f:${(await folder('inbox')).id}"]`).click(); await page.locator('.mw-row', { hasText: 'Levels for a new sandpit' }).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Rules' }).hover(); const rule = page.getByRole('menuitem', { name: /Always move messages from/ }); await rule.waitFor(); assert.equal(await rule.getAttribute('aria-disabled'), 'true'); await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  // From in here, "Run now" is still about your own mail.
  await call('rules.save', { name: 'Levels', enabled: true, stop: false, conditions: { subject: 'levels for a new sandpit' }, actions: { flag: true } }); await page.getByRole('button', { name: 'Rules' }).first().click(); await page.getByRole('menuitem', { name: /Manage/ }).click(); const box = dialog('Rules'), where = box.getByLabel('Run now in'); await where.waitFor();
  assert.deepEqual(await where.evaluate((s: HTMLSelectElement) => [s.selectedOptions[0]!.textContent, (s.selectedOptions[0]!.parentElement as HTMLOptGroupElement).label]), ['Inbox', WORK]); await box.locator('li', { hasText: 'Levels' }).getByRole('button', { name: 'Run now' }).click(); await box.getByText('No messages in Inbox match “Levels”.').waitFor(); await page.keyboard.press('Escape'); await box.waitFor({ state: 'detached' });
});

test('an answer comes from its address, and so does something new; elsewhere it can be chosen', async () => {
  await add(); await page.locator(`[data-key="f:${(await folder('inbox')).id}"]`).click(); await page.locator('.mw-row', { hasText: 'Where does our boundary run?' }).click(); const from = async (start: () => Promise<unknown>) => { const [w] = await Promise.all([app.waitForEvent('window'), start()]), s = w.getByLabel('From', { exact: true }); await s.waitFor(); await w.locator('.cw-page').waitFor(); return { w, text: await s.evaluate((el: HTMLSelectElement) => el.selectedOptions[0]!.textContent) }; };
  const id = Number((await page.locator('.mw-row[aria-selected=true]').getAttribute('id'))!.replace(/\D/g, ''));
  const reply = await from(() => call('host.compose', { mode: 'reply', sourceId: id })); assert.equal(reply.text, `Enquiries <${SHARED}>`); await shot('reply', reply.w); await reply.w.locator('.cw-page').click(); await reply.w.keyboard.type('We can come on Tuesday.');
  await reply.w.getByRole('button', { name: 'Send', exact: true }).click(); await until('it to be sent from there', async () => (await call<{ subject: string }[]>('messages.page', { folder: (await folder('sent')).id, filter: 'all', sort: 'date', desc: true }, 0, 50)).some(m => m.subject === 'RE: Where does our boundary run?'));
  const fresh = await from(async () => { await page.bringToFront(); await page.locator('.mw-row').first().click(); await page.keyboard.press(process.platform === 'darwin' ? 'Meta+n' : 'Control+n'); }); assert.equal(fresh.text, `Enquiries <${SHARED}>`); await fresh.w.close();
  const mine = await from(() => call('host.compose', { mode: 'new' })); assert.match(mine.text!, /you@harrowfinch\.example/); await mine.w.getByLabel('From', { exact: true }).selectOption({ label: `Enquiries <${SHARED}>` }); await mine.w.close();
});

test('its calendar has a place of its own, and contacts and tasks are kept in yours', async () => {
  await add(); await go('Calendar'); const pane = page.locator('.calendar-pane'); await pane.getByText('Shared calendars').waitFor(); await pane.getByLabel('Enquiries').waitFor(); await shot('calendar');
  await call('events.save', { accountId: (await account())!.id, subject: 'Closed for stocktake', location: '', notes: '', start: new Date().setHours(9, 0, 0, 0), end: new Date().setHours(10, 0, 0, 0), allDay: false, showAs: 'busy', category: '', reminderMinutes: null, attendees: [] });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+n' : 'Control+n'); const form = page.locator('.event-dialog'); await form.waitFor(); await form.getByLabel('Calendar', { exact: true }).waitFor(); assert.equal(await form.getByLabel('Reminder').count(), 1); assert.equal(await form.getByLabel('Calendar', { exact: true }).evaluate((s: HTMLSelectElement) => s.selectedOptions[0]!.textContent), WORK);
  await form.getByLabel('Calendar', { exact: true }).selectOption({ label: 'Enquiries' }); await form.getByLabel('Reminder').waitFor({ state: 'detached' }); await form.getByLabel('Title').fill('Open day'); await form.getByRole('button', { name: /^Save/ }).click(); await form.waitFor({ state: 'detached' });
  const made = (await call<CalendarEvent[]>('events.range', Date.now() - 9e8, Date.now() + 9e8)).find(e => e.subject === 'Open day')!; assert.deepEqual([made.accountId, made.reminderMinutes], [(await account())!.id, null]);
  await go('People'); await page.locator('.people-pane').getByText(WORK).waitFor(); assert.equal(await page.locator('.people-pane').getByText('Enquiries').count(), 0); await page.getByRole('button', { name: 'New contact' }).first().click(); const keep = page.getByLabel('Keep in'); await keep.waitFor(); assert.ok(!(await keep.locator('option').allInnerTexts()).includes('Enquiries')); await page.getByRole('button', { name: 'Cancel' }).click();
  await go('Mail'); await page.locator(`[data-key="f:${(await folder('inbox')).id}"]`).click(); await page.locator('.mw-row', { hasText: 'Survey of the lower vineyard' }).click(); await page.locator('.mw-person', { hasText: 'Anselm Thackeray' }).first().click(); await page.getByRole('menuitem', { name: 'Add to contacts' }).click(); await toast('in your contacts now').waitFor();
  assert.equal((await call<Contact[]>('contacts.list', 'anselm@thackeraywines.example'))[0]!.accountId, (await account(WORK))!.id);
});

test('a calendar that can only be looked at offers nothing else', async () => {
  await add(); await instead('accounts.list', (await call<Account[]>('accounts.list')).map(a => a.email === SHARED ? { ...a, calendar: 'read' } : a)); await call('accounts.update', (await account(WORK))!.id, {}); await page.evaluate(() => window.outlookout.call('settings.set', [{}]));
  await page.reload(); await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor(); await go('Calendar'); await page.locator('.calendar-pane').getByLabel('Enquiries').waitFor(); await page.getByRole('button', { name: 'Next 7 Days' }).click();
  const e = page.locator('.chip', { hasText: 'Phone rota: Wes' }).first(); await e.click(); const peek = page.locator('.peek'); await peek.waitFor(); assert.equal(await peek.getByRole('button', { name: 'Delete' }).isDisabled(), true); await peek.getByRole('button', { name: 'Open' }).click();
  const form = page.locator('.event-dialog'); await form.getByText('You can look at the calendar of Enquiries, but not change it.').waitFor(); assert.equal(await form.getByRole('button', { name: /^Save/ }).isDisabled(), true); assert.equal(await form.getByLabel('Title').isDisabled(), true); await shot('event-read'); await page.keyboard.press('Escape'); await instead('accounts.list', null); await page.reload(); await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor();
});

test('when it can’t be opened any more, its mail is still here and the reason is said in full', async () => {
  const why = `You no longer have access to ${SHARED}. Ask your IT admin to give you Full Access to it. The mail that is already here stays, and so do your changes. ${'And so on. '.repeat(20)}`;
  await add(); await instead('accounts.list', (await call<Account[]>('accounts.list')).map(a => a.email === SHARED ? { ...a, status: { ...a.status, state: 'error', message: why } } : a)); await page.reload(); await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor();
  const said = page.locator('.mw-status-text'); await said.getByText('You no longer have access').waitFor(); assert.equal(await said.locator('span').getAttribute('title'), why); assert.ok(await said.locator('svg').evaluate(el => el.getBoundingClientRect().width === 14), 'the sign is not squeezed'); assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await root('Enquiries').locator('.mw-warn').waitFor(); await page.locator(`[data-key="f:${(await folder('inbox')).id}"]`).click(); await page.locator('.mw-row', { hasText: 'Levels for a new sandpit' }).waitFor(); await shot('lost');
  await instead('accounts.list', null); await page.reload(); await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor();
});

test('what the server wouldn’t keep is said to be only here, and closing counts it', async () => {
  await add(); await page.locator(`[data-key="f:${(await folder('inbox')).id}"]`).click(); const row = page.locator('.mw-row', { hasText: 'Levels for a new sandpit' }); await row.waitFor(); const id = Number((await row.getAttribute('id'))!.replace(/\D/g, ''));
  await instead('messages.get', { ...await call<object>('messages.get', id), onlyHere: 'Microsoft 365 doesn’t let files of 3 MB or more be kept in a shared mailbox.' }); await page.locator('.mw-row', { hasText: 'Where does our boundary run?' }).click(); await row.click();
  await page.getByText('This message couldn’t be saved on the server, so it’s only on this computer. Microsoft 365 doesn’t let files of 3 MB or more be kept in a shared mailbox.').waitFor(); await shot('only-here'); await instead('messages.get', null);
  await instead('accounts.unsaved', { mail: 1, kept: 2, changes: 1 }); await root('Enquiries').click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Close this mailbox…' }).click();
  await page.getByText('You would lose 1 message that hasn’t been sent yet, 2 drafts or messages kept only on this computer and 1 change that hasn’t reached the server yet.').waitFor(); await shot('close-counts'); await page.getByRole('button', { name: 'Cancel' }).last().click(); await instead('accounts.unsaved', null);
});

test('the permission is explained first, and every step can be left', async () => {
  await close(); await instead('accounts.can', 'ask'); await instead('accounts.allow', 'wait'); await root(WORK).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Open shared mailbox…' }).click(); await dialog('Open a shared mailbox').getByLabel('Address of the shared mailbox').fill(SHARED); await page.keyboard.press('Enter');
  const d = dialog('One more permission'); await d.getByText('Microsoft asks for your permission once more').waitFor(); await shot('permission'); await d.getByRole('button', { name: 'Sign in with Microsoft' }).click(); await d.getByText('Finish signing in in your browser').waitFor(); await d.getByRole('button', { name: 'Cancel' }).click(); assert.ok((await asked()).includes('accounts.cancelSignIn'));
  await instead('accounts.allow', 'error:Microsoft didn’t give Outlookout that permission.'); await d.getByRole('button', { name: 'Sign in with Microsoft' }).click(); await d.getByText('didn’t give Outlookout that permission').waitFor(); await d.getByRole('button', { name: 'Back' }).click();
  assert.equal(await dialog('Open a shared mailbox').getByLabel('Address of the shared mailbox').inputValue(), SHARED, 'nothing has to be typed again');
  // While it is still opening, Cancel stays here and asks for nothing more.
  await instead('accounts.can', 'yes'); await instead('accounts.addShared', 'wait'); await page.keyboard.press('Enter'); await dialog('Open a shared mailbox').getByRole('button', { name: 'Opening…' }).waitFor(); await dialog('Open a shared mailbox').getByRole('button', { name: 'Cancel' }).click(); await dialog('Open a shared mailbox').getByRole('button', { name: 'Open', exact: true }).waitFor();
  // Given: it goes on by itself.
  await instead('accounts.addShared', null); await instead('accounts.can', 'ask'); await page.keyboard.press('Enter'); await d.waitFor(); await instead('accounts.allow', true); await instead('accounts.can', null); await d.getByRole('button', { name: 'Sign in with Microsoft' }).click(); await root('Enquiries').waitFor(); await instead('accounts.allow', null);
});

test('renamed with F2, and closed from its menu; closing says that nothing in it changes, and removing your account that it closes too', async () => {
  await add(); await root('Enquiries').click(); await root('Enquiries').click(); await page.keyboard.press('F2'); const name = page.getByLabel('Mailbox name'); await name.fill('Front desk'); await page.keyboard.press('Enter'); await root('Front desk').waitFor(); assert.equal((await account())!.name, 'Front desk');
  await settings(); await page.getByRole('button', { name: `Remove ${WORK}` }).click(); await page.getByText('The shared mailbox Front desk can’t be opened without it, so it closes too.').waitFor(); await shot('remove-owner'); await page.getByRole('button', { name: 'Cancel' }).last().click(); await page.keyboard.press('Escape');
  await page.locator(`[data-key="f:${(await folder('inbox')).id}"]`).click(); await page.locator('.mw-row', { hasText: 'Levels for a new sandpit' }).waitFor(); const shut = async () => { await root('Front desk').click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Close this mailbox…' }).click(); await page.getByText('only closed on this computer').waitFor(); };
  await shut(); assert.equal(await page.getByText('You would lose').count(), 0); await page.getByRole('button', { name: 'Cancel' }).last().click(); const d = await call<Draft>('compose.create', { mode: 'new', accountId: (await account())!.id, to: [{ name: '', address: 'ann@contoso.com' }] }); await call('compose.save', { ...d, subject: 'Opening hours' }); await call('compose.send', d.id, Date.now() + 864e5);
  await shut(); await page.getByText('You would lose 1 message that hasn’t been sent yet.').waitFor(); await shot('close'); await page.getByRole('button', { name: 'Close mailbox' }).click(); await root('Front desk').waitFor({ state: 'detached' });
  await until('another folder to be shown', async () => await page.locator('.mw-line[aria-selected=true]').count() === 1 && await page.locator('.mw-row:not(.mw-skeleton)').count() > 0); assert.equal(await page.locator('.mw-row', { hasText: 'Levels for a new sandpit' }).count(), 0); assert.deepEqual(problems, []);
});
