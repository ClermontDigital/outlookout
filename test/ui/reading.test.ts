import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import type { Draft, Folder, MessageRow } from '../../src/shared/types.ts';
import { launch } from './app.ts';

let app: ElectronApplication, page: Page;
const problems: string[] = [], MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const row = (i: number) => page.locator(`.mw-row[data-index="${i}"]`), line = (name: string) => page.locator('.mw-line').filter({ has: page.getByText(name, { exact: true }) }).first();
const picked = () => page.locator('.mw-row.mw-sel').evaluateAll(e => e.map(x => Number((x as HTMLElement).dataset.index)));
/** What has the keyboard: the area it is in, and the thing itself. */
const at = () => page.evaluate(() => { const e = document.activeElement!; return { area: e.closest<HTMLElement>('[data-pane]')?.dataset.pane ?? null, tag: e.tagName, name: e.getAttribute('aria-label') ?? e.textContent }; });

/** Where the open message is scrolled to. The message can't be looked into from the page, so its picture on screen tells. */
const frame = () => page.frameLocator('.mw-msg-body iframe');
const textTop = () => frame().locator('body > *').first().evaluate(e => e.getBoundingClientRect().top);
/** A message with this text, kept as a draft, and shown in the reading pane. */
async function show(subject: string, html: string) {
  const drafts = (await call<Folder[]>('folders.list')).find(f => f.role === 'drafts')!, d = await call<Draft>('compose.create', { mode: 'new', accountId: drafts.accountId });
  await call('compose.save', { ...d, subject, html });
  await line('Drafts').click(); await page.locator('.mw-row', { hasText: subject }).click(); await page.locator('h1', { hasText: subject }).waitFor();
  await until('the text', () => frame().locator('body').innerText().catch(() => ''));
  return d.id;
}
/** A key as the system sends it: only then does it pass through the main process, which catches those pressed inside a message. */
const systemKey = (key: string, ...modifiers: 'shift'[]) => app.evaluate(({ BrowserWindow }, [keyCode, modifiers]) => { const c = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.webContents; for (const type of ['keyDown', 'keyUp'] as const) c.sendInputEvent({ type, keyCode, modifiers }); }, [key, modifiers] as const);

before(async () => {
  ({ app, page } = await launch()); page.setDefaultTimeout(60_000);
  page.on('pageerror', e => problems.push(e.message));
  // Looking inside a message with evaluate() leaves listeners of the test's own behind, and the sandbox refuses to run them.
  page.on('console', m => { if (m.type() === 'error' && !/^Loading the image '.*Content Security Policy|^Blocked script execution in 'outlookout:\/\/mail\//.test(m.text())) problems.push(m.text()); });
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 });
});
after(async () => { await app?.close(); });

test('the arrow keys work from the start, and again on coming back to Mail', async () => {
  assert.equal((await at()).area, 'list');
  await page.keyboard.press('ArrowDown'); assert.deepEqual(await picked(), [1]);
  await page.keyboard.press(`${MOD}+2`); await page.locator('.calendar-main').waitFor();
  await page.keyboard.press(`${MOD}+1`); await until('the list to have the keyboard', async () => (await at()).area === 'list');
  await page.keyboard.press('ArrowUp'); assert.deepEqual(await picked(), [0]);
});

test('F6 goes round every area, and Shift+F6 goes back the same way', async () => {
  const there: string[] = [], back: string[] = []; await page.locator('article.mw-reading').waitFor();
  for (let i = 0; i < 7; i++) { await page.keyboard.press('F6'); there.push((await at()).area!); }
  assert.deepEqual(there, ['reading', 'status', 'search', 'apps', 'ribbon', 'folders', 'list']);
  for (let i = 0; i < 7; i++) { await page.keyboard.press('Shift+F6'); back.push((await at()).area!); if (back.at(-1) === 'search') assert.equal((await at()).tag, 'INPUT', 'the search box itself, ready for typing'); }
  assert.deepEqual(back, ['folders', 'ribbon', 'apps', 'search', 'status', 'reading', 'list']);
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.keyboard.press('Shift+F6'); assert.equal((await at()).area, 'status', 'backwards from nowhere starts at the end');
  await page.keyboard.press(`${MOD}+4`); await page.locator('.task-list').waitFor();
  const areas = new Set<string>(); for (let i = 0; i < 8; i++) { await page.keyboard.press('F6'); areas.add(await page.evaluate(() => document.activeElement!.closest('[data-pane]')?.getAttribute('aria-label') ?? '')); }
  assert.ok(areas.has('Task lists') && areas.has('Tasks') && areas.has('Apps'), [...areas].join());
  await page.locator('.task-list input').first().focus(); await page.keyboard.press(`${MOD}+1`); await until('Mail, also from a text field', async () => page.locator('.mw-list-scroll').isVisible());
});

test('the space bar reads on: down the message, then to the next one, and back again', async () => {
  await line('All Inboxes').click(); await row(3).click();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(1200, 520));
  try {
    const long = await show('Long read', Array.from({ length: 60 }, (_, i) => `<p>Paragraph ${i + 1}</p>`).join('')), start = await textTop();
    const others = await page.locator('.mw-row').count(); assert.ok(others > 1, 'there is a next message to go on to');
    const mine = (await picked())[0]!;
    await page.keyboard.press('Space'); await until('the text to move', async () => await textTop() < start - 50); const second = await textTop();
    await page.keyboard.press('Shift+Space'); await until('the text to move back', async () => Math.abs(await textTop() - start) < 1);
    await page.keyboard.press('Space'); await until('the second page again', async () => Math.abs(await textTop() - second) < 1);
    let pages = 1; while ((await picked())[0] === mine && pages < 40) {
      const t = await textTop(); await page.keyboard.press('Space'); pages++; await until('a page further', async () => (await picked())[0] !== mine || await textTop().catch(() => t) !== t);
    }
    assert.ok(pages > 3 && pages < 40, `${pages} pages`); assert.deepEqual(await picked(), [mine + 1], 'after the end comes the next message');
    await until('the next message', async () => !(await page.locator('h1').textContent())!.includes('Long read')); await page.waitForTimeout(400);
    await page.keyboard.press('Shift+Space'); await until('the message before', async () => (await picked())[0] === mine);
    // Inside the reading pane, and inside the text itself.
    await until('the text', () => frame().getByText('Paragraph 60').count()); await page.waitForTimeout(200);
    await page.keyboard.press('F6'); assert.equal((await at()).area, 'reading');
    await page.keyboard.press('PageDown'); await until('Page Down', async () => await textTop() < start - 50);
    await page.keyboard.press('Home'); await until('Home', async () => Math.abs(await textTop() - start) < 1);
    await page.locator('.mw-msg-body iframe').click({ position: { x: 150, y: 60 } }); assert.equal((await at()).tag, 'IFRAME');
    await systemKey('Space'); await until('Space in the text', async () => await textTop() < start - 50);
    // On a button it presses the button.
    await page.locator('.mw-msg-side .mw-slim').focus(); const before = await textTop(); await page.keyboard.press('Space'); await page.locator('.menu').waitFor(); assert.equal(await textTop(), before); await page.keyboard.press('Escape');
    await call('compose.discard', long);
  } finally { await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(1440, 900)); }
});

