import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import type { Contact, Draft } from '../../src/shared/types.ts';
import { launch } from './app.ts';

// Looking people up in the organisation's directory, wherever people are typed or looked at. The sample company has a few that aren't in the contacts.
// Who a message then goes to is in recipients.test.ts.
/** Microsoft seldom tells more than names and addresses. This is what it looks like where it does. */
const MORE: Record<string, { title: string; department: string; office: string; phone: string }> = Object.fromEntries(([
  ['adelaide', 'Accounts and Payroll', 'Office', 'Corrigal, upstairs', '(02) 5550 0141'], ['jonah', 'Hydrographic Surveyor', 'Field', 'Port Merrin', '0491 575 789'], ['priya', 'Survey Manager', 'Operations', 'Corrigal, upstairs', '0491 570 158'],
  ['kit', 'Field Technician', 'Field', 'Corrigal, the shed', '0491 576 398'], ['kit.lambourne', 'Contracts Lawyer', 'Office', 'Port Merrin', '(02) 5550 0153'], ['layla', 'Remote Sensing Analyst', 'Drafting', 'Port Merrin', '0491 576 801'],
  ['zoltan', 'Acting Regional Manager, Coastal and Estuarine Surveys, Pipelines, Easements and Native Vegetation', 'Coastal Surveys and Environmental Compliance', 'Port Merrin', '0491 577 426'],
] as const).map(([who, title, department, office, phone]) => [`${who}@harrowfinch.example`, { title, department, office, phone }]));
let app: ElectronApplication, page: Page;
const problems: string[] = [];
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 60))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
/** What the engine says differently from now on: wait: how long a search takes; can: whether looking people up is allowed; offline: it finds nobody. */
interface Odd { /** Only names and addresses, as is usual. */ basic?: boolean; wait?: number; can?: 'ask' | 'no'; allowing?: boolean; asked: string[] }
const odd = (how: Omit<Odd, 'asked'> = {}) => app.evaluate((_, how) => { const g = globalThis as { odd?: Odd }; g.odd = { ...how, asked: [] }; }, how);
const asked = () => app.evaluate(() => (globalThis as { odd?: Odd }).odd!.asked);
const allow = () => app.evaluate(() => { const o = (globalThis as { odd?: Odd }).odd!; o.can = undefined; o.allowing = false; });

before(async () => {
  ({ app, page } = await launch()); page.on('pageerror', e => problems.push(e.message));
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor(); await call('settings.set', { animations: false });
  await app.evaluate(({ ipcMain }, more) => {
    type Handler = (e: unknown, method: string, args: unknown[]) => unknown;
    const g = globalThis as { odd?: Odd }; g.odd = { asked: [] };
    const real = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers.get('call')!, rest = (ms: number) => new Promise(r => setTimeout(r, ms));
    ipcMain.removeHandler('call');
    ipcMain.handle('call', async (e, method: string, args: unknown[]) => {
      const o = g.odd!; if (/^directory|^accounts\.(can|allow|cancelSignIn)/.test(method)) o.asked.push(method);
      if (method === 'host.confirm') return true; // the question would be the system's own, on the screen of whoever is working here
      if (method === 'accounts.can' && args[1] === 'directory' && o.can) return (await real(e, method, args)) === 'no' ? 'no' : o.can;
      if (method === 'accounts.allow') { o.allowing = true; while (o.allowing) await rest(20); if (o.can) throw new Error('Signing in was cancelled.'); return null; }
      if (method === 'accounts.cancelSignIn') { o.allowing = false; return null; }
      if (method.startsWith('directory.') && o.wait) await rest(o.wait);
      const r = await real(e, method, args), tell = (p: { address: string } | null) => { const m = p && !o.basic && more[p.address]; return m ? { ...p, ...m, company: 'Harrow & Finch Surveyors', phones: [{ label: m.phone.startsWith('(') ? 'Work' : 'Mobile', number: m.phone }] } : p; };
      if (method === 'directory.person') return tell(r as { address: string } | null);
      if (method === 'directory.search') { const a = r as { people: { address: string }[] }; return { ...a, people: a.people.map(tell) }; }
      return r;
    });
  }, MORE);
});
beforeEach(() => odd());
afterEach(async () => { for (let i = 0; i < 3 && await page.getByRole('dialog').count(); i++) await page.keyboard.press('Escape'); });
after(async () => { await app?.close(); });

