import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import { launch } from './app.ts';

// Who a message goes to: only ever somebody who was typed in full, or seen and chosen. The answers to look-ups are given here, and their order and timing too.
let app: ElectronApplication, page: Page;
const problems: string[] = [];
interface P { name: string; address: string; title?: string }
/** near: the contacts and recent addresses, far: the directory, both by the start of what is asked. waits are in milliseconds. partly: not every directory could be reached. held: the directory answers only after `letGo`, however slow the computer is. */
interface World { near: Record<string, P[]>; far: Record<string, P[]>; nearWait?: number; farWait?: Record<string, number>; partly?: boolean; held?: boolean; sent: { to: P[]; cc: P[] }[]; asked: string[] }
const world = (w: Partial<World> = {}) => app.evaluate((_, w) => { (globalThis as { world?: World }).world = { near: {}, far: {}, ...w, sent: [], asked: [] }; }, w);
const letGo = (held = false) => app.evaluate((_, held) => { (globalThis as unknown as { world: World }).world.held = held; }, held);
const read = <K extends keyof World>(k: K) => app.evaluate((_, k) => (globalThis as unknown as { world: World }).world[k], k) as Promise<World[K]>;
const sent = async () => (await read('sent')).map(m => [...m.to, ...m.cc].map(a => a.address.split('@')[0]!).join(' '));
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const p = (name: string, user = name.toLowerCase().replace(/[^a-z]+/g, '.')): P => ({ name, address: `${user}@contoso.com` });

before(async () => {
  ({ app, page } = await launch()); page.on('pageerror', e => problems.push(e.message));
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor(); await call('settings.set', { animations: false });
  await app.evaluate(({ ipcMain }) => {
    type Handler = (e: unknown, method: string, args: unknown[]) => unknown;
    const g = globalThis as unknown as { world: World }, real = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers.get('call')!, rest = (ms = 0) => new Promise(r => setTimeout(r, ms));
    const of = (all: Record<string, P[]>, q: string) => all[Object.keys(all).filter(k => q.toLowerCase().startsWith(k)).sort((a, b) => b.length - a.length)[0] ?? ''] ?? [];
    g.world = { near: {}, far: {}, sent: [], asked: [] };
    ipcMain.removeHandler('call');
    ipcMain.handle('call', async (e, method: string, args: unknown[]) => {
      const w = g.world, q = String(args[0]);
      if (method === 'host.confirm') return true;
      if (method === 'contacts.suggest') { await rest(w.nearWait); return of(w.near, q); }
      if (method === 'directory.search') { w.asked.push(q); await rest(w.farWait?.[q] ?? w.farWait?.['*'] ?? 10); while (w.held) await rest(10); return { people: of(w.far, q).map(p => ({ accountId: 'x', id: p.address, title: '', department: '', office: '', company: '', phones: [], ...p })), complete: !w.partly }; }
      if (method === 'host.compose' && (args[0] as { to?: P[] }).to) { w.sent.push({ to: (args[0] as { to: P[] }).to, cc: [] }); return null; }
      if (method === 'events.save') { w.sent.push({ to: (args[0] as { attendees: P[] }).attendees, cc: [] }); throw new Error('Kept for the test.'); }
      if (method === 'compose.send') { const d = await real(e, 'compose.load', [args[0]]) as { to: P[]; cc: P[] }; w.sent.push({ to: d.to, cc: d.cc }); throw new Error('Kept for the test.'); }
      return real(e, method, args);
    });
  });
});
beforeEach(() => world());
afterEach(async () => { for (let i = 0; i < 4 && await page.getByRole('dialog').count(); i++) await page.keyboard.press('Escape'); assert.deepEqual(problems, []); });
after(async () => { await app?.close(); });

