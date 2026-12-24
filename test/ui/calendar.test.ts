import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright-core';
import type { Account, CalendarEvent, EventInput, MessageDetail, MessageRow, Reminder } from '../../src/shared/types.ts';
import { Look, sampleKey } from '../support/mailbox.ts';
import { launch } from './app.ts';

const MIN = 60_000, DAY = 864e5, key = process.platform === 'darwin' ? 'Meta' : 'Control', data = mkdtempSync(path.join(tmpdir(), 'outlookout-cal-'));
let app: ElectronApplication, page: Page, home: string;
const problems: string[] = [];
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as string, a as unknown[]), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const module = async (name: 'Mail' | 'Calendar' | 'People' | 'Tasks') => { await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name }).click(); if (name !== 'Mail') await page.locator(`.mod.${name.toLowerCase()}`).waitFor(); };
const chip = (text: string) => page.locator('.calendar-main [data-event]:not(.floating)', { hasText: text });
const all = async (subject: string, days = 60) => (await call<CalendarEvent[]>('events.range', Date.now() - 30 * DAY, Date.now() + days * DAY)).filter(e => e.subject === subject);
const focused = () => page.evaluate(() => { const e = document.activeElement as HTMLElement; return e === document.body ? 'nothing' : e.dataset.event ? `event ${e.querySelector('b')!.textContent}` : e.hasAttribute('data-cell') ? 'grid' : e.getAttribute('aria-label') ?? e.className; });
const event = (subject: string, start: number, more: Partial<EventInput> = {}): EventInput => ({ accountId: home, subject, location: '', notes: '', start, end: start + 30 * MIN, allDay: false, showAs: 'busy', category: '', reminderMinutes: null, attendees: [], ...more });
/** Monday at nine, some weeks from now. */
const monday = (weeks: number, hour = 9) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - (d.getDay() + 6) % 7 + weeks * 7, hour).getTime(); };