async function write(): Promise<{ w: Page; id: number; to: ReturnType<Page['getByRole']>; options: ReturnType<Page['locator']> }> {
  const [w] = await Promise.all([app.waitForEvent('window'), call('host.compose', { mode: 'new' })]); w.on('pageerror', e => problems.push(e.message));
  await w.locator('.cw-page').waitFor();
  return { w, id: Number(new URL(w.url()).searchParams.get('id')), to: w.getByRole('combobox', { name: 'To' }), options: w.locator('.cw-suggest [role=option]') };
}
const drop = async (w: Page, id: number) => { await call('compose.discard', id); if (!w.isClosed()) await w.close(); };
const chips = (w: Page) => w.locator('.cw-token').evaluateAll(all => all.map(e => e.getAttribute('title')));
const dialog = () => page.getByRole('dialog');

test('people from the directory follow below your own, and what Enter takes stays the same', async () => {
  const { w, id, to, options } = await write();
  await odd({ wait: 600 }); await to.click(); await to.pressSequentially('la'); await options.first().waitFor();
  assert.equal(await w.locator('.cw-from').count(), 0); assert.equal(await options.first().getAttribute('aria-selected'), 'true');
  const place = await options.first().boundingBox(), own = await options.first().innerText(); assert.match(own, /Lachlan Verity/);
  await w.locator('.cw-from', { hasText: 'Global Address List' }).waitFor();
  assert.deepEqual([(await options.first().boundingBox())!.y, await options.first().innerText(), await options.first().getAttribute('aria-selected')], [place!.y, own, 'true']);
  assert.match(await options.filter({ hasText: 'Layla' }).innerText(), /Remote Sensing Analyst, Drafting\s*·\s*layla@/);
  await to.press('Enter'); assert.deepEqual((await chips(w)).map(t => /^Lachlan/.test(t!)), [true]);
  // Someone who is only in the directory is chosen with the arrow keys; one letter isn't looked up.
  await odd(); await to.pressSequentially('j'); await w.waitForTimeout(500); assert.deepEqual(await asked(), []);
  await to.pressSequentially('onah'); await options.filter({ hasText: 'Jonah Petrakis' }).waitFor(); assert.equal(await options.first().getAttribute('aria-selected'), 'false');
  await to.press('ArrowDown'); assert.equal(await options.first().getAttribute('aria-selected'), 'true'); await to.press('Enter');
  assert.match((await chips(w))[1]!, /^Jonah Petrakis <jonah@/); await drop(w, id);
});

test('a typed name becomes the one person it can be, and with two of them you choose', async () => {
  const { w, id, to } = await write();
  await to.fill('adelaide brisco'); await to.press('Enter'); await until('Adelaide', async () => /^Adelaide Brisco <adelaide@/.test((await chips(w))[0] ?? ''));
  await to.fill('Kit Lambourne'); await to.press('Tab'); await w.locator('.cw-token.many').waitFor();
  await w.getByRole('button', { name: 'Send', exact: true }).click(); await w.getByText('Several people match “Kit Lambourne”').waitFor();
  assert.ok(await w.locator('.cw-token.many').evaluate(e => e === document.activeElement));
  await w.keyboard.press('Enter'); await w.getByRole('menuitem', { name: /Field Technician/ }).waitFor(); assert.match(await w.getByRole('menuitem').first().innerText(), /kit\.lambourne@/);
  await w.getByRole('menuitem', { name: /Field Technician/ }).click(); await w.locator('.cw-token.many').waitFor({ state: 'detached' });
  assert.match((await chips(w))[1]!, /^Kit Lambourne <kit@/);
  await until('the draft', async () => (await call<Draft>('compose.load', id)).to.length === 2);
  assert.deepEqual((await call<Draft>('compose.load', id)).to.map(a => a.address.split('@')[0]), ['adelaide', 'kit']);
  // Nobody has this name: it stays what was typed, and says so.
  await to.fill('nobody at all'); await to.press('Tab'); await w.locator('.cw-token.bad').waitFor(); await drop(w, id);
});

