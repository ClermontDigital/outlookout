import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import { SKINS, THEMES } from '../../src/shared/themes.ts';
import type { Folder, MessageRow } from '../../src/shared/types.ts';
import { launch, slowly } from './app.ts';

let app: ElectronApplication, page: Page, data: string;
const problems: string[] = [], MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const pause = (ms: number) => page.waitForTimeout(ms);
const inbox = (filter = 'all') => call<MessageRow[]>('messages.page', { folder: 'inboxes', filter, sort: 'date', desc: true }, 0, 200);
const message = (id: number) => call<MessageRow | null>('messages.get', id);
const folder = async (name: string) => (await call<Folder[]>('folders.list')).find(f => f.name === name)!;
const row = (i: number) => page.locator(`.mw-row[data-index="${i}"]`), line = (name: string) => page.locator('.mw-line').filter({ has: page.getByText(name, { exact: true }) }).first();
const picked = () => page.locator('.mw-row.mw-sel').evaluateAll(e => e.map(x => Number((x as HTMLElement).dataset.index)));
const idAt = async (i: number) => Number((await row(i).getAttribute('id'))!.slice(2));
const inList = () => page.evaluate(() => document.activeElement?.classList.contains('mw-list-scroll'));
const set = (patch: object) => call('settings.set', patch);
const size = (w: number, h: number) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(w!, h!), [w, h]);
/** Do something that opens a window, wait for it to show `ready`, look at it, then close it. */
async function opens(act: () => Promise<unknown>, ready: string, look: (w: Page) => Promise<unknown> = async () => {}) {
  const [w] = await Promise.all([app.waitForEvent('window', { timeout: 60_000 }), act()]);
  await w.locator(ready).first().waitFor(); await look(w);
  if (!w.isClosed()) await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(b => b.webContents.getURL() === url)?.close(), w.url());
  await until('the window to close', async () => w.isClosed());
}