/** A new message, written by hand; what is left of it is thrown away afterwards. */
async function message(fn: (o: { w: Page; to: ReturnType<Page['locator']>; rows: ReturnType<Page['locator']>; chips: () => Promise<string[]>; send: () => Promise<void>; notice: ReturnType<Page['locator']>; on: () => Promise<string> }) => Promise<void>) {
  const [w] = await Promise.all([app.waitForEvent('window'), call('host.compose', { mode: 'new' })]); w.on('pageerror', e => problems.push(e.message)); await w.locator('.cw-page').waitFor();
  const rows = w.locator('.cw-suggest [role=option]');
  await w.locator('input').last().waitFor(); await w.getByRole('textbox', { name: 'Subject' }).fill('Salaries');
  try {
    await fn({ w, to: w.getByRole('combobox', { name: 'To' }), rows, notice: w.locator('.cw-notice.bad'), chips: () => w.locator('.cw-token').evaluateAll(all => all.map(e => e.getAttribute('title')!)),
      send: () => w.getByRole('button', { name: 'Send', exact: true }).click(), on: async () => (await w.locator('.cw-suggest [aria-selected=true] b').allInnerTexts()).join() });
  } finally { await call('compose.discard', Number(new URL(w.url()).searchParams.get('id'))); await w.close(); }
}
const dialog = () => page.getByRole('dialog');
async function book() {
  await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'Mail' }).click(); await page.getByRole('button', { name: 'Address Book' }).click();
  await dialog().getByRole('combobox', { name: 'Address book', exact: true }).selectOption({ label: 'Global Address List – harrowfinch.example' });
  return { search: dialog().getByLabel('Search the Global Address List'), rows: dialog().locator('.names [role=option]'), write: dialog().getByRole('button', { name: 'New email' }) };
}
async function meeting() {
  await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'Calendar' }).click(); await page.getByRole('button', { name: 'New Meeting' }).first().click();
  return { invite: dialog().getByLabel('Invite'), rows: dialog().locator('.popup.options [role=option]'), on: async () => (await dialog().locator('.popup.options [aria-selected=true] bdi').allInnerTexts()).join(), told: dialog().locator('.field-error').first(),
    tokens: () => dialog().locator('.token').evaluateAll(all => all.map(e => e.getAttribute('title')!)), close: async () => { await dialog().getByRole('button', { name: 'Close' }).first().click(); await dialog().waitFor({ state: 'detached' }); } };
}

test('a comma, a semicolon or an address in somebody\'s name adds nobody else', async () => {
  const hans = p('Müller, Hans (Sales, EMEA)', 'hans'), room = p('boss@fabrikam.example; Room 4', 'room4'), all = [hans, room, p('Adair, Jordan', 'jordan')];
  await world({ near: { 'm': [p('Eva Müller', 'eva')], 'emea': [p('Emea Team', 'emea')] }, far: { '': all } });
  await message(async ({ w, to, chips, send, notice }) => {
    await to.fill('kim@contoso.com'); await w.getByRole('button', { name: 'To…' }).click(); const d = w.getByRole('dialog');
    await d.getByRole('combobox', { name: 'Address book', exact: true }).selectOption({ index: 1 });
    for (const a of all) { await d.locator('.names [role=option]', { hasText: a.name }).click(); await d.getByRole('button', { name: 'To →' }).click(); }
    await d.getByRole('button', { name: 'OK' }).click(); await d.waitFor({ state: 'detached' });
    assert.deepEqual(await chips(), ['kim@contoso.com', ...all.map(a => `${a.name} <${a.address}>`)]);
    // Opened to be edited, and left as it is.
    for (const [i, a] of all.entries()) { await w.locator('.cw-token').nth(1).dblclick(); await until('it to be text', async () => (await to.inputValue()).includes(a.address)); if (i) await to.press('Enter'); else await to.press('Tab'); await until('four people', async () => (await chips()).length === 4); }
    assert.deepEqual((await chips()).slice(1), all.map(a => `${a.name} <${a.address}>`));
    await send(); await notice.getByText('Kept for the test').waitFor(); assert.deepEqual(await sent(), ['kim hans room4 jordan']);
  });
  const { invite, tokens, close } = await meeting(); await invite.fill('"Müller, Hans (Sales, EMEA)" <hans@contoso.com>'); await invite.press('Enter'); await invite.fill('Adair, Jordan <jordan@contoso.com>'); await invite.press('Enter');
  assert.deepEqual(await tokens(), [`${hans.name} <${hans.address}>`, 'Adair, Jordan <jordan@contoso.com>']); await close();
});