test('an answer that comes late opens nothing in a field that was left, and nothing goes wrong once the window is closed', async () => {
  await odd({ wait: 1500 }); const { w, id, to } = await write();
  await to.fill('jonah'); await w.waitForTimeout(300); await to.press('Tab'); assert.match((await chips(w))[0]!, /^Looking for “jonah”/);
  await until('Jonah', async () => /^Jonah Petrakis </.test((await chips(w))[0]!)); assert.equal(await w.locator('.cw-suggest').count(), 0);
  // Taken away again while it's being looked up: it doesn't come back.
  await to.fill('zoltán'); await to.press('Enter'); await w.locator('.cw-token').nth(1).click(); await w.keyboard.press('Delete'); await w.waitForTimeout(2000); assert.equal((await chips(w)).length, 1);
  await to.fill('layla'); await w.waitForTimeout(300); await drop(w, id); await page.waitForTimeout(1600); assert.deepEqual(problems, []);
});

test('people are invited to a meeting, and put in a group, the same way', async () => {
  await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'Calendar' }).click(); await page.getByRole('button', { name: 'New Meeting' }).first().click();
  const invite = dialog().getByLabel('Invite'), options = dialog().getByRole('listbox', { name: 'Suggestions' }).getByRole('option'), tokens = dialog().locator('.token');
  await invite.fill('jonah'); await options.filter({ hasText: 'Hydrographic Surveyor' }).waitFor(); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter'); assert.match(await tokens.first().getAttribute('title') ?? '', /^Jonah Petrakis <jonah@/);
  await invite.fill('Kit Lambourne'); await page.keyboard.press('Enter'); await dialog().getByRole('button', { name: /2 people match/ }).click(); await page.getByRole('menuitem', { name: /Contracts Lawyer/ }).click();
  await until('the lawyer', async () => /<kit\.lambourne@/.test(await tokens.nth(1).getAttribute('title') ?? ''));
  await dialog().getByRole('button', { name: 'Close' }).first().click(); await dialog().waitFor({ state: 'detached' });
  // Saving right after typing waits for who is meant.
  await odd({ wait: 700 }); await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'People' }).click(); await page.getByRole('button', { name: 'New Group' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Coast'); await page.locator('.tokens input').fill('jonah petrakis'); await page.keyboard.press('Enter'); await page.getByRole('button', { name: /^Save/ }).first().click();
  await until('the group', async () => (await call<{ name: string; members: { address: string }[] }[]>('groups.list')).some(g => g.name === 'Coast' && /^jonah@/.test(g.members[0]?.address ?? '')));
});

test('the address book shows everyone at the company, with what they do, and is worked with the keyboard', async () => {
  await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'Mail' }).click(); await page.getByRole('button', { name: 'Address Book' }).click();
  const book = dialog().getByRole('combobox', { name: 'Address book', exact: true }), rows = dialog().locator('.names [role=option]');
  await rows.first().waitFor(); await book.selectOption({ label: 'Global Address List – harrowfinch.example' });
  await rows.filter({ hasText: 'Adelaide Brisco' }).waitFor(); assert.deepEqual((await dialog().locator('.names-head span').allInnerTexts()).filter(Boolean), ['Name', 'Title', 'Department', 'Office', 'Phone', 'Email']);
  const search = dialog().getByLabel('Search the Global Address List');
  // Nothing but names and addresses, as is usual: then there are no empty columns.
  await odd({ basic: true }); await search.fill('kit'); await until('two columns', async () => (await dialog().locator('.names-head span').allInnerTexts()).filter(Boolean).join() === 'Name,Email'); await odd();
  await search.fill('zolt'); await until('one row', async () => (await rows.count()) === 1);
  // A very long title stays within the window.
  const [r, d] = [(await rows.first().boundingBox())!, (await dialog().boundingBox())!]; assert.ok(r.height < 60 && r.x + r.width <= d.x + d.width, JSON.stringify([r, d]));
  await search.focus(); await search.press('ArrowDown'); assert.equal(await rows.first().getAttribute('aria-selected'), 'true');
  await dialog().getByRole('button', { name: 'Add to contacts' }).click(); await dialog().getByText('Zoltán Kerekes is in your contacts now.').waitFor();
  const [c] = await call<Contact[]>('contacts.list', 'zoltan@'); assert.match(c!.title, /^Acting Regional Manager/); assert.match(c!.notes, /Department: Coastal Surveys.*\nOffice: Port Merrin/); assert.equal(c!.phones.length, 1);
  await dialog().getByRole('button', { name: 'Add to contacts' }).click(); await dialog().getByText('was there already').waitFor(); assert.equal((await call<Contact[]>('contacts.list', 'zoltan@')).length, 1);
  await search.fill('nobody here'); await dialog().getByText('Nobody matches “nobody here”.').waitFor();
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await dialog().waitFor({ state: 'detached' }); // the first one clears the search
  // It opens again where it was, also to choose people for a message.
  const { w, id } = await write(); await w.getByRole('button', { name: 'To…' }).click(); await w.getByLabel('Search the Global Address List').fill('layla'); await w.locator('.names [role=option]', { hasText: 'Layla' }).dblclick();
  await w.getByRole('dialog').getByRole('button', { name: 'OK' }).click(); assert.match((await chips(w))[0]!, /<layla@/); await drop(w, id);
});