async function start() {
  ({ app, page } = await launch({ data, args: ['--reminders=1'] }));
  page.setDefaultTimeout(60_000);
  page.on('pageerror', e => problems.push(e.message));
  page.on('console', m => { if (m.type() === 'error') problems.push(m.text()); });
  // System questions answer yes.
  await app.evaluate(({ ipcMain }) => {
    type Handler = (e: unknown, method: string, args: unknown[]) => unknown;
    const real = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers.get('call')!;
    ipcMain.removeHandler('call');
    const g = globalThis as { off?: boolean };
    ipcMain.handle('call', async (e, method: string, args: unknown[]) => {
      if (method === 'host.confirm') return true;
      const r = await real(e, method, args) as MessageDetail | null;
      return g.off && method === 'messages.get' && r?.invite ? { ...r, invite: { ...r.invite, since: 'cancelled' } } : r;
    });
  });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(1440, 900));
  await page.locator('.ribbon').first().waitFor();
  home = (await call<Account[]>('accounts.list'))[0]!.id;
}
before(async () => {
  // The sample mailbox has appointments today, and near their time their reminders would come up in the middle of a test.
  const first = await launch({ data }); await first.page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 }); await first.app.close();
  const db = new Look(path.join(data, 'Mail/index.db'), sampleKey(path.join(data, 'Mail'))); db.exec('UPDATE events SET reminder=NULL; UPDATE messages SET remind_at=NULL'); db.close();
  await start();
});
after(async () => { await app?.close().catch(() => {}); rmSync(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });
beforeEach(async () => { await page.keyboard.press('Escape'); });

test('what changed while another module was open is there when the calendar opens', async () => {
  await module('Calendar'); await page.locator('.cal-views').getByRole('radio', { name: 'Work Week', exact: true }).click(); await chip('Crew meeting').first().waitFor();
  await module('Mail');
  const e = await call<CalendarEvent>('events.save', event('Made elsewhere', monday(0, 17)));
  await module('Calendar'); await until('the new event', () => chip('Made elsewhere').count());
  await call('events.delete', e.id); await until('its end, with the calendar open', async () => !await chip('Made elsewhere').count());
});

test('a repeating appointment: made in the window, then one date, those that follow, and all of it changed', async () => {
  await module('Calendar'); await page.locator('.cal-views').getByRole('radio', { name: 'Work Week', exact: true }).click();
  await page.keyboard.press(`${key}+n`); const form = page.locator('.event-dialog'); await form.waitFor();
  await form.getByLabel('Title', { exact: true }).fill('Check the levels');
  const first = monday(3), shown = await page.evaluate(t => new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(t), first);
  await form.getByRole('textbox', { name: 'Start date' }).fill(new Date(first).toLocaleDateString('en-CA')); await form.getByRole('textbox', { name: 'Start date' }).press('Enter');
  await until('the date', async () => await form.getByRole('textbox', { name: 'Start date' }).inputValue() === shown);
  const time = form.getByRole('combobox', { name: 'Start time' }); await time.fill('9:00'); await time.press('Tab');
  await form.getByLabel('Repeat', { exact: true }).selectOption('week');
  assert.equal(await form.locator('.ed-days [aria-pressed=true]').count(), 1);
  await form.locator('.ed-days').getByRole('button').nth(3).click(); // the fourth day of the week shown, so two days in all
  await form.getByLabel('Ends', { exact: true }).selectOption('count'); await form.getByLabel('Number of times').fill('8');
  await form.getByRole('button', { name: 'Save & Close' }).click(); await form.waitFor({ state: 'detached' });
  assert.equal((await all('Check the levels', 120)).length, 8);

  // Go there, and move one date with the keyboard: the others stay.
  await page.keyboard.press(`${key}+e`); await page.keyboard.type('levels'); await chip('Check the levels').waitFor();
  assert.equal(await chip('Check the levels').count(), 1, 'a series is found once');
  await until('the results for all of the word', async () => await page.locator('.search-day').count() === 1);
  await page.locator('.search-day').click(); await page.locator('.cal-views').getByRole('radio', { name: 'Work Week', exact: true }).click();
  await chip('Check the levels').first().focus(); await page.keyboard.press('Alt+ArrowDown');
  await until('the move', async () => (await all('Check the levels', 120)).filter(e => new Date(e.start).getMinutes() === 15).length === 1);

  const ask = page.locator('.ask');
  await chip('Check the levels').nth(1).dblclick(); await ask.getByRole('button', { name: 'Just this one' }).click(); await form.waitFor();
  assert.equal(await form.getByLabel('Repeat', { exact: true }).count(), 0);
  await form.getByLabel('Location').fill('North side'); await form.getByRole('button', { name: 'Save & Close' }).click(); await form.waitFor({ state: 'detached' });
  await until('one place', async () => (await all('Check the levels', 120)).filter(e => e.location).length === 1);

  await chip('Check the levels').first().dblclick(); await ask.getByRole('button', { name: 'The entire series' }).click(); await form.getByText('2 of its dates were changed').waitFor();
  await form.getByLabel('Title', { exact: true }).fill('Check all levels'); await form.getByRole('button', { name: 'Save & Close' }).click(); await form.waitFor({ state: 'detached' });
  const after = await all('Check all levels', 120); assert.equal(after.length, 8);
  assert.deepEqual([after.filter(e => e.location).length, after.filter(e => new Date(e.start).getMinutes() === 15).length], [1, 1], 'a new title leaves changed dates alone');

  await page.getByRole('button', { name: 'Forward one week' }).click(); await chip('Check all levels').first().waitFor();
  await chip('Check all levels').first().focus(); await page.keyboard.press('Delete');
  await ask.getByRole('button', { name: 'This and all following' }).click(); await until('the rest', async () => (await all('Check all levels', 120)).length === 2);
  assert.notEqual(await focused(), 'nothing');
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).last().click(); await until('the undo', async () => (await all('Check all levels', 120)).length === 8);
  await chip('Check all levels').first().focus(); await page.keyboard.press('Delete');
  await ask.getByRole('button', { name: 'The entire series' }).click(); await until('the end of it', async () => !(await all('Check all levels', 120)).length);
});

test('after a delete the keyboard goes to the next event, or to the grid', async () => {
  const at = monday(12) + DAY; for (const [i, s] of ['First of two', 'Second of two'].entries()) await call('events.save', event(s, at + i * 60 * MIN));
  await page.locator('.cal-title button').click(); const popup = page.locator('.date-popup'); await popup.waitFor(); await page.keyboard.press('Escape');
  await page.keyboard.press(`${key}+e`); await page.keyboard.type('of two'); await page.keyboard.press('Enter');
  // Straight after typing, so what is on screen is still from before.
  await until('the results', async () => await focused() !== 'Search the calendar'); assert.equal(await focused(), 'event First of two');
  await page.keyboard.press('Delete'); await until('the delete', async () => !(await all('First of two', 120)).length); await until('the focus', async () => await focused() === 'event Second of two');
  await page.locator('.search-day').first().click(); await chip('Second of two').focus(); await page.keyboard.press('Delete');
  await until('the grid', async () => await focused() === 'grid');
});