before(async () => {
  ({ app, page, data } = await launch()); page.setDefaultTimeout(60_000);
  page.on('pageerror', e => problems.push(e.message)); // Pictures from the web being blocked is the app doing its job, but the browser logs it as an error.
  page.on('console', m => { if (m.type() === 'error' && !/^Loading the image '.*Content Security Policy/.test(m.text())) problems.push(m.text()); });
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 });
  await set({ markReadSeconds: 1 }); await size(1440, 900);
});
after(async () => { await app?.close(); if (data) rmSync(data, { recursive: true, force: true }); });
/** Every test starts in All Inboxes with nothing filtered. */
beforeEach(async () => {
  await line('All Inboxes').click(); await page.getByRole('button', { name: 'All', exact: true }).click();
  const ids = (await inbox()).map(m => `m-${m.id}`);
  // The rows of the folder before may still be there for a moment.
  await until('the inbox', async () => await row(0).count() && ids.includes(await row(0).getAttribute('id') ?? '') && !(await page.locator('.menu:not(.ghost)').count()));
});

test('a message is marked read only after someone has had it open long enough', async () => {
  const first = await idAt(0); assert.equal((await message(first))!.isRead, false, 'the sample inbox starts with unread mail');
  await pause(1500); assert.equal((await message(first))!.isRead, false, 'a message the app picked by itself stays unread');
  const i = (await inbox()).findIndex((m, n) => n > 0 && !m.isRead), id = await idAt(i);
  await row(i).click(); await pause(400); assert.equal((await message(id))!.isRead, false);
  await until('the message to be read', async () => (await message(id))!.isRead);
  await page.keyboard.press(`${MOD}+u`); await pause(1500);
  assert.equal((await message(id))!.isRead, false, 'marking it unread by hand sticks while it stays open');
  await call('messages.setFlag', [first], 1); await call('messages.setFlag', [first], 0); await pause(1300);
  assert.equal((await message(id))!.isRead, false, 'the list reloading does not mark it read');
});

test('deleting moves to the next message and Undo brings it back', async () => {
  await row(3).click(); const id = await idAt(3), next = await idAt(4), was = (await message(id))!.folderId;
  await page.keyboard.press('Delete');
  await until('the message to go', async () => !(await page.locator(`#m-${id}`).count()));
  assert.equal(await idAt((await picked())[0]!), next); assert.ok(await inList());
  await page.locator('.toast', { hasText: 'Deleted Items' }).getByRole('button', { name: 'Undo' }).click();
  await until('the message to return', () => page.locator(`#m-${id}`).count());
  assert.equal((await message(id))!.folderId, was);
});

test('on a slow computer, a message clicked while its list is still being read is the one that is deleted', async () => {
  await slowly(app, 60); await pause(700);
  /** Click something, and then messages within the same moment, before the first answer is in. */
  const both = (first: ReturnType<typeof line>, ...ids: number[]) => first.evaluate((el, ids) => {
    (el as HTMLElement).click();
    return new Promise<void>(r => setTimeout(() => { ids.forEach((id, i) => { for (const type of ['pointerdown', 'pointerup', 'click']) document.getElementById(`m-${id}`)!.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, shiftKey: i > 0 })); }); r(); }, 40));
  }, ids);
  const chosen = async () => { await pause(900); return page.locator('.mw-row.mw-sel').evaluateAll(e => e.map(x => Number(x.id.slice(2)))); };
  try {
    const all = page.getByRole('button', { name: 'All', exact: true }), here = Number((await line('Inbox').getAttribute('data-key'))!.replace(/\D+/, '')), [a, b, c] = (await inbox()).slice(1, 4).map(m => m.id) as [number, number, number];
    await both(all, a, c); assert.deepEqual(await chosen(), [a, b, c], 'the same list once more');
    const [d, e] = (await inbox()).slice(1).filter(m => m.folderId === here).map(m => m.id) as [number, number];
    await both(line('Inbox'), e); assert.deepEqual(await chosen(), [e], 'another folder it is in as well');
    await line('All Inboxes').click(); await pause(900); await page.locator(`#m-${d}`).click(); await both(line('Inbox'), d); assert.deepEqual(await chosen(), [d], 'it was selected already');
    await page.keyboard.press('Delete'); await until('the message to go', async () => !(await page.locator(`#m-${d}`).count()));
    await call('messages.undo'); await until('the message to return', () => page.locator(`#m-${d}`).count());
  } finally { await slowly(app); }
});

test('while the next folder is on its way, Delete does not reach what can no longer be seen', async () => {
  const id = await idAt(2), bin = (await folder('Deleted Items')).id; await row(2).click(); await page.keyboard.press('Delete'); await until('the message to go', async () => (await message(id))!.folderId === (bin) || !(await page.locator(`#m-${id}`).count()));
  const at = (await message(id))!.folderId; await page.locator(`.mw-line[data-key="f:${at}"]`).click(); await page.locator(`#m-${id}`).click(); await pause(300);
  await app.evaluate(({ dialog }) => { const g = globalThis as { asked?: string[]; realBox?: unknown }; g.asked = []; g.realBox = dialog.showMessageBox; Object.assign(dialog, { showMessageBox: async (...a: unknown[]) => { g.asked!.push((a.at(-1) as { message: string }).message); return { response: 1, checkboxChecked: false }; } }); });
  await slowly(app, 400);
  try {
    await line('All Inboxes').click(); await page.locator('.mw-skeleton').first().waitFor(); await page.keyboard.press('Delete'); await page.keyboard.press(`${MOD}+d`);
    assert.equal(await page.locator('.mw-skeleton').count() > 0, true, 'still on its way');
  } finally { await slowly(app); }
  await until('the inbox', async () => (await row(0).count()) && !(await page.locator('.mw-skeleton').count())); await pause(500);
  assert.equal((await message(id))?.folderId, at, 'still in Deleted Items'); assert.deepEqual(await app.evaluate(({ dialog }) => { const g = globalThis as { asked?: string[]; realBox?: unknown }; Object.assign(dialog, { showMessageBox: g.realBox }); return g.asked; }), []);
  await call('messages.undo'); await until('the message to return', () => page.locator(`#m-${id}`).count());
});