test('whoever is highlighted stays so when others come and go in the list', async () => {
  const people = { near: { jo: [p('Joan Ark'), p('Jordan Adair'), p('Joel Kim')] }, far: { zoe: [p('Joan Ark')] }, farWait: { zoe: 1500 } };
  await world(people);
  await message(async ({ to, rows, on, chips }) => {
    await to.fill('zoe'); await to.press('Enter'); await to.pressSequentially('jo'); await rows.nth(2).waitFor(); await to.press('ArrowDown'); assert.equal(await on(), 'Jordan Adair');
    await until('the earlier name', async () => /^Joan Ark/.test((await chips())[0]!)); await until('her row to go', async () => (await rows.count()) === 2); assert.equal(await on(), 'Jordan Adair'); await to.press('Enter');
    assert.deepEqual((await chips()).map(c => c.split(' <')[0]), ['Joan Ark', 'Jordan Adair']);
  });
  // Nobody moved the highlight: when that person goes, it doesn't pass to the next one.
  await world(people);
  await message(async ({ to, rows, on, chips }) => {
    await to.fill('zoe'); await to.press('Enter'); await to.pressSequentially('jo'); await rows.nth(2).waitFor(); assert.equal(await on(), 'Joan Ark'); await until('her row to go', async () => (await rows.count()) === 2); assert.equal(await on(), '');
    await to.press('Enter'); await until('a question', async () => /^Several people match “jo”/.test((await chips())[1] ?? ''));
  });
  await world(people); const { invite, rows, on, tokens, close } = await meeting();
  await invite.fill('zoe'); await invite.press('Enter'); await invite.pressSequentially('jo'); await rows.nth(2).waitFor(); await invite.press('ArrowDown'); assert.equal(await on(), 'Jordan Adair');
  await until('the earlier name', async () => /^Joan Ark/.test((await tokens())[0]!)); await page.waitForTimeout(300); assert.equal(await on(), 'Jordan Adair'); await invite.press('Enter'); assert.match((await tokens())[1]!, /^Jordan Adair </); await close();
  // Contacts that take longer than the directory still come first, and before anybody can be chosen.
  await world({ near: { jo: [p('Joan Contact')] }, far: { jo: [p('Jonah Petrakis'), p('Jordan Adair')] }, nearWait: 700 });
  await message(async ({ w, to, rows, on, chips }) => {
    await to.pressSequentially('jo'); await w.waitForTimeout(450); assert.equal(await rows.count(), 0); await to.press('ArrowDown'); await rows.nth(2).waitFor(); assert.equal(await on(), 'Joan Contact');
    await to.press('ArrowDown'); assert.equal(await on(), 'Jonah Petrakis'); await to.press('Enter'); assert.match((await chips())[0]!, /^Jonah Petrakis </);
  });
});

test('people from the directory keep their places while more is typed', async () => {
  await world({ far: { da: [p('Dana Whitlock'), p('Dave Moss'), p('Danae Okoro')], dan: [p('Danae Okoro'), p('Daniela Ruiz'), p('Dana Whitlock')] } });
  await message(async ({ to, rows }) => {
    const names = async () => (await rows.locator('b').allInnerTexts()).join();
    await to.pressSequentially('da'); await rows.nth(2).waitFor(); await to.pressSequentially('n'); await until('the next answer', async () => (await names()).includes('Daniela')); assert.equal(await names(), 'Dana Whitlock,Danae Okoro,Daniela Ruiz');
  });
});