test('F4 finds words in the open message', async () => {
  const id = await show('Harbour notes', `<p>The har<b>bour</b> master opens the\nharbour gate.</p><p style="display:none">harbour</p>${'<p>Nothing here</p>'.repeat(60)}<table><tr><td>har</td><td>bour</td></tr></table><p>Café by the Harbour&shy; wall. It’s open.</p><img name="body" alt=""><img name="scrollingElement" alt="">`);
  const bar = page.locator('.mw-find'), box = bar.getByRole('textbox'), says = bar.getByRole('status'), top = await textTop();
  const marks = () => frame().locator('html').evaluate(() => [...CSS.highlights].map(([k, h]) => `${k} ${h.size}`).sort().join());
  await page.keyboard.press('F4'); await box.waitFor(); assert.equal((await at()).tag, 'INPUT');
  await box.fill('HARBOUR'); await until('the matches', async () => await says.textContent() === '1 of 3');
  assert.equal(await marks(), 'lk-find 3,lk-found 1'); assert.equal(await textTop(), top, 'the first one is on screen already');
  await page.keyboard.press('Shift+Enter'); await until('the last match', async () => await says.textContent() === '3 of 3'); assert.ok(await textTop() < top - 100, 'it is brought into view');
  await page.keyboard.press('Enter'); await until('the first match again', async () => await says.textContent() === '1 of 3'); assert.ok(await textTop() > top - 60);
  for (const [words, n] of [['master opens the harbour', '1 of 1'], ['cafe', '1 of 1'], ["it's OPEN", '1 of 1'], ['harbour wall', '1 of 1'], ['zebra', 'Not found'], ['', '']] as const) { await box.fill(words); await until(words || 'nothing', async () => await says.textContent() === n); }
  await box.fill('harbour'); await until('the matches', async () => await says.textContent() === '1 of 3');
  await page.keyboard.press('Escape'); assert.equal(await bar.count(), 0); await until('the marks to go', async () => await marks() === ''); assert.equal((await at()).area, 'list');
  // Pressed inside the text, and Ctrl+F still forwards, as in Outlook.
  await page.locator('.mw-msg-body iframe').click({ position: { x: 150, y: 60 } }); await systemKey('F4'); await box.waitFor();
  await page.keyboard.press('Escape'); await page.locator('.mw-list-scroll').focus(); await page.keyboard.press('F4'); await box.waitFor();
  await page.keyboard.press('Escape'); await page.keyboard.press('ArrowDown'); assert.equal(await bar.count(), 0);
  await call('compose.discard', id);
});