test('a selection that was still being worked out does not come back over another folder', async () => {
  await row(1).click(); await slowly(app, 250);
  try {
    await page.keyboard.press(`${MOD}+a`); await line('Sent Items').click(); await page.locator('.mw-skeleton').first().waitFor();
    for (let i = 0; i < 8; i++) { assert.equal(await page.locator('.mw-many').count(), 0, 'nothing is selected behind an empty list'); await pause(40); }
  } finally { await slowly(app); }
  await until('Sent Items', async () => (await picked()).join() === '0'); assert.equal(await page.locator('.mw-many').count(), 0);
});

test('the reading pane keeps the focus while another folder opens', async () => {
  await row(1).click(); await page.locator('article.mw-reading').focus(); await slowly(app, 250);
  try { await line('Sent Items').evaluate(el => (el as HTMLElement).click()); await page.locator('.mw-skeleton').first().waitFor(); await until('the message', () => page.locator('article.mw-reading').count()); await pause(300); }
  finally { await slowly(app); }
  assert.equal(await page.evaluate(() => document.activeElement?.matches('article.mw-reading')), true);
});

test('Shift goes on counting from the right message when mail comes in at that moment', async () => {
  const top = await idAt(0); await row(0).click(); await page.keyboard.press('Delete'); await until('it to go', async () => !(await page.locator(`#m-${top}`).count())); await pause(400);
  await row(1).click(); await row(3).click({ modifiers: ['Shift'] }); const id = await idAt(3), last = await idAt(5); await slowly(app, 200);
  try {
    await page.evaluate(() => { void window.outlookout.call('messages.undo' as never, [] as never); }); await pause(900); await page.locator(`#m-${id}`).click();
    await until('the message to be back', () => page.locator(`#m-${top}`).count());
  } finally { await slowly(app); }
  await page.locator(`#m-${last}`).click({ modifiers: ['Shift'] }); assert.deepEqual(await picked(), [4, 5, 6]);
});

test('a list arrives however much is changing at the time', async () => {
  await slowly(app, 250); await line('Sent Items').click(); await page.locator('.mw-skeleton').first().waitFor();
  const stop = await app.evaluateHandle(({ BrowserWindow }) => { const t = setInterval(() => { for (const w of BrowserWindow.getAllWindows()) w.webContents.send('event', { type: 'messages', folderIds: Array.from({ length: 60 }, (_, i) => i) }); }, 110); return () => clearInterval(t); });
  try { await until('Sent Items', async () => (await row(0).count()) && !(await page.locator('.mw-skeleton').count()), 4000); }
  finally { await stop.evaluate(f => f()); await slowly(app); }
  await pause(600);
});

test('messages are picked the way every list does it', async () => {
  await row(2).click(); await row(5).click({ modifiers: ['Shift'] }); assert.deepEqual(await picked(), [2, 3, 4, 5]);
  await row(3).click({ modifiers: [MOD] }); await row(7).click({ modifiers: [MOD] }); assert.deepEqual(await picked(), [2, 4, 5, 7]);
  assert.equal(await page.locator('.mw-many h2').textContent(), '4 messages selected');
  await row(2).click(); await page.keyboard.press('Shift+ArrowDown'); assert.deepEqual(await picked(), [2, 3]);
  await page.keyboard.press('ArrowDown'); assert.deepEqual(await picked(), [4]);
  await page.keyboard.press(`${MOD}+a`); const n = (await inbox()).length;
  await until('everything to be selected', async () => (await page.locator('.mw-many h2').textContent()) === `${n} messages selected`);
  await page.keyboard.press('End'); await until('the last message', async () => (await picked()).join() === String(n - 1));
  await page.keyboard.press('Home'); await until('the first message', async () => (await picked()).join() === '0');
});