test('Enter never takes somebody from the list for what was typed before', async () => {
  const people = { near: { jo: [p('John Contact')], jonah: [] }, far: { jonah: [p('Jonah Petrakis')] }, nearWait: 300 };
  await world(people);
  await message(async ({ to, rows, chips }) => {
    await to.pressSequentially('jo'); await rows.first().waitFor(); await to.pressSequentially('nah'); await to.press('Enter'); await until('Jonah', async () => /^Jonah Petrakis </.test((await chips())[0] ?? '')); assert.equal((await chips()).length, 1);
  });
  await world(people); const { invite, rows, tokens, close } = await meeting();
  await invite.pressSequentially('jo'); await rows.first().waitFor(); await invite.pressSequentially('nah'); await invite.press('Enter'); await until('Jonah', async () => /^Jonah Petrakis </.test((await tokens())[0] ?? '')); await close();
  // In the address book the arrow keys wait for the answer as well.
  await world({ far: { '': [p('Adam First'), p('Bea Second'), p('Kit Lambourne')], kit: [p('Kit Lambourne')] }, farWait: { kit: 900 } }); const b = await book(); await b.rows.nth(2).waitFor();
  await b.search.focus(); await b.search.pressSequentially('kit'); await b.search.press('ArrowDown'); await b.search.press('Enter'); assert.equal(await dialog().locator('.names [aria-selected=true]').count(), 0);
  // Somebody clicked meanwhile who isn't in the answer: nobody is chosen then, and nothing says otherwise.
  await b.rows.nth(1).click(); assert.ok(await b.write.isEnabled()); await until('the answer', async () => (await b.rows.count()) === 1); assert.ok(await b.write.isDisabled()); assert.deepEqual(await sent(), []);
  await b.search.press('ArrowDown'); await b.search.press('Enter'); await until('a new message', async () => (await sent()).length); assert.deepEqual(await sent(), ['kit.lambourne']);
});

test('a name written in full is that person, and somebody who only fits it is shown before anything is sent', async () => {
  await world({ near: { 'dan brown': [p('Dan Brownlee')], 'ann lee': [p('Ann Leeson')], 'kim park': [p('Kim Park'), p('Kim Parkinson')] }, far: { 'dan brown': [p('Dan Brown'), p('Dan Browning')] }, farWait: { 'Dan Brown': 900 } });
  // The directory is waited for, however long it takes, and knows somebody with exactly this name.
  await message(async ({ to, chips, send, notice }) => { await to.fill('Dan Brown'); await send(); await notice.getByText('Kept for the test').waitFor(); assert.deepEqual(await sent(), ['dan.brown']); assert.match((await chips())[0]!, /^Dan Brown </); });
  await world({ near: { 'ann lee': [p('Ann Leeson')], 'kim park': [p('Kim Park'), p('Kim Parkinson')] } });
  await message(async ({ to, chips, send, notice }) => {
    await to.fill('Ann Lee'); await send(); await notice.getByText('“Ann Lee” was filled in as Ann Leeson <ann.leeson@contoso.com>. Check that this is who you mean, then send again.').waitFor(); assert.deepEqual(await sent(), []); assert.match((await chips())[0]!, /^Ann Leeson </);
    await send(); await notice.getByText('Kept for the test').waitFor(); assert.deepEqual(await sent(), ['ann.leeson']);
  });
  // Somebody of one's own with exactly this name needs no directory.
  await world({ near: { 'kim park': [p('Kim Park'), p('Kim Parkinson')], 'park, kim': [p('Kim Park')] } });
  await message(async ({ to, send, notice }) => { await to.fill('kim  park'); await send(); await notice.getByText('Kept for the test').waitFor(); assert.deepEqual([await sent(), await read('asked')], [['kim.park'], []]); });
  await message(async ({ to, chips }) => { await to.fill('"Park, Kim"'); await to.press('Enter'); await until('Kim', async () => /^Kim Park </.test((await chips())[0] ?? '')); });
  // Filled in a while ago, for everybody to see.
  await world({ near: { ann: [p('Ann Leeson')] } });
  await message(async ({ w, to, chips, send, notice }) => { await to.fill('ann'); await to.press('Tab'); await until('Ann', async () => /^Ann Leeson </.test((await chips())[0] ?? '')); await w.waitForTimeout(1700); await send(); await notice.getByText('Kept for the test').waitFor(); assert.deepEqual(await sent(), ['ann.leeson']); });
});