test('finding words asks again when the message was not ready, and one that never answers holds nothing up', async () => {
  const id = await show('Harbour once more', '<p>The harbour master opens the harbour gate.</p>'), bar = page.locator('.mw-find'), says = bar.getByRole('status');
  /** The next calls into the message go wrong like this. */
  const spoil = (how: 'refused' | 'silent', times: number) => app.evaluate(({ BrowserWindow }, [how, times]) => {
    const d = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.webContents.debugger, what = how === 'refused' ? 'attach' : 'sendCommand', real = d[what]; let left = times as number;
    Object.assign(d, { [what]: (...a: unknown[]) => { if (!left) return (real as (...a: unknown[]) => unknown).apply(d, a); left--; if (how === 'refused') throw new Error('not now'); return new Promise(() => {}); } });
  }, [how, times] as const);
  await page.keyboard.press('F4'); await bar.waitFor(); await page.waitForTimeout(300);
  await spoil('refused', 3); await bar.getByRole('textbox').fill('harbour'); await until('the matches', async () => await says.textContent() === '1 of 2', 10_000);
  await spoil('silent', 1); await bar.getByRole('textbox').fill('gate'); await until('the match', async () => await says.textContent() === '1 of 1', 15_000);
  await page.keyboard.press('Escape'); await call('compose.discard', id);
});

test('Arabic and Hebrew read from the right: in the list, the message and while writing', async () => {
  const id = await show('Re: מה שלומך, Ana?', '<p>שלום לכולם, מה שלומכם?</p><p>Hello there.</p>');
  /** Where the letters of an element start and end, against the box they are in: more room on the left means they stand on the right. */
  const side = (e: Element) => { const r = document.createRange(); r.selectNodeContents(e); const t = r.getBoundingClientRect(), b = e.getBoundingClientRect(); return t.left - b.left > b.right - t.right + 40 ? 'right' : 'left'; };
  const lines = () => frame().locator('p').evaluateAll(all => all.map(e => { const r = document.createRange(); r.selectNodeContents(e); const t = r.getBoundingClientRect(), b = e.getBoundingClientRect(); return t.left - b.left > b.right - t.right + 40 ? 'right' : 'left'; }));
  assert.deepEqual(await lines(), ['right', 'left']);
  assert.equal(await page.locator('h1', { hasText: 'שלומך' }).getAttribute('dir'), 'rtl'); assert.equal(await page.locator('h1', { hasText: 'שלומך' }).evaluate(side), 'right');
  const subject = page.locator('.mw-row.mw-sel .mw-subject'); assert.equal(await subject.getAttribute('dir'), 'rtl'); assert.equal(await subject.evaluate(side), 'left', 'the list keeps its edge');
  const [w] = await Promise.all([app.waitForEvent('window'), call('host.openCompose', id)]); await w.locator('.cw-page p').first().waitFor();
  const written = () => w.locator('.cw-page p').evaluateAll(all => all.map(e => { const r = document.createRange(); r.selectNodeContents(e); const t = r.getBoundingClientRect(), b = e.getBoundingClientRect(); return t.left - b.left > b.right - t.right + 40 ? 'right' : 'left'; }));
  assert.deepEqual(await written(), ['right', 'left']); assert.equal(await w.locator('#subject').evaluate(e => getComputedStyle(e).direction), 'ltr', 'Re: comes first in the box itself');
  await w.locator('#subject').fill('שלום'); assert.equal(await w.locator('#subject').evaluate(e => getComputedStyle(e).direction), 'rtl');
  await w.close({ runBeforeUnload: false }); await call('compose.discard', id);
});

test('Outlook\'s shortcuts for something new work from anywhere, and Ctrl+Y goes to a folder', async () => {
  const mail = async () => { await page.keyboard.press(`${MOD}+1`); await page.locator('.mw-list-scroll').waitFor(); };
  await mail(); await page.keyboard.press(`${MOD}+Shift+K`);
  await until('the box for a new task', () => page.evaluate(() => !!document.activeElement?.closest('.quick-task')));
  // From that text field straight on to the next one.
  await page.keyboard.press(`${MOD}+Shift+C`); const contact = page.getByRole('form', { name: 'New contact' }); await contact.waitFor();
  await contact.getByRole('button', { name: 'Cancel' }).click();
  await page.keyboard.press(`${MOD}+Shift+A`); const event = page.locator('dialog.event-dialog'); await event.waitFor(); assert.equal(await page.locator('dialog.event-dialog').count(), 1);
  await page.keyboard.press('Escape'); await event.waitFor({ state: 'detached' });
  // Still in the calendar: a folder can be opened from here.
  await page.keyboard.press(`${MOD}+y`); await page.getByRole('dialog', { name: 'Go to folder' }).waitFor();
  await page.keyboard.type('Sent'); await page.keyboard.press('Enter');
  await page.locator('.mw-line[aria-selected="true"], .mw-line.mw-on', { hasText: 'Sent' }).first().waitFor(); await until('the list to have the keyboard', async () => (await at()).area === 'list');
  // A message in its own window asks the main one.
  const [w] = await Promise.all([app.waitForEvent('window'), page.locator('.mw-row').first().dblclick()]); await w.locator('h1').waitFor();
  await w.keyboard.press(`${MOD}+Shift+K`); await until('the box for a new task', () => page.evaluate(() => !!document.activeElement?.closest('.quick-task')));
  await w.close(); await mail();
});

test('nothing went wrong behind the scenes', () => assert.deepEqual(problems, []));