test('the calendar has its own search, and Ctrl+E stays in it', async () => {
  await call('events.save', event('Quarterly review', monday(20), { notes: 'Bring the blue folder', location: 'Upper hall' }));
  const box = page.getByLabel('Search the calendar', { exact: true }); await page.keyboard.press(`${key}+e`);
  assert.ok(await box.evaluate(e => e === document.activeElement)); await page.locator('.mod.calendar').waitFor();
  for (const words of ['blue folder', 'UPPER quarterly']) { await box.fill(words); await until(words, async () => await chip('').count() === 1 && await chip('Quarterly review').count()); }
  const resize = (w: number, h: number) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(w!, h!), [w, h]);
  await resize(820, 520); await until('the small window', () => page.evaluate(() => innerWidth === 820));
  assert.deepEqual(await page.locator('.cal-title').evaluate(e => [...e.querySelectorAll<HTMLElement>('span, button')].filter(x => x.offsetParent && (x.scrollWidth > x.clientWidth || x.offsetHeight > 30)).map(x => x.textContent)), [], 'nothing is cut off in the smallest window');
  await resize(1440, 900);
  await box.fill('nothing like this'); await page.getByText('Nothing found').waitFor();
  await box.press('Escape'); await page.locator('.time-grid').waitFor(); assert.equal(await box.inputValue(), ''); await until('the grid', async () => await focused() === 'grid');
  await module('Mail'); assert.equal(await box.count(), 0);
});

test('the keyboard goes along when the module changes', async () => {
  await page.locator('.mw-list-scroll').focus(); await page.keyboard.press(`${key}+2`); await page.locator('.mod.calendar').waitFor(); await until('the calendar', async () => await focused() === 'grid');
  await page.keyboard.press(`${key}+3`); await until('the contacts', async () => await focused() === 'Contacts');
  await page.keyboard.press(`${key}+4`); await until('a task', () => page.evaluate(() => document.activeElement!.matches('.task')));
});

test('an invitation keeps its answer, has one entry, and can be answered again from the calendar', async () => {
  let id = 0; for (const m of await call<MessageRow[]>('messages.page', { folder: 'inboxes', filter: 'all', sort: 'date', desc: true }, 0, 100)) if ((await call<MessageDetail | null>('messages.get', m.id))?.invite) { id = m.id; break; }
  const { subject } = (await call<MessageDetail>('messages.get', id)).invite!, invite = page.locator('.mw-invite'), pressed = (name: string) => invite.getByRole('button', { name, pressed: true });
  await call('host.showItem', 'message', id); await invite.waitFor();
  assert.equal(await invite.locator('[aria-pressed=true]').count(), 0);
  await invite.getByRole('button', { name: 'Accept' }).click(); await invite.getByText('You accepted this.').waitFor(); await pressed('Accept').waitFor();
  await invite.getByRole('button', { name: 'Tentative' }).click(); await invite.getByText('You accepted this tentatively.').waitFor();
  assert.deepEqual((await all(subject)).map(e => [e.response, e.showAs]), [['tentative', 'tentative']]);

  await invite.getByRole('button', { name: 'Open calendar' }).click(); await chip(subject).first().click();
  const peek = page.locator('.peek'); await peek.getByText('You accepted this tentatively.').waitFor(); await peek.getByRole('button', { name: 'Accept' }).click(); await peek.getByText('You accepted this.').waitFor();
  await peek.getByRole('button', { name: 'Edit' }).click(); await page.locator('.event-dialog').getByRole('button', { name: 'Decline' }).click();
  await until('it to go', async () => !(await all(subject)).length); await page.locator('.event-dialog').waitFor({ state: 'detached' }); await until('the focus', async () => await focused() !== 'nothing');
  await module('Mail'); await invite.getByText('You declined this.').waitFor();
  await invite.getByRole('button', { name: 'Accept' }).click(); await until('it to come back', async () => (await all(subject)).length === 1);

  await app.evaluate(() => { (globalThis as { off?: boolean }).off = true; });
  await call('events.save', event('Something else', monday(5))); // news of any change brings the message up to date
  await invite.getByText('has since been cancelled').waitFor(); assert.equal(await invite.locator('[aria-pressed]').count(), 0);
  await invite.getByRole('button', { name: 'Remove from calendar' }).click(); await until('the removal', async () => !(await all(subject)).length);
  await app.evaluate(() => { (globalThis as { off?: boolean }).off = false; });
});