test('one person who fits is no certainty when their name shows another address, or a directory couldn\'t be reached', async () => {
  await world({ far: { boss: [p('Boss (boss@fabrikam.example)', 'drop')] } });
  await message(async ({ w, to, chips, send, notice }) => {
    await to.fill('boss'); await to.press('Enter'); await w.locator('.cw-token.many').waitFor(); assert.match((await chips())[0]!, /^It isn’t certain who “boss” is/); await send(); await notice.getByText('It isn’t certain who “boss” is. Click the name to choose who you mean, then send again.').waitFor(); assert.deepEqual(await sent(), []);
  });
  await world({ far: { dana: [p('Dana Whitlock', 'dana.w')] }, partly: true });
  await message(async ({ w, to, send, notice }) => {
    await to.fill('Dana Whitlock'); await send(); await notice.getByText('It isn’t certain who “Dana Whitlock” is').waitFor(); assert.deepEqual(await sent(), []);
    await w.keyboard.press('Enter'); await w.getByRole('menuitem', { name: /dana\.w@contoso\.com/ }).click(); await w.locator('.cw-token.many').waitFor({ state: 'detached' }); await send(); await notice.getByText('Kept for the test').waitFor(); assert.deepEqual(await sent(), ['dana.w']);
  });
});

test('somebody whose name is opened again while names are being checked isn\'t left out', async () => {
  await world({ far: { 'jonah petrakis': [p('Jonah Petrakis')] }, farWait: { '*': 1200 } });
  await message(async ({ w, to, send, notice, chips }) => {
    await to.fill('Kim Park <kim@contoso.com>'); await to.press('Enter'); await to.fill('Jonah Petrakis'); await send(); await w.getByText('Checking names…').waitFor();
    await w.locator('.cw-token').first().dblclick(); await notice.getByText('You were changing who this goes to').waitFor(); assert.deepEqual(await sent(), []); assert.equal(await to.inputValue(), 'Kim Park <kim@contoso.com>');
    await send(); await notice.getByText('Kept for the test').waitFor(); assert.deepEqual([await sent(), (await chips()).length], [['jonah.petrakis kim'], 2]);
  });
});

test('a name that is moved to Cc while it is being looked up is filled in there, and who is chosen meanwhile counts', async () => {
  await world({ near: { kit: [p('Kit Moss'), p('Kit Marsh')] }, far: { jonah: [p('Jonah Petrakis')], kit: [p('Kit')] }, held: true });
  await message(async ({ w, to, chips, send, notice }) => {
    await to.fill('jonah'); await to.press('Enter'); await w.locator('.cw-token').first().click({ button: 'right' }); await w.getByRole('menuitem', { name: 'Move to Cc' }).click(); await letGo(); await until('Jonah in Cc', async () => /^Jonah Petrakis </.test((await chips())[0]!));
    // The menu is open when the directory turns out to have somebody by exactly this name.
    await letGo(true); await to.fill('kit'); await to.press('Enter'); await w.locator('.cw-token.many').click(); await w.getByRole('menuitem', { name: /Kit Marsh/ }).waitFor(); await letGo(); await until('the other Kit', async () => (await chips()).some(c => /^Kit </.test(c)));
    await w.getByRole('menuitem', { name: /Kit Marsh/ }).click(); await until('Kit Marsh', async () => (await chips()).some(c => /^Kit Marsh </.test(c))); await w.waitForTimeout(1600); await send(); await notice.getByText('Kept for the test').waitFor(); assert.deepEqual(await sent(), ['kit.marsh jonah.petrakis']);
  });
});