test('several messages are forwarded together as files, and printed together', async () => {
  await row(1).click(); await row(3).click({ modifiers: ['Shift'] });
  const ids = await Promise.all([1, 2, 3].map(idAt)), subjects = await Promise.all(ids.map(async i => (await message(i))!.subject));
  await opens(() => page.keyboard.press(`${MOD}+f`), '.cw-files', async w => {
    assert.deepEqual((await w.locator('.cw-file b').allInnerTexts()).sort(), subjects.map(s => `${s.replace(/[\\/:*?"<>|]/g, '_')}.eml`).sort());
    assert.equal(await w.getByRole('textbox', { name: 'Subject' }).inputValue(), ''); assert.ok(await w.getByRole('combobox', { name: 'To', exact: true }).evaluate(e => e === document.activeElement), 'ready for who it goes to');
  });
  await until('nothing to be left of it', async () => (await message(ids[0]!)) && !(await call<MessageRow[]>('messages.page', { folder: (await folder('Drafts')).id, filter: 'all', sort: 'date', desc: true }, 0, 100)).some(m => !m.subject));
  await row(2).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Forward as attachments' }).waitFor(); await page.keyboard.press('Escape');

  // Printing for real would put a window in front of whoever is using this computer.
  await app.evaluate(({ app }) => { const g = globalThis as { printed?: string[]; watch?: unknown }; g.printed = []; app.on('web-contents-created', g.watch = (_e: unknown, c: Electron.WebContents) => { Object.assign(c, { print: (_o: object, done: () => void) => void c.printToPDF({}).then(pdf => { g.printed!.push(pdf.toString('latin1')); done(); }) }); }); });
  await page.keyboard.press(`${MOD}+p`); await until('it to print', () => app.evaluate(() => (globalThis as { printed?: string[] }).printed!.length));
  const [pdf] = await app.evaluate(({ app }) => { const g = globalThis as { printed?: string[]; watch?: () => void }; app.removeListener('web-contents-created', g.watch!); return g.printed!; }) as [string], html = await call<string>('body.print', ids);
  assert.deepEqual([...html.matchAll(/<h1>(.*?)<\/h1><b>From:/g)].map(m => m[1]!.replace(/&#(\d+);/g, (_a, n) => String.fromCharCode(n))), subjects); assert.equal(html.match(/<html>/g)!.length, 1);
  assert.ok((pdf.match(/\/Type\s*\/Page\b/g) ?? []).length >= 3, 'each on a sheet of its own'); assert.equal(await page.locator('.toast.error').count(), 0);
});

test('groups fold with the arrow keys', async () => {
  await row(1).click(); await page.keyboard.press('ArrowLeft');
  const head = page.locator('.mw-group').first();
  await until('the group to close', async () => (await head.getAttribute('aria-expanded')) === 'false'); assert.equal(await row(1).count(), 0);
  await page.keyboard.press('ArrowRight');
  await until('the group to open', async () => (await head.getAttribute('aria-expanded')) === 'true'); assert.deepEqual(await picked(), [0]);
});

test('reading a message in the Unread list keeps it there until you move on', async () => {
  await page.getByRole('button', { name: 'Unread', exact: true }).click();
  await until('the unread list', async () => (await page.locator('.mw-row:not(.mw-unread)').count()) === 0 && await row(1).count());
  await row(1).click(); const id = await idAt(1);
  await until('the message to be read', async () => (await message(id))!.isRead); await pause(300);
  assert.equal(await page.locator(`#m-${id}.mw-sel:not(.mw-unread)`).count(), 1);
  await page.keyboard.press('ArrowDown'); await until('it to leave the list', async () => !(await page.locator(`#m-${id}`).count()));
  assert.equal((await picked()).length, 1);
});

test('search finds mail as you type, and Escape goes back to the list', async () => {
  const total = (await inbox()).length;
  await page.keyboard.press(`${MOD}+e`); await page.keyboard.type('subject:bridge', { delay: 15 });
  const status = page.locator('.mw-status-bar');
  await until('results', async () => /Results: [1-9]/.test((await status.textContent())!));
  for (const s of await page.locator('.mw-row .mw-subject').allTextContents()) assert.match(s, /bridge/i);
  for (let i = 0; i < 2 && await page.getByRole('combobox').inputValue(); i++) await page.keyboard.press('Escape');
  await until('the inbox to return', async () => (await status.textContent())!.includes(`Items: ${total}`)); assert.ok(await inList());
});

test('messages and drafts open in their own windows', async () => {
  await row(1).click(); const subject = (await message(await idAt(1)))!.subject;
  await opens(() => page.keyboard.press('Enter'), '.mw-msg-title', async w => { assert.equal(await w.locator('.mw-msg-title h1').textContent(), subject); await w.keyboard.press('Escape').catch(() => {}); });
  await opens(() => page.keyboard.press(`${MOD}+r`), '.cw-page');
  await line('Drafts').click(); await until('the drafts', async () => (await message(await idAt(0)))?.isDraft);
  await opens(() => row(0).dblclick(), '.cw-page');
});

test('a message body is shut off from the app, and shortcuts still work inside it', async () => {
  await row(1).click(); const body = page.locator('.mw-msg-body iframe'); await body.waitFor();
  assert.deepEqual((await body.getAttribute('sandbox'))!.split(' ').sort(), ['allow-popups', 'allow-popups-to-escape-sandbox']);
  assert.match((await body.getAttribute('src'))!, /^outlookout:\/\/mail\/\d+(\?|$)/);
  await until('the text', async () => (await page.frameLocator('.mw-msg-body iframe').locator('body').innerText()).length > 20);
  await body.click({ position: { x: 200, y: 120 } });
  // Test keys skip the main process, where shortcuts inside a message are caught, so this one is sent as the system would.
  await opens(() => app.evaluate(({ BrowserWindow }, mod) => { const c = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.webContents; for (const type of ['keyDown', 'keyUp'] as const) c.sendInputEvent({ type, keyCode: 'R', modifiers: [mod] }); }, MOD === 'Meta' ? 'meta' as const : 'control' as const), '.cw-page');
});

test('mail can be dragged to a folder, and a folder made on the way', async () => {
  const jobs = await folder('Jobs'), id = await idAt(6);
  await line('Jobs').click({ button: 'right' }); await page.getByRole('menuitem', { name: 'New folder' }).click();
  await page.keyboard.type('Quotes'); await page.keyboard.press('Enter');
  await until('the folder', async () => (await folder('Quotes'))?.parentId === jobs.id);
  assert.equal(await idAt(6), id, 'making a folder leaves the list where it was'); assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'treeitem');
  await row(6).dragTo(line('Quotes')); const to = (await folder('Quotes')).id;
  await until('the message to move', async () => (await message(id))!.folderId === to);
  await line('Quotes').click(); await until('it in the new folder', () => page.locator(`#m-${id}`).count());
  await page.keyboard.press('ArrowUp'); await until('the arrow keys to open the folder above', async () => !(await page.locator(`#m-${id}`).count()));
});

test('nothing is cut off or overlapping in the smallest window, in every style', async () => {
  await size(820, 520);
  try {
    for (const { id: skin } of SKINS) for (const ribbon of ['classic', 'simplified']) {
      await set({ skin, ribbon }); await pause(350);
      for (const tab of ['Home', 'Send / Receive', 'Folder', 'View', 'Help']) {
        await page.getByRole('tab', { name: tab, exact: true }).click(); await pause(60); await page.evaluate(() => Promise.allSettled(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished)));
        const wrong = await page.evaluate(() => {
          const seen = [...document.querySelectorAll('.ribbon button')].filter(e => !e.closest('.rb-measure, .ghost') && e.checkVisibility()).map(e => ({ e, r: e.getBoundingClientRect() })), out: string[] = [];
          for (const { e, r } of seen) if (r.left < 0 || r.right > innerWidth + 1) out.push(`outside: ${e.textContent}`);
          seen.forEach((a, i) => { for (const b of seen.slice(i + 1)) if (!a.e.contains(b.e) && Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left) > 2 && Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top) > 2) out.push(`overlap: ${a.e.textContent} / ${b.e.textContent}`); });
          if (document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight) out.push('the page scrolls');
          return out;
        });
        assert.deepEqual(wrong, [], `${skin}, ${ribbon}, ${tab}`);
      }
    }
  } finally { await set({ skin: 'modern', ribbon: 'classic' }); await size(1440, 900); }
});