test('reminders wait in a window, quietly, until they are dealt with, also over a restart', async () => {
  const now = Math.floor(Date.now() / MIN) * MIN, due = () => call<Reminder[]>('reminders.list').then(all => all.map(r => r.subject));
  await page.locator('.mw-list-scroll').focus();
  const [w] = await Promise.all([app.waitForEvent('window'), (async () => {
    await call('events.save', event('Pour the slab', now - 20 * MIN, { reminderMinutes: 15, end: now + 60 * MIN }));
    await call('events.save', event('Ring the quarry', now + 60 * MIN, { reminderMinutes: 60, location: 'By phone' })); await call('events.save', event('Lock the shed', now + 8 * MIN, { reminderMinutes: 15 }));
  })()]);
  const rows = w.locator('.rem-row'); await until('all three', async () => await rows.count() === 3);
  assert.equal(await page.evaluate(() => document.activeElement!.className), 'mw-list-scroll', 'the keyboard stays where it was');
  assert.deepEqual(await rows.locator('b').allTextContents(), ['Pour the slab', 'Lock the shed', 'Ring the quarry']); assert.match(await rows.nth(1).textContent() ?? '', /in \d minutes/); assert.match(await rows.first().textContent() ?? '', /2\d minutes ago/);
  assert.equal(await w.title(), '3 reminders');

  await w.getByRole('listbox').focus(); await w.keyboard.press('ArrowDown'); await w.getByLabel('Remind me again').selectOption({ label: 'in 1 hour' }); await w.getByRole('button', { name: 'Snooze' }).click();
  await until('the snooze', async () => await rows.count() === 2); assert.deepEqual(await due(), ['Pour the slab', 'Ring the quarry']);
  await rows.first().click(); await w.getByRole('button', { name: 'Open', exact: true }).click(); await page.locator('.event-dialog').getByText('Pour the slab').waitFor(); await page.keyboard.press('Escape');
  assert.equal(await rows.count(), 2, 'opening it is not dealing with it');
  await w.getByRole('listbox').focus(); await w.keyboard.press('Home'); await w.keyboard.press('Delete'); await until('the dismissal', async () => await rows.count() === 1);

  await app.close(); await start();
  await until('the window after a restart', async () => app.windows().some(x => x.url().includes('view=reminders')));
  const again = app.windows().find(x => x.url().includes('view=reminders'))!; await again.locator('.rem-row').first().waitFor();
  assert.deepEqual(await again.locator('.rem-row b').allTextContents(), ['Ring the quarry'], 'what was snoozed or dismissed stays away');
  await Promise.all([again.waitForEvent('close'), again.getByRole('button', { name: 'Dismiss all' }).click().catch(() => {})]);
  assert.deepEqual(await due(), []);
  await module('Calendar'); await page.getByRole('tab', { name: 'View' }).click();
  const [empty] = await Promise.all([app.waitForEvent('window'), page.locator('.ribbon').getByRole('button', { name: 'Reminders' }).click()]); await empty.getByText('Nothing to be reminded of right now.').waitFor(); await empty.close();
});

test('a reminder on flagged mail comes up in the same window, and opens the message', async () => {
  const inbox = (await call<{ id: number; role: string | null }[]>('folders.list')).find(f => f.role === 'inbox')!.id, id = (await call<number[]>('messages.ids', { folder: inbox, filter: 'all', sort: 'date', desc: true }, 0, 3))[2]!, m = (await call<MessageDetail>('messages.get', id));
  const [w] = await Promise.all([app.waitForEvent('window'), call('messages.setFlag', [id], 1, { remindAt: Date.now() - MIN })]);
  await w.locator('.rem-row').getByText(m.subject, { exact: true }).waitFor(); assert.equal(await w.locator('.rem-row').count(), 1);
  await w.getByRole('button', { name: 'Open', exact: true }).click(); await page.locator('.mw-reading').getByText(m.subject, { exact: true }).first().waitFor();
  await Promise.all([w.waitForEvent('close'), call('messages.setFlag', [id], 2)]); assert.deepEqual(await call('reminders.list'), []);
});

test('nothing went wrong along the way', () => { assert.deepEqual(problems, []); });