test('a meeting is saved with whoever was typed last, or not at all', async () => {
  const ways = { near: { jo: [p('Jo Smith')] }, far: { 'ada byron': [p('Ada Byron')] }, farWait: { '*': 400 } };
  await world(ways); let m = await meeting(); await m.invite.pressSequentially('Ada Byron'); await page.keyboard.press('Control+Enter'); await dialog().getByText('Kept for the test').waitFor(); assert.deepEqual(await sent(), ['ada.byron']); await m.close();
  await world(ways); m = await meeting(); await m.invite.pressSequentially('jo'); await m.rows.first().waitFor(); await page.keyboard.press('Control+Enter'); await m.told.getByText('“jo” was filled in as Jo Smith <jo.smith@contoso.com>. Check that this is who you mean, then save again.').waitFor(); assert.deepEqual(await sent(), []);
  await page.keyboard.press('Control+Enter'); await dialog().getByText('Kept for the test').waitFor(); assert.deepEqual(await sent(), ['jo.smith']); await m.close();
  // Closed while names are being checked: nothing is saved after all.
  await world({ far: { ada: [p('Ada')] }, held: true }); m = await meeting(); await m.invite.pressSequentially('ada'); await page.keyboard.press('Control+Enter'); await dialog().getByRole('button', { name: 'Checking names…' }).waitFor(); await m.close(); await letGo(); await page.waitForTimeout(1000); assert.deepEqual(await sent(), []);
});

test('an address is shown to its end wherever somebody is chosen, however long it is', async () => {
  const end = '@contoso.com.accounts.and.payroll.northern-districts.example', long = (who: string) => `${who}.whitlock-abernathy.of.the.northern.districts${end}`, title = 'Acting Regional Manager, Coastal and Estuarine Surveys, Pipelines and Easements';
  const ways = { near: { da: [{ name: 'Dana Whitlock', address: long('dana') }, { name: '', address: long('dale') }] }, far: { da: [{ name: 'Damir Whitlock', address: long('damir'), title }, { name: 'Darcy Whitlock', address: long('darcy') }] } };
  /** Of each row: whose address is cut off, on whichever line it is. */
  const cut = (rows: ReturnType<Page['locator']>) => rows.evaluateAll((all, end) => all.flatMap(row => {
    const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT); let at: Node | null; while ((at = texts.nextNode()) && !at.nodeValue!.includes(end));
    if (!at) return [`no address in ${row.textContent}`];
    const range = document.createRange(); range.selectNodeContents(at); const text = range.getBoundingClientRect();
    for (let e = at.parentElement!; ; e = e.parentElement!) { const box = e.getBoundingClientRect(); if (getComputedStyle(e).overflowX !== 'visible' && (text.right > box.right + 1 || text.bottom > box.bottom + 1) || e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline') return [at.nodeValue!.split('.')[0]!]; if (e === row) return []; }
  }), end);
  await world(ways);
  await message(async ({ w, to, rows }) => {
    await to.pressSequentially('da'); await until('all four', async () => await rows.count() === 4); assert.deepEqual(await cut(rows), []);
    await world({ far: ways.far }); await to.fill('da whitlock'); await to.press('Tab'); await w.locator('.cw-token.many').click(); const both = w.getByRole('menuitem', { name: /Whitlock/ }); await both.nth(1).waitFor(); assert.deepEqual(await cut(both), []); await w.keyboard.press('Escape');
  });
  await world(ways); const m = await meeting(); await m.invite.pressSequentially('da'); await until('all four', async () => await m.rows.count() === 4); assert.deepEqual(await cut(m.rows), []); assert.ok(await m.rows.first().locator('span').first().evaluate(e => e.scrollWidth <= e.clientWidth + 1), 'the name isn\'t cut off for it'); await m.invite.fill(''); await m.close();
  const b = await book(); await b.search.fill('da'); await until('both', async () => await b.rows.count() === 2); assert.deepEqual(await cut(b.rows), []);
});
