import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ElectronApplication, Locator, Page } from 'playwright-core';
import { SKINS, THEMES } from '../../src/shared/themes.ts';
import type { CalendarEvent, Contact, ContactGroup, Task } from '../../src/shared/types.ts';
import { launch, slowly } from './app.ts';

let app: ElectronApplication, page: Page;
const problems: string[] = [];
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as string, a as unknown[]), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const module = async (name: 'Calendar' | 'People' | 'Tasks') => { await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name }).click(); await page.locator(`.mod.${name.toLowerCase()}`).waitFor(); };
const view = (name: string) => page.locator('.cal-views').getByRole('radio', { name, exact: true }).click();
const size = (width: number, height: number) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(w!, h!), [width, height]);
const chip = (text: string) => page.locator('[data-event]:not(.floating)', { hasText: text });
const cell = (day: number, minute: number) => page.locator('.tg-slot').nth(minute / 30).locator('[data-cell]').nth(day);
const point = async (l: Locator, fx = .5, fy = .5) => { await l.scrollIntoViewIfNeeded(); const r = (await l.boundingBox())!; return [r.x + r.width * fx, r.y + r.height * fy] as const; };
async function drag(from: readonly [number, number], to: readonly [number, number]) { await page.mouse.move(...from); await page.mouse.down(); await page.mouse.move(...to, { steps: 6 }); await page.mouse.up(); }
const found = async (subject: string) => (await call<CalendarEvent[]>('events.range', Date.now() - 400 * 864e5, Date.now() + 400 * 864e5)).find(e => e.subject === subject);
const clock = (t: number) => { const d = new Date(t); return `${d.getDay()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
/** Press keys faster than the screen redraws, which is what ordinary typing is on a slow computer. None may get lost. */
const quickly = (...keys: string[]) => page.evaluate(async keys => {
  for (const k of keys) {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k.split('+').at(-1)!, altKey: k.includes('Alt+'), shiftKey: k.includes('Shift+'), bubbles: true, cancelable: true }));
    for (let i = 0; i < 20; i++) await null;
  }
}, keys);
/** Ten weeks on there is nothing in the sample calendar, so nothing gets in the way. The working day goes to the middle, whatever time it is now: dragging near an edge scrolls. */
const tenWeeksOn = async () => {
  await page.getByRole('button', { name: 'Forward one week' }).evaluate(async el => { for (let i = 0; i < 10; i++) { (el as HTMLElement).click(); await new Promise(r => setTimeout(r)); } });
  await cell(0, 690).evaluate(el => el.scrollIntoView({ block: 'center' }));
};
/** Make one engine call fail, or stop it failing. */
const fail = (method: string | null) => app.evaluate((_e, m) => { (globalThis as { failing?: string | null }).failing = m; }, method);
/** Answer the system's questions with yes or no, and tell what was asked since the last time. */
const answer = (yes: boolean) => app.evaluate((_e, yes) => { const g = globalThis as { refuse?: boolean; asked?: string[] }, asked = g.asked ?? []; g.refuse = !yes; g.asked = []; return asked; }, yes);

before(async () => {
  ({ app, page } = await launch());
  page.setDefaultTimeout(60_000);
  page.on('pageerror', e => problems.push(e.message));
  page.on('console', m => { if (m.type() === 'error') problems.push(m.text()); });
  // Stand between the window and the engine: some calls can be told to fail, and system questions answer yes.
  await app.evaluate(({ ipcMain }) => {
    type Handler = (e: unknown, method: string, args: unknown[]) => unknown;
    const real = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers.get('call')!;
    ipcMain.removeHandler('call');
    const g = globalThis as { failing?: string; refuse?: boolean; asked?: string[]; microsoft?: boolean };
    ipcMain.handle('call', async (e, method: string, args: unknown[]) => {
      if (g.failing === method) throw new Error('The server said no.');
      if (method === 'host.confirm') { (g.asked ??= []).push((args[0] as { message: string }).message); return !g.refuse; }
      const r = await real(e, method, args);
      return method === 'accounts.list' && g.microsoft ? (r as object[]).map((a, i) => i ? a : { ...a, kind: 'graph' }) : r;
    });
  });
  await size(1440, 900);
  await page.locator('.ribbon').first().waitFor();
});
after(async () => { await app?.close(); });
beforeEach(async () => { await fail(null); });

test('Ctrl+N makes what the open module is for', async () => {
  const key = process.platform === 'darwin' ? 'Meta+n' : 'Control+n';
  await module('Tasks'); await page.keyboard.press(key); await until('the box for a new task', () => page.locator('.mod.tasks input:focus').count());
  await page.keyboard.press('Escape'); await module('Calendar'); await page.keyboard.press(key); const form = page.getByRole('dialog'); await form.waitFor();
  await page.keyboard.press('Escape'); await form.waitFor({ state: 'detached' });
});

test('calendar: add by typing, move, resize and delete, all kept by the engine', async () => {
  await module('Calendar'); await view('Work Week');
  await tenWeeksOn();
  await drag(await point(cell(0, 600)), await point(cell(0, 660)));
  await page.keyboard.type('Survey the bridge'); await page.keyboard.press('Enter');
  await until('the new event', () => found('Survey the bridge'));
  let e = (await found('Survey the bridge'))!;
  assert.deepEqual([clock(e.start), clock(e.end)], ['1 10:00', '1 11:30']);

  const [x, y] = await point(chip('Survey'), .5, .4), day = (await cell(0, 600).boundingBox())!.width;
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + day * 2, y + 48, { steps: 6 });
  // What is under the pointer has to be there, solid and still, for as long as the button is down.
  const [from, held] = [(await chip('Survey').boundingBox())!, (await page.locator('.chip.floating').boundingBox())!];
  assert.ok(Math.abs(held.x - from.x - day * 2) < 3 && Math.abs(held.y - from.y - 48) < 3, `the preview is ${held.x - from.x}, ${held.y - from.y} away`);
  assert.deepEqual(await page.locator('.chip.floating').evaluate(el => [Number(getComputedStyle(el).opacity) > .8, el.getAnimations().length]), [true, 0]);
  await page.mouse.up();
  await until('the move', async () => clock((await found('Survey the bridge'))!.start) === '3 11:00');
  await drag(await point(chip('Survey'), .5, .98), await point(cell(2, 780), .5, .98));
  await until('the resize', async () => clock((await found('Survey the bridge'))!.end) === '3 13:30');

  await chip('Survey').focus();
  await page.keyboard.press('Alt+ArrowLeft'); await page.keyboard.press('Alt+ArrowUp'); await page.keyboard.press('Alt+Shift+ArrowUp');
  await until('the keyboard move', async () => { e = (await found('Survey the bridge'))!; return clock(e.start) === '2 10:45' && clock(e.end) === '2 13:00'; });
  assert.ok(await chip('Survey').evaluate(el => el === document.activeElement), 'the moved event keeps the focus');
  await quickly('Alt+ArrowRight', 'Alt+ArrowDown', 'Alt+ArrowRight', 'Alt+Shift+ArrowDown');
  await until('all four quick keys', async () => { e = (await found('Survey the bridge'))!; return clock(e.start) === '4 11:00' && clock(e.end) === '4 13:30'; });
  await quickly('Alt+Shift+ArrowUp', 'Alt+ArrowLeft', 'Alt+ArrowUp', 'Alt+ArrowLeft');
  await until('the way back', async () => { e = (await found('Survey the bridge'))!; return clock(e.start) === '2 10:45' && clock(e.end) === '2 13:00'; });

  await page.keyboard.press('Delete');
  await until('the delete', async () => !await found('Survey the bridge'));
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).last().click();
  await until('the undo', () => found('Survey the bridge'));
});

test('calendar: a move the engine refuses goes back where it was and says why', async () => {
  const c = chip('Survey'); await c.evaluate(el => el.scrollIntoView({ block: 'center' })); // dragging near an edge scrolls
  const was = (await c.boundingBox())!;
  await fail('events.save');
  await drag([was.x + 40, was.y + 20], [was.x + 40, was.y + 92]);
  await page.getByText('The server said no.').waitFor();
  assert.equal(Math.round((await c.boundingBox())!.y), Math.round(was.y));
  assert.equal(clock((await found('Survey the bridge'))!.start), '2 10:45');
});

test('calendar: the appointment window checks its times and saves people', async () => {
  await chip('Survey').click();
  await page.locator('.peek').getByRole('button', { name: 'Edit' }).click();
  const dialog = page.locator('.event-dialog'), end = dialog.getByRole('combobox', { name: 'End time' });
  await end.fill('9am'); await end.press('Tab');
  await dialog.getByRole('button', { name: /^Save/ }).click();
  await dialog.getByText('The end is before the start').waitFor();
  await end.fill('1.45 pm'); await end.press('Tab');
  await dialog.getByLabel('Invite').fill('pri'); await dialog.getByRole('listbox', { name: 'Suggestions' }).getByRole('option').first().waitFor(); await page.keyboard.press('Enter');
  assert.equal(await dialog.locator('.token').count(), 1);
  await dialog.getByRole('button', { name: /^Save/ }).click();
  await dialog.waitFor({ state: 'detached' });
  const e = (await found('Survey the bridge'))!;
  assert.equal(clock(e.end), '2 13:45'); assert.equal(e.attendees.length, 1); assert.equal(e.isMeeting, true);
});

test('calendar: a meeting that Microsoft 365 would tell people about only moves after asking', async () => {
  await app.evaluate(() => { (globalThis as { microsoft?: boolean }).microsoft = true; });
  const at = (await found('Survey the bridge'))!.start;
  await page.reload(); await page.locator('.ribbon').first().waitFor(); await module('Calendar'); await view('Work Week');
  await tenWeeksOn();
  await answer(false);
  const by = async (y: number) => { const p = await point(chip('Survey'), .5, .4); await drag(p, [p[0], p[1] + y]); };
  await by(48);
  await until('the question', async () => (await app.evaluate(() => (globalThis as { asked?: string[] }).asked!.length)) === 1);
  assert.deepEqual(await answer(true), ['Change the time of “Survey the bridge”?']);
  assert.equal((await found('Survey the bridge'))!.start, at, 'no means it stays');
  await by(48); await until('the move', async () => (await found('Survey the bridge'))!.start === at + 36e5);
  await chip('Survey').focus();
  for (let i = 3; i >= 0; i--) { await page.keyboard.press('Alt+ArrowUp'); await until('a quarter hour back', async () => (await found('Survey the bridge'))!.start === at + i * 9e5); }
  assert.equal((await answer(true)).length, 5);
  await app.evaluate(() => { (globalThis as { microsoft?: boolean }).microsoft = false; });
  await page.reload(); await page.locator('.ribbon').first().waitFor(); await module('Calendar'); await view('Work Week');
  await tenWeeksOn();
  await cell(0, 480).click();
});

test('calendar: every view shows the event, and the month grid moves it by day', async () => {
  for (const v of ['Week', 'Month', 'Agenda']) { await view(v); await chip('Survey').first().waitFor(); }
  await view('Month');
  const from = await point(chip('Survey').first()), week = (await page.locator('.mg-day').first().boundingBox())!.width;
  await drag(from, [from[0] + week * 2, from[1]]);
  await until('the month move', async () => clock((await found('Survey the bridge'))!.start) === '4 10:45');
  await view('Day'); assert.equal(await page.locator('.tg-head').count(), 1);
});

test('people: add, find, edit and delete', async () => {
  await module('People');
  await page.locator('.people-search').getByRole('button', { name: 'New contact' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Quentin Ashby');
  await page.getByLabel('Email 1', { exact: true }).fill('not an address');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('This isn’t an email address').waitFor();
  await page.getByLabel('Email 1', { exact: true }).fill('quentin@ashby.example');
  await page.getByLabel('Phone 1', { exact: true }).fill('0491 570 006');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('.person h1', { hasText: 'Quentin Ashby' }).waitFor();
  await page.getByLabel('Search people').fill('570006');
  await until('the search', async () => await page.locator('.contact-row').count() === 1);
  await page.locator('.contacts').focus(); await page.keyboard.press('Delete');
  await until('the delete', async () => !(await call<Contact[]>('contacts.list')).some(c => c.name === 'Quentin Ashby'));
  await page.getByText('No one found').waitFor();
  await page.getByRole('button', { name: 'Clear search' }).click();
});

test('people: a group is made, changed, written to, deleted and brought back', async () => {
  await module('People'); const groups = async () => (await call<ContactGroup[]>('groups.list')).filter(g => g.name.startsWith('Survey')), form = page.locator('.person-form');
  await page.locator('.ribbon').getByRole('button', { name: 'New Group' }).click();
  await page.keyboard.press('ControlOrMeta+s'); await form.getByText('Give the group a name').waitFor(); await form.getByText('Add at least one person').waitFor();
  await form.locator('[name=name]').fill('Survey team'); const who = form.getByRole('combobox', { name: 'People' });
  await who.fill('tobias'); await page.getByRole('option', { name: /Tobias/ }).first().waitFor(); await page.keyboard.press('Enter');
  await who.fill('nobody'); await page.keyboard.press('ControlOrMeta+s'); await form.getByText('“nobody” isn’t an email address').waitFor(); assert.deepEqual(await groups(), []);
  await form.getByRole('button', { name: 'Remove nobody' }).click(); await who.fill('ana@example.com'); // what is still in the box counts too
  await page.keyboard.press('ControlOrMeta+s'); await page.locator('.person h1', { hasText: 'Survey team' }).waitFor();
  assert.deepEqual((await groups())[0]!.members.map(m => m.address), [(await call<Contact[]>('contacts.list', 'tobias'))[0]!.emails[0], 'ana@example.com']);
  const row = page.locator('.contact-row', { hasText: 'Survey team' }); await row.getByText('2 people').waitFor(); assert.equal(await row.getAttribute('aria-selected'), 'true');

  await page.getByRole('button', { name: 'Edit', exact: true }).last().click(); await form.getByRole('button', { name: 'Remove ana@example.com' }).click();
  await page.keyboard.press('Escape'); await page.locator('.person h1', { hasText: 'Survey team' }).waitFor(); assert.equal((await groups())[0]!.members.length, 2, 'given up');
  await page.getByRole('button', { name: 'Edit', exact: true }).last().click(); await form.locator('[name=name]').fill('Office'); await page.keyboard.press('ControlOrMeta+s'); await form.getByText(/already a group called “Office”/).waitFor();
  await form.locator('[name=name]').fill('Survey crew'); await form.getByRole('button', { name: 'Save' }).click(); await page.locator('.person h1', { hasText: 'Survey crew' }).waitFor();

  await page.locator('.mod-nav', { hasText: 'Groups' }).click(); await page.getByLabel('Search people').fill('ana@example.com'); await until('the search', async () => (await page.locator('.contact-row b').allInnerTexts()).join() === 'Survey crew');
  const [w] = await Promise.all([app.waitForEvent('window'), page.locator('.person').getByRole('button', { name: 'Email' }).click()]); await w.locator('.cw-token').nth(1).waitFor(); assert.equal(await w.locator('.cw-token').count(), 2); await w.close({ runBeforeUnload: false });
  await page.locator('.contacts').focus(); await page.keyboard.press('Delete'); await until('the delete', async () => !(await groups()).length);
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).last().click(); await until('the group to be back', async () => (await groups())[0]?.members.length === 2); await page.locator('.person h1', { hasText: 'Survey crew' }).waitFor();
  await call('groups.delete', (await groups())[0]!.id); await page.getByLabel('Search people').fill(''); await page.locator('.mod-nav', { hasText: 'All contacts' }).click(); await row.waitFor({ state: 'detached' });
});

test('what is changed before the engine has saved it is changed all the same', async () => {
  await slowly(app, 250);
  try {
    await module('Tasks'); await page.getByLabel('Type a new task').fill('Order the ladder'); await page.keyboard.press('Enter');
    const row = page.locator('.task', { hasText: 'Order the ladder' }), mine = async () => (await call<Task[]>('tasks.list')).filter(t => t.subject === 'Order the ladder');
    await row.locator('.due').click(); await page.getByRole('menuitem', { name: 'Tomorrow' }).click(); assert.match((await row.locator('.due').textContent())!, /Tomorrow/, 'it shows at once');
    await until('the due date', async () => { const all = await mine(); return all.length === 1 && all[0]!.due; }); assert.equal(await row.count(), 1);
    await page.getByLabel('Type a new task').fill('Return the ladder'); await page.keyboard.press('Enter');
    const other = page.locator('.task', { hasText: 'Return the ladder' }); await other.focus(); await page.keyboard.press('Delete'); await other.waitFor({ state: 'detached' });
    await page.locator('.toast', { hasText: 'Return the ladder' }).waitFor(); assert.ok(!(await call<Task[]>('tasks.list')).some(t => t.subject === 'Return the ladder')); assert.equal(await other.count(), 0);
    // Its details stay open, with the focus and the typing where they are, when it is saved halfway.
    await slowly(app, 700); await page.getByLabel('Type a new task').fill('Clean the ladder'); await page.keyboard.press('Enter'); await page.locator('.task', { hasText: 'Clean the ladder' }).click();
    await page.locator('.detail-notes textarea').click(); await page.keyboard.type('With warm water and a brush, not with the hose', { delay: 40 });
    assert.equal(await page.locator('.detail-notes textarea').inputValue(), 'With warm water and a brush, not with the hose'); await slowly(app, 50);
    await until('the notes', async () => (await call<Task[]>('tasks.list')).find(t => t.subject === 'Clean the ladder')?.notes === 'With warm water and a brush, not with the hose'); assert.equal(await page.locator('.task[aria-selected="true"]', { hasText: 'Clean the ladder' }).count(), 1);
    await call('tasks.delete', (await call<Task[]>('tasks.list')).find(t => t.subject === 'Clean the ladder')!.id);
    await call('tasks.delete', (await mine())[0]!.id); await row.waitFor({ state: 'detached' });
  } finally { await slowly(app); }
});

test('an event that is still being saved does not push aside what was opened or chosen since', async () => {
  await module('Calendar'); await view('Work Week'); await tenWeeksOn(); await cell(0, 600).click(); await slowly(app, 900);
  try {
    await page.keyboard.type('Lunch with Bea'); await page.keyboard.press('Enter'); await chip('Lunch with Bea').dblclick();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+n' : 'Control+n'); const form = page.locator('.event-dialog'); await form.waitFor(); await form.getByLabel('Title', { exact: true }).fill('Budget');
    await until('it to be saved', () => found('Lunch with Bea')); await page.waitForTimeout(300); assert.equal(await form.getByLabel('Title', { exact: true }).inputValue(), 'Budget');
  } finally { await slowly(app); }
  await page.keyboard.press('Escape'); await page.locator('.event-dialog').waitFor({ state: 'detached' });
  // Opened while it is being saved, it opens as soon as it is.
  await call('events.delete', (await found('Lunch with Bea'))!.id); await chip('Lunch with Bea').waitFor({ state: 'detached' });
});

test('a form for someone new stays when the contact before it has been deleted', async () => {
  await module('People'); await call('contacts.save', { accountId: (await call<{ id: string }[]>('accounts.list'))[0]!.id, name: 'Old Surveyor', company: '', title: '', emails: ['old@example.com'], phones: [], address: '', notes: '' });
  await page.getByLabel('Search people').fill('old surveyor'); await page.locator('.contact-row', { hasText: 'Old Surveyor' }).click(); await slowly(app, 700);
  try {
    await page.locator('.contacts').focus(); await page.keyboard.press('Delete'); await page.locator('.people-search').getByRole('button', { name: 'New contact' }).click(); await page.getByLabel('Name', { exact: true }).fill('New Surveyor');
    await page.locator('.toast', { hasText: 'Old Surveyor' }).waitFor(); await page.waitForTimeout(200); assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), 'New Surveyor');
  } finally { await slowly(app); }
  await page.keyboard.press('Escape'); await page.locator('.person-form').waitFor({ state: 'detached' }); await page.getByLabel('Search people').fill('');
});

test('a half-filled contact is not lost by going to another module: it asks first, and stays when the answer is to keep editing', async () => {
  const mail = page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'Mail' });
  await module('People'); await page.locator('.people-search').getByRole('button', { name: 'New contact' }).click(); await page.getByLabel('Name', { exact: true }).fill('Half Written');
  try {
    await answer(false); await mail.click();
    await until('the question', async () => (await answer(false)).includes('Discard your changes?'));
    assert.equal(await page.locator('.mod.people').count(), 1); assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), 'Half Written');
    await answer(true); await mail.click(); await page.locator('.mod.people').waitFor({ state: 'detached' });
  } finally { await answer(true); }
  await module('People'); assert.equal(await page.locator('.person-form').count(), 0);
});

test('a group brought back twice in a row keeps its own number', async () => {
  const mine = async () => (await call<ContactGroup[]>('groups.list')).filter(g => g.name === 'Ladder people'); await module('People');
  await call('groups.save', { name: 'Ladder people', members: [{ name: '', address: 'ana@example.com' }] }); const [{ id }] = await mine() as [ContactGroup];
  const row = page.locator('.contact-row', { hasText: 'Ladder people' }), undo = page.locator('.toast', { hasText: 'Ladder people' }).getByRole('button', { name: 'Undo' }); await page.getByLabel('Search people').fill('ladder'); await row.click(); await slowly(app, 200);
  try { for (let i = 0; i < 2; i++) { await page.locator('.contacts').focus(); await page.keyboard.press('Delete'); await undo.last().click(); await row.click(); } await until('it to be back', async () => (await mine()).length); await page.waitForTimeout(1200); }
  finally { await slowly(app); }
  assert.deepEqual((await mine()).map(g => g.id), [id]); await call('groups.delete', id); await row.waitFor({ state: 'detached' }); await page.getByLabel('Search people').fill('');
});

test('tasks: add, put off, complete, and follow a flagged message', async () => {
  await module('Tasks');
  const mine = async () => (await call<Task[]>('tasks.list')).find(t => t.subject === 'Check the tripod');
  await page.getByLabel('Type a new task').fill('Check the tripod'); await page.keyboard.press('Enter');
  const row = page.locator('.task', { hasText: 'Check the tripod' });
  await row.locator('.due').click(); await page.getByRole('menuitem', { name: 'Tomorrow' }).click();
  await until('the due date', async () => (await mine())?.due === new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() + 1).getTime());
  // It is struck through at once, stays long enough to take back, and then the list closes up.
  await row.focus(); await quickly(' ');
  assert.deepEqual(await row.evaluate(el => [el.classList.contains('leaving'), getComputedStyle(el).opacity]), [true, '1']);
  await until('done', async () => (await mine())?.done);
  await row.waitFor({ state: 'detached' });

  const at = () => page.locator('.task').evaluateAll(all => all.indexOf(document.activeElement as HTMLElement));
  await page.locator('.task').first().focus(); await quickly('ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp');
  assert.equal(await at(), 2, 'every arrow key counts');

  const flagged = (await call<Task[]>('tasks.list')).find(t => t.messageId !== null)!;
  await page.locator('.mod-nav', { hasText: 'Flagged email' }).click();
  const mail = page.locator('.task', { hasText: flagged.subject }).first();
  const [w] = await Promise.all([app.waitForEvent('window'), mail.dblclick()]);
  await w.close();
  await mail.locator('.tick').click();
  await until('the flag', async () => !(await call<Task[]>('tasks.list')).some(t => t.messageId === flagged.messageId));
});

test('every theme and skin fits, from the smallest window to a large screen', async () => {
  const looks = [...THEMES.map((t, i) => [t.id, SKINS[i % 3]!.id]), ...SKINS.map(s => ['colorful', s.id])];
  for (const [width, height] of [[820, 520], [2560, 1440]] as const) {
    await size(width, height);
    for (const name of ['Calendar', 'People', 'Tasks'] as const) {
      await module(name);
      for (const [theme, skin] of looks) {
        await call('settings.set', { theme, skin });
        await until(theme!, () => page.evaluate(([t, s]) => document.documentElement.dataset.theme === t && document.documentElement.dataset.skin === s, [theme, skin]));
        const wrong = await page.evaluate(() => {
          const out: string[] = [], inside = document.querySelector('.mod')!.getBoundingClientRect();
          if (document.documentElement.scrollWidth > innerWidth) out.push('the window scrolls sideways');
          if (inside.right > innerWidth + 1 || inside.bottom > innerHeight + 1) out.push('the module runs off the window');
          for (const p of document.querySelectorAll('.mod-pane, .mod-card')) { const r = p.getBoundingClientRect(); if (r.width && (r.right > inside.right + 1 || r.width < 150 || r.height < 120)) out.push(`${p.className} is ${Math.round(r.width)}×${Math.round(r.height)}`); if (p.scrollWidth > p.clientWidth + 1) out.push(`${p.className} is cut off sideways`); }
          return out;
        });
        assert.deepEqual(wrong, [], `${name} ${theme} ${skin} ${width}×${height}`);
      }
    }
  }
});

test('nothing went wrong along the way', () => { assert.deepEqual(problems, []); });