test('where it has to be allowed first, the address book says why, can be called off, and goes on by itself', async () => {
  await odd({ can: 'ask' }); await page.getByRole('button', { name: 'Address Book' }).click(); const ask = dialog().getByRole('button', { name: 'Ask for permission' });
  await dialog().getByText('Look up people at harrowfinch.example').waitFor(); assert.equal(await dialog().locator('.names [role=option]').count(), 0); assert.ok(!(await asked()).includes('directory.search'));
  await ask.focus(); await page.keyboard.press('Enter'); await dialog().getByText('Carry on in your browser').waitFor(); await until('Cancel to be next', () => dialog().getByRole('button', { name: 'Cancel' }).evaluate(e => e === document.activeElement)); await page.keyboard.press('Enter');
  await ask.waitFor(); await until('it to be called off', async () => (await asked()).includes('accounts.cancelSignIn')); assert.equal(await dialog().getByRole('alert').count(), 0);
  await ask.click(); await dialog().getByText('Carry on in your browser').waitFor(); await allow(); await dialog().locator('.names [role=option]', { hasText: 'Adelaide Brisco' }).waitFor();
  assert.ok(await dialog().getByLabel('Search the Global Address List').evaluate(e => e === document.activeElement));
  // Closed while the browser is asking: the question is taken back.
  await page.keyboard.press('Escape'); await odd({ can: 'ask' }); await page.getByRole('button', { name: 'Address Book' }).click(); await ask.click(); await page.keyboard.press('Escape'); await dialog().waitFor({ state: 'detached' });
  await until('it to be taken back', async () => (await asked()).includes('accounts.cancelSignIn'));
});

test('the card of a sender says what they do and where', async () => {
  await odd({ wait: 500 }); await page.locator('.mw-row', { hasText: 'Priya Nandakumar-Lowe' }).first().click(); const who = page.locator('.mw-msg-from .mw-person', { hasText: 'Priya' }); await who.click();
  const first = page.getByRole('menuitem').first(), place = async () => first.boundingBox(); await first.waitFor(); const was = await place();
  const about = page.locator('.about-person'); await about.getByText('Survey Manager').waitFor(); assert.match(await about.innerText(), /Operations\s*Office:\s*Corrigal, upstairs\s*0491 570 158\s*Mobile/);
  assert.deepEqual(await place(), was); assert.ok(await first.evaluate(e => e === document.activeElement)); await page.keyboard.press('Escape');
});

test('People finds those at the company below your contacts, and adds them', async () => {
  await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'People' }).click(); const search = page.getByLabel('Search people');
  await search.fill('adelaide'); const row = page.getByRole('option', { name: /Adelaide Brisco/ }); await row.waitFor(); await row.click();
  const card = page.locator('.people-card'); await card.getByText('Corrigal, upstairs').waitFor(); await card.getByText('Global Address List – harrowfinch.example').waitFor(); assert.ok(await page.locator('.ribbon').getByRole('button', { name: 'Edit' }).isDisabled());
  await card.getByRole('button', { name: 'Add to contacts' }).click(); await page.getByText('Adelaide Brisco is in your contacts now.').waitFor(); await card.getByRole('button', { name: 'Edit' }).waitFor();
  assert.equal(await page.getByRole('option', { name: /Adelaide Brisco/ }).count(), 1); assert.equal((await call<Contact[]>('contacts.list', 'adelaide@'))[0]!.title, 'Accounts and Payroll');
  await search.fill(''); assert.deepEqual(problems, []);
});
