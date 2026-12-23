import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import type { MessageDetail } from '../../src/shared/types.ts';
import { launch } from './app.ts';

// Following up: the days in the menu, where they show, and choosing one's own.
let app: ElectronApplication, page: Page, ids: number[];
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control', problems: string[] = [];
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const day = (n: number) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime(); };
const days = async (id: number) => { const m = (await call<MessageDetail | null>('messages.get', id))!; return [m.flag, m.flagStart, m.flagDue]; };
const until = async (what: string, ok: () => Promise<unknown>) => { for (const end = Date.now() + 6000; !await ok();) { if (Date.now() > end) throw new Error(`Waited too long for ${what}`); await new Promise(r => setTimeout(r, 40)); } };
const row = (i: number) => page.locator(`#m-${ids[i]}`), bar = () => page.locator('.mw-infobar', { hasText: 'Follow up.' });
async function choose(i: number, item: string) { await row(i).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Follow up' }).click(); await page.getByRole('menuitem', { name: item }).click(); }

before(async () => {
  ({ app, page } = await launch()); page.setDefaultTimeout(60_000); page.on('pageerror', e => problems.push(e.message));
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 });
  ids = await page.locator('.mw-row').evaluateAll(all => all.slice(0, 5).map(r => Number(r.id.slice(2))));
  await call('messages.setFlag', ids, 0);
});
after(async () => { await app?.close(); });

test('a day from the menu shows in the list, above the message and in Tasks', async () => {
  await choose(0, 'Tomorrow'); assert.deepEqual(await days(ids[0]!), [1, day(1), day(1)]);
  assert.equal(await row(0).locator('.mw-due').innerText(), 'Tomorrow'); assert.match((await row(0).getAttribute('aria-label'))!, /Flagged, due: Tomorrow/);
  assert.match(await bar().innerText(), /^Follow up\. Due tomorrow\./);
  await choose(0, 'No date'); assert.deepEqual(await days(ids[0]!), [1, null, null]); await row(0).locator('.mw-due').waitFor({ state: 'detached' });
  await choose(0, 'This week'); const [, start, due] = await days(ids[0]!) as [number, number, number];
  assert.ok(start >= day(0) && start <= due && due >= day(0) && due <= day(6)); if (new Date().getDay() % 6) assert.equal(new Date(due).getDay(), 5);
});

test('what is overdue is red, also in Tasks, where the day can be changed', async () => {
  await call('messages.setFlag', [ids[1]], 1, { flagStart: day(-3), flagDue: day(-2) });
  await row(1).click(); await page.mouse.move(5, 5); const late = row(1).locator('.mw-late'); await late.waitFor();
  const red = await page.evaluate(() => { const i = document.createElement('i'); i.style.color = 'var(--danger)'; document.body.append(i); const c = getComputedStyle(i).color; i.remove(); return c; });
  assert.equal(await late.evaluate(e => getComputedStyle(e).color), red); assert.match((await row(1).getAttribute('aria-label'))!, /overdue/);
  assert.match(await bar().innerText(), /This was due on/); assert.equal(await bar().locator('.mw-late').evaluate(e => getComputedStyle(e).color), red);
  await page.keyboard.press(`${MOD}+4`); const task = page.locator(`[data-task="${-ids[1]!}"]`); await task.waitFor();
  assert.match((await task.locator('xpath=ancestor::*[@role="rowgroup"]').innerText()), /^Overdue/);
  await task.locator('.due.overdue').click(); await page.getByRole('menuitem', { name: 'Tomorrow' }).click();
  await until('the new day', async () => (await days(ids[1]!))[2] === day(1)); await until('its new group', async () => /^Tomorrow/.test(await task.locator('xpath=ancestor::*[@role="rowgroup"]').innerText()));
  await page.keyboard.press(`${MOD}+1`); await until('the list', async () => await row(1).locator('.mw-due').innerText().catch(() => '') === 'Tomorrow');
});

test('own days and a reminder can be chosen, looked at again and taken off', async () => {
  await choose(2, 'Add reminder…'); const dialog = page.getByRole('dialog', { name: 'Add reminder' }), field = (name: string) => dialog.getByRole('textbox', { name });
  assert.equal(await dialog.getByRole('checkbox', { name: 'Remind me' }).isChecked(), true);
  // Typed as people here write dates.
  const typed = (n: number) => page.evaluate(t => new Date(t).toLocaleDateString(), day(n));
  await field('Due date').fill(await typed(20)); await field('Due date').press('Enter'); await field('Start date').fill(await typed(18)); await field('Start date').press('Enter');
  await dialog.getByRole('button', { name: 'OK' }).click(); await dialog.waitFor({ state: 'detached' });
  await until('the days', async () => (await days(ids[2]!))[2] === day(20)); assert.deepEqual(await days(ids[2]!), [1, day(18), day(20)]);
  const at = async () => (await call<MessageDetail>('messages.get', ids[2])).remindAt; assert.equal(new Date((await at())!).toDateString(), new Date(day(20)).toDateString());
  await until('the reminder above the message', async () => /Start by .*Due by .*Reminder: /.test(await bar().innerText().catch(() => '')));
  await choose(2, 'Custom…'); const again = page.getByRole('dialog', { name: 'Follow up' }); assert.equal(await again.getByRole('checkbox', { name: 'Remind me' }).isChecked(), true);
  await again.getByRole('checkbox', { name: 'Remind me' }).uncheck(); await again.getByRole('textbox', { name: 'Due date' }).fill(''); await again.getByRole('button', { name: 'OK' }).click();
  await until('no days', async () => (await days(ids[2]!))[2] === null); assert.deepEqual([await days(ids[2]!), await at()], [[1, null, null], null]);
  await choose(2, 'Clear flag'); assert.equal((await days(ids[2]!))[0], 0); assert.deepEqual(problems, []);
});