test('text is easy to read in every theme', async () => {
  await row(1).click();
  try {
    for (const { id: theme, font } of THEMES) {
      await set({ theme }); await until(theme, () => page.evaluate(t => document.documentElement.dataset.theme === t && document.getAnimations().every(a => a.playState === 'finished'), theme));
      const faint = await page.evaluate(() => {
        const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!; type C = number[];
        const read = (css: string): C => { c.clearRect(0, 0, 1, 1); c.fillStyle = css; c.fillRect(0, 0, 1, 1); const d = c.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255]; };
        const over = (a: C, b: C): C => [0, 1, 2].map(i => a[i]! * a[3]! + b[i]! * (1 - a[3]!)).concat(1);
        const light = (v: C) => { const f = v.slice(0, 3).map(x => (x /= 255) <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4); return .2126 * f[0]! + .7152 * f[1]! + .0722 * f[2]!; };
        const behind = (e: Element) => { const all: C[] = []; for (let n: Element | null = e; n; n = n.parentElement) { const b = read(getComputedStyle(n).backgroundColor); if (b[3]) all.push(b); if (b[3]! > .99) break; } return all.reduceRight((b, a) => over(a, b), [255, 255, 255, 1]); };
        const out = new Set<string>(), walk = document.createTreeWalker(document.querySelector('.mw-main-window')!, NodeFilter.SHOW_TEXT);
        while (walk.nextNode()) {
          const e = walk.currentNode.parentElement!; if (!walk.currentNode.textContent!.trim() || e.closest('.rb-measure, .sr, .ghost, :disabled') || !e.checkVisibility()) continue;
          const s = getComputedStyle(e), b = behind(e), [hi, lo] = [light(over(read(s.color), b)), light(b)].sort((p, q) => q - p), size = parseFloat(s.fontSize), need = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700) ? 3 : 4.5;
          if ((hi! + .05) / (lo! + .05) < need - .01) out.add(`${e.className || e.tagName}: ${walk.currentNode.textContent!.trim().slice(0, 30)}`);
        }
        return [...out];
      });
      assert.deepEqual(faint, [], theme);
      if (font) assert.ok(await page.evaluate(async f => (await document.fonts.load(`600 18px "${f}"`)).length === 1, font), `${theme} brings its typeface`);
    }
  } finally { await set({ theme: 'colorful' }); }
});

test('nothing went wrong behind the scenes', () => assert.deepEqual(problems, []));

test('with no account yet, the first thing shown is adding one', async t => {
  const fresh = await launch({ demo: false }); t.after(async () => { await fresh.app.close(); rmSync(fresh.data, { recursive: true, force: true }); });
  await fresh.page.locator('dialog[open]').waitFor({ timeout: 20_000 });
  assert.match((await fresh.page.locator('dialog[open]').textContent())!, /email/i);
});
