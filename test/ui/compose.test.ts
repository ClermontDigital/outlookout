import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright-core';
import type { Draft, Folder, MessageRow } from '../../src/shared/types.ts';
import { launch } from './app.ts';

let app: ElectronApplication, main: Page, data: string;
const problems: string[] = [];
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const call = <T,>(p: Page, method: string, ...args: unknown[]) => p.evaluate(([m, a]) => window.outlookout.call(m as string, a as unknown[]), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 60))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const gone = (p: Page) => until('the window to close', async () => p.isClosed());
const watch = (p: Page) => { p.on('pageerror', e => problems.push(e.message)); return p; };
/** Close the way the person does, with the window's own button. */
const closeWindow = async (w: Page) => { const title = await w.title(); await app.evaluate(({ BrowserWindow }, t) => BrowserWindow.getAllWindows().find(b => b.getTitle() === t)!.close(), title); };
const text = (w: Page) => w.locator('.cw-page');

async function open(input: object): Promise<{ w: Page; id: number }> {
  const [w] = await Promise.all([app.waitForEvent('window'), call(main, 'host.compose', input)]);
  watch(w); await text(w).waitFor();
  return { w, id: Number(new URL(w.url()).searchParams.get('id')) };
}
async function reopen(id: number): Promise<Page> {
  const [w] = await Promise.all([app.waitForEvent('window'), call(main, 'host.openCompose', id)]);
  watch(w); await text(w).waitFor();
  return w;
}
async function folder(role: string) { return (await call<Folder[]>(main, 'folders.list')).filter(f => f.role === role); }
const inFolder = (id: number) => call<MessageRow[]>(main, 'messages.page', { folder: id, filter: 'all', sort: 'date', desc: true }, 0, 100);
async function firstMail() { for (const f of await folder('inbox')) { const [m] = await inFolder(f.id); if (m) return m; } throw new Error('no sample mail'); }
const exists = async (id: number) => (await call(main, 'messages.get', id)) !== null;
const paste = (w: Page, data: Record<string, string>, files: { name: string; type: string; b64: string }[] = []) => text(w).evaluate((el, [data, files]) => {
  const d = new DataTransfer();
  for (const [k, v] of Object.entries(data)) d.setData(k, v);
  for (const f of files) d.items.add(new File([Uint8Array.from(atob(f.b64), c => c.charCodeAt(0))], f.name, { type: f.type }));
  el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
}, [data, files] as const);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC';

before(async () => { ({ app, page: main, data } = await launch()); watch(main); await main.locator('.ribbon').waitFor(); });
after(async () => { await app?.close(); });

test('closing right after typing keeps the last keystrokes', async () => {
  const { w, id } = await open({ mode: 'reply', sourceId: (await firstMail()).id });
  await text(w).pressSequentially('The very last word is marmalade');
  await closeWindow(w); await gone(w);
  const d = await call<Draft>(main, 'compose.load', id);
  assert.match(d.html, /last word is marmalade/);
  assert.match(d.html, /id="outlookout-quote"/, 'the quoted message is kept');
  await call(main, 'compose.discard', id);
});

test('a reply nobody touched leaves nothing in Drafts', async () => {
  const { w, id } = await open({ mode: 'reply', sourceId: (await firstMail()).id });
  await closeWindow(w); await gone(w);
  await until('the draft to go', async () => !await exists(id));
});

test('typing is saved by itself, and Enter gives a new line without a gap', async () => {
  const { w, id } = await open({ mode: 'new' });
  await w.getByRole('textbox', { name: 'Subject' }).fill('Autosave');
  await text(w).click();
  await text(w).pressSequentially('one'); await w.keyboard.press('Enter'); await text(w).pressSequentially('two');
  // A slow computer may save the subject by itself first, so wait for the text and not just for "Draft saved".
  await until('the text to be saved', async () => (await call<Draft>(main, 'compose.load', id)).html.includes('two'));
  await w.getByText(/^Draft saved/).waitFor();
  const d = await call<Draft>(main, 'compose.load', id);
  assert.equal(d.subject, 'Autosave');
  assert.match(d.html, /<div>one<\/div><div>two<\/div>/);
  assert.equal(await w.title(), 'Autosave - Message (HTML)');
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });
});

test('if saving fails the window stays open and says so', async () => {
  const { w, id } = await open({ mode: 'new' });
  await text(w).click(); await text(w).pressSequentially('Do not lose me');
  await call(main, 'compose.discard', id);
  await closeWindow(w);
  await w.getByRole('heading', { name: /changes aren’t saved/ }).waitFor();
  await w.getByRole('button', { name: 'Keep open' }).click();
  assert.equal(await text(w).innerText(), 'Do not lose me');
  await closeWindow(w);
  await w.getByRole('button', { name: 'Close anyway' }).click(); await gone(w);
});

test('recipients: pasted lists, bad addresses, editing and moving', async () => {
  const { w, id } = await open({ mode: 'new' });
  const to = w.getByRole('combobox', { name: 'To', exact: true });
  await to.evaluate((el, s) => { const d = new DataTransfer(); d.setData('text/plain', s); el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); },
    'Ana Reyes <ana@example.com>; "Doe, Jane" <jane@example.com>\nbob@example.com, Smith, Al <al@example.com>; broken@nowhere; ana@example.com');
  const tokens = w.locator('.cw-row', { hasText: 'To…' }).locator('.cw-token');
  assert.deepEqual(await tokens.locator('> span').allInnerTexts(), ['Ana Reyes', 'Doe, Jane', 'bob@example.com', 'Smith, Al', 'broken@nowhere']);
  assert.equal(await w.locator('.cw-token.bad').count(), 1);
  await w.getByRole('textbox', { name: 'Subject' }).fill('Hi');
  await w.getByRole('button', { name: 'Send', exact: true }).click();
  await w.getByRole('alert').getByText(/“broken@nowhere” isn’t a complete email address/).waitFor();
  assert.ok(await exists(id), 'nothing was sent');
  // Backspace selects the last one, then removes it.
  await to.click(); await w.keyboard.press('Backspace'); await w.keyboard.press('Backspace');
  assert.equal(await tokens.count(), 4);
  await tokens.nth(2).click({ button: 'right' }); await w.getByRole('menuitem', { name: 'Move to Cc' }).click();
  assert.deepEqual(await w.locator('.cw-row', { hasText: 'Cc…' }).locator('.cw-token > span').allInnerTexts(), ['bob@example.com']);
  await w.keyboard.press(`${MOD}+s`);
  await until('the save', async () => (await call<Draft>(main, 'compose.load', id)).cc.length === 1);
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });
});

test('names are suggested and can be chosen from the keyboard', async () => {
  const { w, id } = await open({ mode: 'new' });
  const person = (await call<{ name: string; emails: string[] }[]>(main, 'contacts.list')).find(c => c.name && c.emails[0])!;
  await w.getByRole('combobox', { name: 'To', exact: true }).pressSequentially(person.name.slice(0, 4));
  const first = w.getByRole('listbox', { name: 'Suggestions' }).getByRole('option').first(); await first.waitFor();
  const want = await first.locator('b').innerText();
  await w.keyboard.press('Enter');
  assert.equal(await w.locator('.cw-token > span').innerText(), want);
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });
});

const HOSTILE = `<style>@import url(https://evil.example/a.css); .x{background:url(https://evil.example/b.png);position:fixed;color:#ff0000}</style><meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/">
<script>window.__owned=1</script><img src=x onerror="window.__owned=2"><svg onload="window.__owned=3"><script>window.__owned=4</script></svg><iframe srcdoc="<script>parent.__owned=5</script>"></iframe>
<object data="https://evil.example/x"></object><embed src="https://evil.example/x"><form action="https://evil.example"><input name=q autofocus onfocus="window.__owned=6"><button>Go</button></form>
<a href="javascript:window.__owned=7" id="bad">click</a><a href="https://fine.example/ok">fine</a><div class="x" style="position:fixed;inset:0;z-index:99999;background-image:url('https://evil.example/c.png');color:rgb(0,0,255)">over</div>
<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=window.__owned=8&gt;"></table></mtext></math><img src="https://evil.example/track.gif" alt="logo"><details open ontoggle="window.__owned=9">d</details><p id="root" class="btn">clobber</p>`;
/** Nothing in the page being written may be able to run, load, navigate or cover the window. */
async function assertHarmless(w: Page, where: string) {
  await w.waitForTimeout(150);
  const r = await text(w).evaluate(el => ({
    owned: (window as unknown as { __owned?: number }).__owned ?? null,
    tags: [...new Set([...el.querySelectorAll('*')].map(e => e.localName))].filter(t => /^(script|style|link|meta|base|iframe|object|embed|form|input|button|svg|math|details|video|audio)$/.test(t)),
    handlers: [...el.querySelectorAll('*')].flatMap(e => [...e.attributes]).filter(a => /^on|^srcset$|^background$|^class$/.test(a.name) || (a.name === 'id' && !a.value.startsWith('outlookout-'))).map(a => `${a.name}=${a.value}`),
    links: [...el.querySelectorAll('[href], [src]')].map(e => e.getAttribute('href') ?? e.getAttribute('src')!).filter(u => !/^(https?:|mailto:)/.test(u) ? !/^(blob:|data:image\/)/.test(u) : false),
    loads: [...el.querySelectorAll('img')].map(i => i.src).filter(s => /^https?:/.test(s)), css: [...el.querySelectorAll('[style]')].map(e => e.getAttribute('style')!).filter(s => /url\(|position|z-index|image-set/i.test(s)),
  }));
  assert.deepEqual(r, { owned: null, tags: [], handlers: [], links: [], loads: [], css: [] }, where);
}

test('hostile html cannot run or load anything: opened draft, paste, drop, quoted mail', async () => {
  const requests: string[] = [];
  const { w, id } = await open({ mode: 'new' });
  await call(main, 'compose.save', { id, accountId: (await call<Draft>(main, 'compose.load', id)).accountId, mode: 'new', sourceId: null, to: [{ name: '', address: 'someone@example.com' }], cc: [], bcc: [], subject: 'Hostile', html: HOSTILE, importance: 1, readReceipt: false });
  await w.close({ runBeforeUnload: false }).catch(() => {});
  await until('the window to go', async () => w.isClosed());
  const d = await reopen(id);
  d.on('request', r => requests.push(r.url()));
  await assertHarmless(d, 'opened draft');
  assert.ok(await text(d).getByRole('link', { name: 'fine' }).count(), 'ordinary links survive');
  await text(d).click();
  await paste(d, { 'text/html': HOSTILE, 'text/plain': 'x' }); await assertHarmless(d, 'paste');
  await text(d).evaluate((el, html) => { const t = new DataTransfer(); t.setData('text/html', html); const r = el.getBoundingClientRect(); el.dispatchEvent(new DragEvent('drop', { dataTransfer: t, bubbles: true, cancelable: true, clientX: r.x + 30, clientY: r.y + 20 })); }, HOSTILE);
  await assertHarmless(d, 'drop');
  // Pictures on the web stay in the message for the recipient even though they're never fetched here.
  await d.keyboard.press(`${MOD}+s`); await d.getByText(/^Draft saved/).waitFor();
  assert.match((await call<Draft>(main, 'compose.load', id)).html, /src="https:\/\/evil\.example\/track\.gif"/);
  assert.deepEqual(requests.filter(u => u.includes('evil')), []);
  await d.close({ runBeforeUnload: false }).catch(() => {});

  // The same message, received and answered.
  const r = await open({ mode: 'forward', sourceId: id }).catch(() => null);
  if (r) { r.w.on('request', x => requests.push(x.url())); await assertHarmless(r.w, 'quoted mail'); await call(main, 'compose.discard', r.id); await r.w.close({ runBeforeUnload: false }); }
  assert.ok(r, 'a forward opened');
  assert.deepEqual(requests.filter(u => u.includes('evil')), []);
  await call(main, 'compose.discard', id);
});

test('Word lists and Excel colours survive a paste', async () => {
  const { w, id } = await open({ mode: 'new' });
  await text(w).click();
  await paste(w, { 'text/html': `<html><head><style>p.MsoListParagraph{margin-left:36pt} .xl65{background:#FFFF00;border:.5pt solid windowtext}</style></head><body>
    <p class=MsoListParagraph style='text-indent:-18pt;mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>·<span>&nbsp;&nbsp;</span></span>First</p><p class=MsoListParagraph style='mso-list:l0 level2 lfo1'><span style='mso-list:Ignore'>o&nbsp;</span>Inside</p><p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>·</span>Second</p>
    <table><tr><td class=xl65>42</td></tr></table></body></html>` });
  const shape = await text(w).evaluate(el => ({ top: [...el.querySelector('ul')!.children].map(li => li.firstChild!.textContent!.trim()), nested: el.querySelector('ul ul li')?.textContent, cell: getComputedStyle(el.querySelector('td')!).backgroundColor }));
  assert.deepEqual(shape, { top: ['First', 'Second'], nested: 'Inside', cell: 'rgb(255, 255, 0)' });
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });
});

test('a pasted picture is stored as an attachment, shown again on reopening, and dropped if deleted', async () => {
  const { w, id } = await open({ mode: 'new' });
  await w.getByRole('textbox', { name: 'Subject' }).fill('Picture');
  await text(w).click(); await paste(w, {}, [{ name: 'image.png', type: 'image/png', b64: PNG }]);
  await text(w).locator('img[data-cid]').waitFor();
  await until('the attachment', async () => (await call<Draft>(main, 'compose.load', id)).attachments.length === 1);
  await w.keyboard.press(`${MOD}+s`);
  await until('the save', async () => /src="cid:/.test((await call<Draft>(main, 'compose.load', id)).html));
  assert.doesNotMatch((await call<Draft>(main, 'compose.load', id)).html, /blob:|data-cid/);
  assert.equal(await w.locator('.cw-files li').count(), 0, 'pictures in the text are not listed as attachments');
  await closeWindow(w); await gone(w);
  const again = await reopen(id);
  await until('the picture', async () => text(again).locator('img').evaluate(i => (i as HTMLImageElement).naturalWidth === 10).catch(() => false));
  await call(main, 'compose.discard', id); await again.close({ runBeforeUnload: false });
});

test('a draft that is only looked at stays exactly as it was saved', async () => {
  const { w, id } = await open({ mode: 'reply', sourceId: (await firstMail()).id }), source = () => call<string>(main, 'messages.source', id).catch(() => '');
  await text(w).pressSequentially('Half a thought'); await paste(w, {}, [{ name: 'image.png', type: 'image/png', b64: PNG }]); await text(w).locator('img[data-cid]').first().waitFor();
  await closeWindow(w); await gone(w); await until('the draft to be written', async () => /Half a thought/.test(await source()));
  const before = await source(), again = await reopen(id);
  await until('the picture', async () => text(again).locator('img').first().evaluate(i => (i as HTMLImageElement).naturalWidth === 10).catch(() => false));
  await text(again).click(); await again.keyboard.press('ArrowRight');
  await closeWindow(again); await gone(again); await new Promise(r => setTimeout(r, 700));
  assert.equal(await source(), before);
  await call(main, 'compose.discard', id);
});

/** What the next file dialog answers, in place of a person choosing something in it. */
const choose = (...filePaths: string[]) => app.evaluate(({ dialog }, filePaths) => { const real = dialog.showOpenDialog; Object.assign(dialog, { showOpenDialog: async () => { Object.assign(dialog, { showOpenDialog: real }); return { canceled: false, filePaths }; } }); }, filePaths);

test('files dropped on the window are attached; a promised attachment is asked about', async () => {
  const { w, id } = await open({ mode: 'new', to: [{ name: 'Ana', address: 'ana@example.com' }] });
  await w.getByRole('textbox', { name: 'Subject' }).fill('Plans');
  await text(w).click(); await text(w).pressSequentially('The plan is attached.');
  await w.keyboard.press(`${MOD}+Enter`);
  const forgot = w.getByRole('heading', { name: 'Did you forget an attachment?' }); await forgot.waitFor();
  // Enter is what a hurried person presses, so it must not send.
  assert.equal(await w.evaluate(() => document.activeElement?.textContent), 'Don’t send');
  await w.keyboard.press('Enter'); await forgot.waitFor({ state: 'detached' });
  // The file can be attached from there, and the message waits to be looked over.
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-attach-')), file = path.join(dir, 'chosen.txt'); writeFileSync(file, 'the plan');
  await choose(file); await w.keyboard.press(`${MOD}+Enter`); await w.getByRole('button', { name: 'Attach a file…' }).click();
  await w.locator('.cw-files').getByText('chosen.txt').waitFor(); await forgot.waitFor({ state: 'detached' });
  assert.equal((await call<MessageRow>(main, 'messages.get', id)).isDraft, true, 'it is still being written');
  await w.getByRole('button', { name: 'Remove chosen.txt' }).click(); await until('it to go', async () => !(await call<Draft>(main, 'compose.load', id)).attachments.length);
  rmSync(dir, { recursive: true, force: true });
  await w.locator('.cw-head').evaluate(el => { const d = new DataTransfer(); d.items.add(new File(['hello'], 'plan.txt', { type: 'text/plain' })); el.dispatchEvent(new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true })); });
  await w.locator('.cw-files').getByText('plan.txt').waitFor();
  assert.deepEqual((await call<Draft>(main, 'compose.load', id)).attachments.map(a => [a.name, a.size]), [['plan.txt', 5]]);
  await w.getByRole('button', { name: 'Remove plan.txt' }).click();
  await until('it to go', async () => !(await call<Draft>(main, 'compose.load', id)).attachments.length);
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });
});

test('an attached file can be opened, saved and removed before the message goes', async () => {
  const opened = () => app.evaluate(() => (globalThis as { opened?: string[] }).opened!);
  await app.evaluate(({ shell }) => { const g = globalThis as { opened?: string[]; realOpen?: unknown }; g.opened = []; g.realOpen = shell.openPath; Object.assign(shell, { openPath: async (f: string) => { g.opened!.push(f); return ''; } }); });
  const { w, id } = await open({ mode: 'new' }), drop = (...names: string[]) => w.locator('.cw-head').evaluate((el, names) => { const d = new DataTransfer(); for (const n of names) d.items.add(new File([`this is ${n}`], n)); el.dispatchEvent(new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true })); }, names);
  await drop('plan.pdf', 'setup.exe', 'notes.txt'); await until('the files', async () => await w.locator('.cw-file').count() === 3);
  const file = (n: string) => w.getByRole('button', { name: new RegExp(`^${n}`) }), focused = () => w.evaluate(() => document.activeElement?.querySelector('b')?.textContent ?? document.activeElement?.getAttribute('aria-label'));

  await file('plan.pdf').click(); await w.waitForTimeout(150);
  assert.deepEqual(await opened(), [], 'one click only selects');
  await file('plan.pdf').dblclick(); await until('the file to open', async () => (await opened()).length === 1);
  assert.equal(path.basename((await opened())[0]!), 'plan.pdf'); assert.equal(readFileSync((await opened())[0]!, 'utf8'), 'this is plan.pdf', 'what is opened is what will be sent');
  await w.keyboard.press('Enter'); await until('Enter to open it', async () => (await opened()).length === 2);

  // The same rule as for files other people send: what could start a program has to be saved first.
  await file('setup.exe').dblclick(); const menu = w.getByRole('menu'); await menu.waitFor();
  assert.equal(await menu.getByRole('menuitem', { name: 'Open' }).getAttribute('aria-disabled'), 'true');
  await assert.rejects(call(main, 'host.openAttached', id, (await call<Draft>(main, 'compose.load', id)).attachments[1]!.id), /could be unsafe/);
  await w.keyboard.press('Escape'); assert.equal((await opened()).length, 2);

  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-save-')), to = path.join(dir, 'kept.txt');
  await app.evaluate(({ dialog }, filePath) => { const real = dialog.showSaveDialog; Object.assign(dialog, { showSaveDialog: async () => { Object.assign(dialog, { showSaveDialog: real }); return { canceled: false, filePath }; } }); }, to);
  await file('notes.txt').click({ button: 'right' }); await w.getByRole('menuitem', { name: 'Save as…' }).click();
  await w.getByText(`Saved to ${to}`).waitFor(); assert.equal(readFileSync(to, 'utf8'), 'this is notes.txt'); rmSync(dir, { recursive: true, force: true });

  await file('setup.exe').focus(); await w.keyboard.press('Delete'); await until('it to go', async () => await w.locator('.cw-file').count() === 2);
  assert.equal(await focused(), 'notes.txt', 'the focus goes to the next file');
  await file('notes.txt').click({ button: 'right' }); await w.getByRole('menuitem', { name: 'Remove' }).click(); await until('it to go', async () => await w.locator('.cw-file').count() === 1);
  await until('the focus', async () => await focused() === 'plan.pdf');
  await w.keyboard.press('Backspace'); await until('the last one to go', async () => !await w.locator('.cw-file').count());
  assert.equal(await focused(), 'Message', 'and to the text when none are left');
  assert.deepEqual((await call<Draft>(main, 'compose.load', id)).attachments, []);
  await app.evaluate(({ shell }) => { Object.assign(shell, { openPath: (globalThis as { realOpen?: unknown }).realOpen }); });
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });
});

test('a file dropped the instant before sending still goes with the message', async () => {
  const { w, id } = await open({ mode: 'new', to: [{ name: '', address: 'ana@example.com' }] });
  await w.getByRole('textbox', { name: 'Subject' }).fill('Big plan');
  await w.locator('.cw-head').evaluate((el, mac) => {
    const d = new DataTransfer(); d.items.add(new File([new Uint8Array(12_000_000)], 'big.bin')); el.dispatchEvent(new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true }));
  }, process.platform === 'darwin');
  await gone(w);
  assert.deepEqual((await call<{ attachments: { name: string; size: number }[] }>(main, 'messages.get', id)).attachments.map(a => [a.name, a.size]), [['big.bin', 12_000_000]]);
  await main.getByText(/Message will be sent in \d+ s/).waitFor();
  await call(main, 'compose.recall', id);
  await main.getByText(/Message will be sent in \d+ s/).waitFor({ state: 'detached' });
  await call(main, 'compose.discard', id);
});

test('sending can be undone from the main window', async () => {
  await call(main, 'settings.set', { undoSendSeconds: 30 });
  const { w, id } = await open({ mode: 'new', to: [{ name: 'Ana', address: 'ana@example.com' }] });
  await text(w).click(); await text(w).pressSequentially('Lunch?');
  await w.keyboard.press(`${MOD}+Enter`);
  await w.getByRole('heading', { name: 'Send without a subject?' }).waitFor();
  await w.getByRole('button', { name: 'Send anyway' }).click(); await gone(w);
  await main.getByText(/Message will be sent in \d+ s/).waitFor();
  const [back] = await Promise.all([app.waitForEvent('window'), main.locator('.toast').getByRole('button', { name: 'Undo' }).click()]);
  watch(back); await text(back).waitFor();
  assert.equal((await text(back).innerText()).trim(), 'Lunch?');
  assert.deepEqual(await back.locator('.cw-token > span').allInnerTexts(), ['Ana']);
  await call(main, 'compose.discard', Number(new URL(back.url()).searchParams.get('id')) || id); await back.close({ runBeforeUnload: false });
});

test('a message can be sent later: it waits in the Outbox, says when it goes, and the time can be changed or the message taken back', async () => {
  const outbox = (await folder('outbox')).find(f => f.name === 'Outbox')!, sendAt = async () => (await call<MessageRow | null>(main, 'messages.get', id))?.sendAt;
  const { w, id } = await open({ mode: 'new', to: [{ name: 'Ana', address: 'ana@example.com' }] }), dialog = w.locator('dialog[open]');
  await text(w).click(); await text(w).pressSequentially('Happy new year!');
  // The same questions as for ordinary mail come first.
  await w.getByRole('button', { name: 'More ways to send' }).click(); await w.getByRole('menuitem', { name: 'Send later…' }).click();
  await w.getByRole('heading', { name: 'Send without a subject?' }).waitFor(); await w.keyboard.press('Enter'); await dialog.waitFor({ state: 'detached' });
  await w.getByRole('textbox', { name: 'Subject' }).fill('New year');
  await w.getByRole('tab', { name: 'Options' }).click(); await w.locator('.ribbon').getByRole('button', { name: 'Delay Delivery' }).click();
  await dialog.getByText(/has to be open on this computer/).waitFor(); await w.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' });
  assert.equal(await sendAt(), undefined, 'cancelled: still being written'); assert.ok(!w.isClosed());
  await w.locator('.ribbon').getByRole('button', { name: 'Delay Delivery' }).click(); await dialog.getByText('Another time').waitFor();
  await dialog.getByRole('textbox', { name: 'Date' }).fill('1/1/2020'); await w.keyboard.press('Enter');
  await dialog.getByText('That time has already passed').waitFor(); assert.ok(await dialog.getByRole('button', { name: 'Send later' }).isDisabled());
  const year = new Date().getFullYear() + 1, day = new Date(year, 0, 5); // a fixed day, whatever today is
  await dialog.getByRole('textbox', { name: 'Date' }).fill(await w.evaluate(t => new Intl.DateTimeFormat(undefined, { dateStyle: 'short' }).format(t), day.getTime())); await w.keyboard.press('Enter');
  await dialog.getByRole('combobox', { name: 'Time' }).fill('09:15'); await w.keyboard.press('Enter');
  await dialog.locator('[role=status]').getByText('5 January').or(dialog.locator('[role=status]').getByText('January 5')).waitFor();
  await dialog.getByRole('button', { name: 'Send later' }).click(); await gone(w);
  assert.equal(await sendAt(), new Date(year, 0, 5, 9, 15).getTime());
  await main.getByText(/Your message will be sent on .*Until then it waits in the Outbox/).waitFor();

  const box = main.locator('.mw-line').filter({ has: main.getByText('Outbox', { exact: true }) }).first();
  await main.evaluate(() => { for (const b of document.querySelectorAll<HTMLElement>('[role=treeitem][aria-expanded=false]')) b.click(); });
  await box.click(); const row = main.locator(`#m-${id}`); await row.getByText(/^Goes on /).waitFor(); assert.match((await row.getAttribute('aria-label'))!, /Goes on /);
  await row.click(); const bar = main.locator('.mw-infobar', { hasText: 'This message will be sent on' }); await bar.waitFor();
  // Deleting it means it never goes, so that is asked first and never called moving to Deleted Items.
  const asked = await app.evaluate(({ dialog }) => { const g = globalThis as { asked?: string }, real = dialog.showMessageBox; Object.assign(dialog, { showMessageBox: async (...a: unknown[]) => { g.asked = (a.at(-1) as { message: string }).message; Object.assign(dialog, { showMessageBox: real }); return { response: 1 }; } }); return true; });
  assert.ok(asked); await main.keyboard.press('Delete'); await until('the question', () => app.evaluate(() => (globalThis as { asked?: string }).asked)); assert.equal(await app.evaluate(() => (globalThis as { asked?: string }).asked), 'Delete this message without sending?'); assert.ok(await exists(id));
  await bar.getByRole('button', { name: 'Change the time…' }).click(); const change = main.locator('dialog[open]');
  assert.equal(await change.getByRole('combobox', { name: 'Time' }).inputValue().then(v => /9:15/.test(v)), true, 'starts from the time it has');
  await change.getByText('Tomorrow morning').click(); await change.getByRole('button', { name: 'Change' }).click();
  await main.locator('.mw-infobar', { hasText: 'This message will be sent tomorrow at' }).waitFor(); await row.getByText(/^Goes tomorrow at /).waitFor();
  const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(8, 0, 0, 0); assert.equal(await sendAt(), t.getTime());

  const [back] = await Promise.all([app.waitForEvent('window'), main.getByRole('button', { name: 'Stop and edit' }).click()]); watch(back); await text(back).waitFor();
  assert.equal((await call<MessageRow>(main, 'messages.get', id)).isDraft, true); assert.equal((await text(back).innerText()).trim(), 'Happy new year!');
  await back.getByRole('button', { name: 'More ways to send' }).click(); await back.getByRole('menuitem', { name: 'Send later…' }).click(); await back.locator('dialog[open]').getByRole('button', { name: 'Send later' }).click(); await gone(back);
  await row.click(); await main.getByRole('button', { name: 'Send now' }).click(); await until('it to go', async () => (await call<MessageRow>(main, 'messages.get', id)).folderId !== outbox.id);
  await call(main, 'messages.delete', [id], true); await main.locator('.mw-line').filter({ has: main.getByText('All Inboxes', { exact: true }) }).first().click();
});

test('nothing jumps or gets in the way while people and files are added', async () => {
  await app.context().addInitScript(() => { const w = window as unknown as { built: number; moved: string[] }, seen = new WeakSet<Element>(); w.built = 0; w.moved = [];
    new MutationObserver(() => { for (const e of document.querySelectorAll('.cw')) if (!seen.has(e)) { seen.add(e); w.built++; } }).observe(document, { childList: true, subtree: true });
    document.addEventListener('animationstart', e => w.moved.push((e.target as Element).className), true); });
  const { w, id } = await open({ mode: 'new', to: [{ name: 'Ana', address: 'ana@example.com' }] });
  await w.waitForTimeout(300);
  assert.deepEqual(await w.evaluate(() => { const x = window as unknown as { built: number; moved: string[] }; return [x.built, x.moved.filter(c => c.includes('cw-token'))]; }), [1, []], 'the window appears once, with its people already there');
  const to = w.getByRole('combobox', { name: 'To', exact: true }), top = async (l = to) => (await l.boundingBox())!.y, was = await top();

  // A list that opens under a resting mouse still offers the best match first.
  await to.fill('o'); await w.locator('.cw-suggest li').nth(1).waitFor();
  const first = await w.locator('.cw-suggest b').first().innerText(), second = (await w.locator('.cw-suggest li').nth(1).boundingBox())!;
  await to.fill(''); await w.mouse.move(second.x + 60, second.y + 12);
  await to.pressSequentially('o'); await w.locator('.cw-suggest').waitFor(); await w.waitForTimeout(300);
  await w.keyboard.press('Enter'); await w.keyboard.type('nobody;');
  assert.deepEqual(await w.locator('.cw-token > span').allInnerTexts(), ['Ana', first, 'nobody'], 'keys pressed while a name is still arriving are kept');

  await w.keyboard.press(`${MOD}+Enter`); await w.locator('.cw-notice.bad').waitFor();
  assert.equal(await top(), was, 'a warning does not move the box being typed in');
  await w.getByRole('button', { name: /^nobody/ }).focus(); await w.keyboard.press('Delete');
  assert.equal(await top(), was);

  await text(w).click(); for (let i = 0; i < 30; i++) { await w.keyboard.type(`line ${i}`); await w.keyboard.press('Enter'); } await w.keyboard.type('here');
  const line = text(w).getByText('here'), y = await top(line);
  const drop = (name: string) => w.locator('.cw-head').evaluate((el, name) => { const d = new DataTransfer(); d.items.add(new File(['x'], name)); el.dispatchEvent(new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true })); }, name);
  await drop('plan.txt'); await w.keyboard.type(' and on'); await w.getByText('plan.txt').waitFor();
  assert.equal(await top(line), y, 'a new file does not move the line being written');
  assert.match(await text(w).innerText(), /here and on/);
  await w.getByRole('button', { name: 'Remove plan.txt' }).click(); await w.getByText('plan.txt').waitFor({ state: 'detached' });
  assert.equal(await top(line), y);
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });
});

test('a reply that goes somewhere other than the sender says so, and shows the real address', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-eml-')), mail = (n: string, heads: string[]) => { const f = path.join(dir, `${n}.eml`); writeFileSync(f, [...heads, `Subject: Reply test ${n}`, `Message-ID: <${n}@reply.example>`, 'Date: Tue, 22 Dec 2026 10:00:00 +1000', '', 'Hello'].join('\r\n')); return f; };
  const files = [
    mail('trick', ['From: "PayPal" <service@paypal.com>', 'To: you@harrowfinch.example', 'Reply-To: "\u202Eservice@paypal.com" <drop@evil.example>']),
    mail('list', ['From: Ann <ann@example.com>', 'To: gardeners@lists.example', 'List-Id: <gardeners.lists.example>', 'Reply-To: Gardeners <gardeners@lists.example>']),
    mail('plain', ['From: Ann <ann@example.com>', 'To: you@harrowfinch.example', 'Reply-To: Ann at work <Ann@example.com>']),
  ];
  // Only files picked in a dialog are read, so pick them. The stand-in puts the real dialog back as it is used.
  await choose(...files);
  await call(main, 'host.pickFiles', 'eml'); await call(main, 'import.start', 'eml', files);
  const find = async (n: string) => { for (const f of await call<Folder[]>(main, 'folders.list')) if (f.name === 'Imported messages') return (await inFolder(f.id)).find(m => m.subject === `Reply test ${n}`); };
  const reply = async (n: string) => { await until(`${n} to arrive`, () => find(n), 15_000); return open({ mode: 'reply', sourceId: (await find(n))!.id }); };
  const said = (w: Page) => w.locator('.cw-notice').allInnerTexts(), shut = async (w: Page, id: number) => { await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false }); };

  const a = await reply('trick');
  assert.deepEqual(await a.w.locator('.cw-token > span').allInnerTexts(), ['service@paypal.com', '<drop@evil.example>']);
  assert.deepEqual(await said(a.w), ['Replies to this message go to drop@evil.example, not to the sender.']);
  assert.equal(await a.w.locator('.cw-notice.bad').count(), 0);
  assert.match(await a.w.getByRole('combobox', { name: 'From' }).locator('option:checked').innerText(), /<you@harrowfinch\.example>/, 'imported mail is answered from the account it was sent to');
  await a.w.getByRole('combobox', { name: 'To', exact: true }).fill('service@paypal.com;'); await a.w.keyboard.press(`${MOD}+s`);
  await a.w.getByRole('combobox', { name: 'To', exact: true }).press('Enter');
  assert.deepEqual(await said(a.w), ['Replies to this message go to drop@evil.example, as well as to the sender.']);
  await a.w.getByRole('button', { name: /drop@evil/ }).focus(); await a.w.keyboard.press('Delete');
  assert.deepEqual(await said(a.w), []);
  await shut(a.w, a.id);

  const b = await reply('list');
  assert.deepEqual(await said(b.w), ['Replies to this message go to gardeners@lists.example, not to the sender.']);
  assert.equal(await b.w.locator('.cw-token').innerText(), 'Gardeners');
  await shut(b.w, b.id);
  const c = await reply('plain'); assert.deepEqual(await said(c.w), []); await shut(c.w, c.id);
  rmSync(dir, { recursive: true, force: true });
});

/** Answer some calls ourselves, for things the sample mailbox can't do. Returns a function that puts it back. */
async function pretend(answers: Record<string, unknown>) {
  await app.evaluate(({ ipcMain }, answers) => {
    const map = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers, real = map.get('call')!;
    (globalThis as { realCall?: unknown }).realCall = real; ipcMain.removeHandler('call');
    const kept: unknown[] = []; (globalThis as { kept?: unknown }).kept = kept; // Electron refuses a call as soon as nothing holds on to its answer any more
    ipcMain.handle('call', (e, m: string, a: unknown[]) => { if (!(m in answers)) return real(e, m, a); const v = (answers as Record<string, unknown>)[m]; if (v === 'never') return new Promise(answer => kept.push(answer)); if (typeof v === 'string' && v.startsWith('fail:')) throw new Error(v.slice(5)); return v; });
  }, answers);
  return () => app.evaluate(({ ipcMain }) => { ipcMain.removeHandler('call'); ipcMain.handle('call', (globalThis as unknown as { realCall: (...a: unknown[]) => unknown }).realCall); });
}

test('people picked from the address book, dragged to Cc, and a new From are all saved', async () => {
  const { w, id } = await open({ mode: 'new' });
  await w.getByRole('button', { name: 'To…' }).click();
  const people = w.locator('.names [role=option]').filter({ hasNotText: 'Group,' }); await people.first().click(); await people.nth(2).click({ modifiers: [MOD] });
  await w.getByRole('button', { name: 'To →' }).click(); await w.getByRole('button', { name: 'OK', exact: true }).click();
  assert.equal(await w.locator('.cw-token').count(), 2);
  await w.locator('.cw-token').first().dragTo(w.getByRole('combobox', { name: 'Cc', exact: true }));
  const from = w.getByRole('combobox', { name: 'From' }), other = await from.locator('option').nth(1).getAttribute('value');
  await from.selectOption(other); await w.keyboard.press(`${MOD}+s`);
  await until('the save', async () => { const d = await call<Draft>(main, 'compose.load', id); return d.to.length === 1 && d.cc.length === 1 && d.accountId === other; });
  // Discarding asks first, because there is something to lose.
  await w.getByRole('tab', { name: 'Options' }).click(); await w.locator('.ribbon').getByRole('button', { name: 'Discard' }).click();
  await w.locator('dialog[open]').getByRole('button', { name: 'Discard' }).click(); await gone(w);
  await until('the draft to go', async () => !await exists(id));
});

test('a group is chosen like a person, and everyone in it is added once', async () => {
  const p = (name: string) => ({ name, address: `${name.toLowerCase()}@example.com` }), id = (await call<{ id: number }>(main, 'groups.save', { name: 'Quarry visit', members: [p('Ana'), p('Ben'), p('Cleo')] })).id;
  const { w } = await open({ mode: 'new', to: [p('Ben')] }), box = (n: string) => w.getByRole('combobox', { name: n, exact: true }), tokens = (n: string) => w.locator('.cw-row').filter({ has: box(n) }).locator('.cw-token').evaluateAll(all => all.map(e => e.getAttribute('aria-label')!.split(' ')[0]));
  // From the suggestions, while typing.
  await box('To').pressSequentially('visi'); await w.getByRole('option', { name: /Quarry visit.*3 people: Ana, Ben, Cleo/ }).waitFor(); await w.keyboard.press('ArrowUp'); await w.keyboard.press('Enter');
  assert.deepEqual(await tokens('To'), ['Ben', 'Ana', 'Cleo'], 'who was there already isn\'t added again');
  // By its whole name, without waiting for anything.
  await box('Cc').fill('quarry VISIT'); await w.keyboard.press(';'); await until('the group', async () => (await tokens('Cc')).join() === 'Ana,Ben,Cleo');
  // From the address book.
  await w.getByRole('button', { name: 'Cc…' }).click(); await w.getByRole('combobox', { name: 'Search your address book' }).fill('quarry'); const row = w.locator('.names [role=option]', { hasText: 'Quarry visit' }); await row.getByText('Group, 3 people').waitFor(); await row.click();
  await w.getByRole('button', { name: 'Bcc →' }).click(); await w.getByRole('button', { name: 'OK', exact: true }).click(); await until('Bcc', async () => (await tokens('Bcc')).join() === 'Ana,Ben,Cleo');
  await call(main, 'groups.delete', id); await w.close({ runBeforeUnload: false });
});

test('the signature follows the From account, unless the person changed it or took it out', async () => {
  const [a, b] = (await call<{ id: string; email: string }[]>(main, 'accounts.list')).filter(x => x.email) as [{ id: string; email: string }, { id: string; email: string }];
  const signatures = [{ id: 'a', name: 'Studio', html: `<div>Robin, <a href="https://studio.example/">studio</a></div><div><img src="data:image/png;base64,${PNG}" alt="logo" width="10"></div>` }, { id: 'b', name: 'Home', html: '<div>Love,</div><div>Robin</div>' }];
  await call(main, 'settings.set', { signatures, signatureFor: { [a.id]: { new: 'a', reply: null }, [b.id]: { new: 'b', reply: 'b' } } });
  const signed = (w: Page) => w.locator('#outlookout-signature').allInnerTexts().then(x => x.map(s => s.trim().replace(/\s+/g, ' '))), from = (w: Page) => w.getByRole('combobox', { name: 'From' });
  let { w, id } = await open({ mode: 'new', accountId: a.id });
  assert.deepEqual(await signed(w), ['Robin, studio']);
  await from(w).selectOption(b.id); assert.deepEqual(await signed(w), ['Love, Robin']);
  await from(w).selectOption(a.id); assert.deepEqual(await signed(w), ['Robin, studio']); assert.equal(await w.locator('#outlookout-signature img').count(), 1);
  await text(w).click(); await w.keyboard.press(`${MOD}+${process.platform === 'darwin' ? 'ArrowUp' : 'Home'}`); await w.keyboard.type('Above it');
  await closeWindow(w); await gone(w);
  // Its picture and links are kept in another way by now, and it still counts as the one that was put there.
  w = await reopen(id); assert.deepEqual(await signed(w), ['Robin, studio']);
  await from(w).selectOption(b.id); assert.deepEqual(await signed(w), ['Love, Robin']); assert.match(await text(w).innerText(), /Above it/);
  await w.locator('#outlookout-signature div').last().click(); await w.keyboard.press('End'); await w.keyboard.type(' and the dog');
  await from(w).selectOption(a.id); assert.deepEqual(await signed(w), ['Love, Robin and the dog'], 'one they changed stays');
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });

  ({ w, id } = await open({ mode: 'new', accountId: a.id }));
  await w.locator('.ribbon').getByRole('button', { name: 'Signature' }).click(); await w.getByRole('menuitem', { name: 'No signature' }).click();
  await from(w).selectOption(b.id); assert.deepEqual(await signed(w), [], 'taken out stays out');
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });

  // A reply from an account without one gets the other account's when it is sent from there, above the quoted message.
  const mail = (await call<MessageRow[]>(main, 'messages.page', { folder: (await folder('inbox')).find(f => f.accountId === a.id)!.id, filter: 'all', sort: 'date', desc: true }, 0, 1))[0]!;
  ({ w, id } = await open({ mode: 'reply', sourceId: mail.id })); assert.deepEqual(await signed(w), []);
  await from(w).selectOption(b.id); assert.deepEqual(await signed(w), ['Love, Robin']); assert.ok(await w.evaluate(() => document.querySelector('#outlookout-signature')!.compareDocumentPosition(document.querySelector('#outlookout-quote')!) & Node.DOCUMENT_POSITION_FOLLOWING));
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });

  // Chosen under Options, for each account.
  await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) w.webContents.send('event', { type: 'command', command: 'dialog:options {"page":"compose"}' }); });
  await main.getByRole('combobox', { name: `Signature for replies and forwards from ${a.email}` }).selectOption({ label: 'Studio' });
  await until('the choice', async () => (await call<{ signatureFor: Record<string, unknown> }>(main, 'settings.get')).signatureFor[a.id] && JSON.stringify((await call<{ signatureFor: Record<string, unknown> }>(main, 'settings.get')).signatureFor[a.id]) === '{"new":"a","reply":"a"}');
  await main.getByRole('combobox', { name: 'Signature to edit' }).selectOption({ label: 'Studio' }); await main.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await until('it to be out of use', async () => JSON.stringify((await call<{ signatureFor: Record<string, unknown> }>(main, 'settings.get')).signatureFor[a.id]) === '{"new":null,"reply":null}');
  await main.keyboard.press('Escape'); await call(main, 'settings.set', { signatures: [], signatureFor: {} });
});

test('replying to a crowd is checked first', async () => {
  const { w, id } = await open({ mode: 'replyAll', sourceId: (await firstMail()).id }), d = await call<Draft>(main, 'compose.load', id);
  await call(main, 'compose.save', { ...d, subject: 'Crowd', cc: Array.from({ length: 30 }, (_, i) => ({ name: '', address: `p${i}@example.com` })) });
  await w.close({ runBeforeUnload: false }).catch(() => {}); await gone(w);
  const again = await reopen(id);
  await again.getByRole('button', { name: 'Send', exact: true }).click();
  await again.getByRole('heading', { name: /Reply to all 3\d people\?/ }).waitFor();
  await again.getByRole('button', { name: 'Don’t send' }).click();
  assert.ok(await exists(id));
  await call(main, 'compose.discard', id); await again.close({ runBeforeUnload: false });
});

test('adding an account explains what went wrong next to the right box', async () => {
  const server = { host: 'imap.example.com', port: 993, security: 'tls', username: 'me@example.com' };
  let back = await pretend({ 'accounts.detect': { kind: 'imap', provider: 'Example', config: { imap: server, smtp: { ...server, host: 'smtp.example.com' } } }, 'accounts.addImap': 'fail:That password wasn’t accepted.' });
  await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) w.webContents.send('event', { type: 'command', command: 'dialog:add-account' }); });
  const d = main.locator('dialog[open]');
  await d.getByLabel('Email address').fill('nope'); await main.keyboard.press('Enter'); await d.getByText('Enter your full email address').waitFor();
  await d.getByLabel('Email address').fill('me@example.com'); await main.keyboard.press('Enter');
  await d.getByLabel('Password').fill('wrong'); await main.keyboard.press('Enter');
  await d.locator('.field', { hasText: 'Password' }).getByText('That password wasn’t accepted.').waitFor();
  assert.ok(!await d.getByLabel('Server').first().isVisible(), 'server settings stay out of the way');
  await back(); back = await pretend({ 'accounts.addImap': 'fail:Couldn’t reach imap.example.com. Check the server name.' });
  await d.getByRole('button', { name: 'Sign in' }).click(); await d.getByText('Couldn’t reach imap.example.com').waitFor();
  assert.ok(await d.getByLabel('Server').first().isVisible(), 'server settings open when they are the problem');
  await back(); back = await pretend({ 'accounts.detect': { kind: 'microsoft', provider: 'Microsoft 365', config: {} }, 'accounts.addOAuth': 'never' });
  await d.getByRole('button', { name: 'Back' }).click(); await d.getByRole('button', { name: 'Continue' }).click();
  await d.getByRole('button', { name: 'Sign in with Microsoft' }).click(); await d.getByText('Finish signing in in your browser').waitFor();
  await d.getByRole('button', { name: 'Cancel' }).click(); await d.getByRole('button', { name: 'Sign in with Microsoft' }).waitFor();
  await main.keyboard.press('Escape'); await back();
});

test('a message that could not be sent is reported in the main window', async () => {
  const { w, id } = await open({ mode: 'new', to: [{ name: '', address: 'ana@example.com' }] });
  await w.getByRole('textbox', { name: 'Subject' }).fill('Stuck'); await w.keyboard.press(`${MOD}+Enter`); await gone(w);
  const m = await call<object>(main, 'messages.get', id);
  const back = await pretend({ 'messages.get': { ...m, outbox: { state: 'failed', error: 'The server refused the address ana@example.com.', sendAfter: 0 } } });
  await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) w.webContents.send('event', { type: 'folders' }); });
  await main.getByText('“Stuck” wasn’t sent. The server refused the address ana@example.com.').waitFor();
  await back(); await call(main, 'compose.recall', id); await call(main, 'compose.discard', id);
});

test('formatting, links and lists', async () => {
  const { w, id } = await open({ mode: 'new' });
  await text(w).click();
  await text(w).pressSequentially('Look'); await w.keyboard.press(`${MOD}+a`); await w.keyboard.press(`${MOD}+b`);
  await until('bold', async () => await w.getByRole('button', { name: 'Bold', exact: true }).first().getAttribute('aria-pressed') === 'true');
  await w.getByRole('button', { name: 'Font size' }).or(w.locator('button[title="Font size"]')).first().click(); await w.getByRole('menuitemcheckbox', { name: '18', exact: true }).click();
  await w.keyboard.press('End'); await w.keyboard.press('Enter'); await w.keyboard.press(`${MOD}+b`);
  await text(w).pressSequentially('see www.example.com now'); await w.keyboard.press('Enter'); await text(w).pressSequentially('- milk'); await w.keyboard.press('Enter'); await text(w).pressSequentially('eggs');
  const html = await text(w).innerHTML();
  assert.match(html, /font-size: 18pt/); assert.match(html, /<a href="https:\/\/www\.example\.com\/"[^>]*>www\.example\.com<\/a>/); assert.match(html, /<ul>.*milk.*eggs.*<\/ul>/s);
  assert.equal(await text(w).locator('a').innerText(), 'www.example.com', 'typing after a link is not part of it');
  await w.keyboard.press(`${MOD}+k`);
  await w.getByLabel('Text to display').fill('our site'); await w.getByLabel('Address').fill('javascript:alert(1)'); await w.keyboard.press('Enter');
  await w.getByText('Enter a web address').waitFor();
  await w.getByLabel('Address').fill('example.org'); await w.keyboard.press('Enter');
  await text(w).getByRole('link', { name: 'our site' }).waitFor();
  assert.equal(await text(w).getByRole('link', { name: 'our site' }).getAttribute('href'), 'https://example.org/');
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });
});

test('the next words get what was chosen for them, also after Clear formatting and with buttons and shortcuts mixed', async () => {
  const { w, id } = await open({ mode: 'new' }), press = (name: string) => w.getByRole('button', { name, exact: true }).first().click(); await text(w).click();
  const typed = async (what: string) => { await w.keyboard.type(what); return text(w).evaluate((el, what) => { const all = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); while (all.nextNode()) if (all.currentNode.textContent!.includes(what)) { const s = getComputedStyle(all.currentNode.parentElement!); return `${Number(s.fontWeight) > 500 ? 'bold ' : ''}${s.fontStyle === 'italic' ? 'italic' : ''}`.trim() || 'plain'; } return 'not there'; }, what.trim()); };
  assert.equal(await typed('one '), 'plain'); await press('Bold'); await press('Clear formatting'); assert.equal(await typed('cleared '), 'plain');
  await press('Bold'); await w.keyboard.press(`${MOD}+b`); await press('Italic'); assert.equal(await typed('slanted'), 'italic', 'the shortcut took bold off again');
  await w.keyboard.press(`${MOD}+i`); assert.equal(await typed(' two '), 'plain'); await w.keyboard.press(`${MOD}+b`); await press('Italic'); assert.equal(await typed('both'), 'bold italic', 'the shortcut counts, too, when a button follows');
  await call(main, 'compose.discard', id); await w.close({ runBeforeUnload: false });
});

test('every dialog opens, takes the focus, and closes with Escape', async () => {
  const inbox = (await folder('inbox'))[0]!, m = await firstMail();
  const all: [string, object?][] = [['add-account'], ['options'], ['options', { page: 'appearance' }], ['options', { page: 'compose' }], ['rules'], ['rules', { fromMessage: m.id }], ['categories'], ['new-folder', { accountId: inbox.accountId, parentId: null }], ['rename-folder', { id: inbox.id }], ['move-to', { ids: [m.id] }], ['health'], ['reauth', { accountId: inbox.accountId }], ['shortcuts'], ['about'], ['import'], ['export', { folderId: inbox.id }], ['recipients', {}], ['send-later'], ['send-later', { at: Date.now() + 7 * 86_400_000 }]];
  for (const [name, props] of all) {
    await app.evaluate(({ BrowserWindow }, c) => { for (const w of BrowserWindow.getAllWindows()) w.webContents.send('event', { type: 'command', command: c }); }, `dialog:${name}${props ? ` ${JSON.stringify(props)}` : ''}`);
    const d = main.locator('dialog[open]'); await d.waitFor();
    await until(`${name}: focus to start on something useful`, () => d.evaluate(e => e.contains(document.activeElement) && document.activeElement?.getAttribute('aria-label') !== 'Close'));
    await main.keyboard.press('Escape'); await until(`${name} to close`, async () => !await d.count());
  }
});

test('a theme made from one colour is saved, worn and readable', async () => {
  await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) w.webContents.send('event', { type: 'command', command: 'dialog:options {"page":"appearance"}' }); });
  await main.getByRole('radio', { name: 'Clermont Digital' }).check();
  await until('the theme', async () => await main.evaluate(() => document.documentElement.dataset.theme) === 'clermont-digital');
  await until('the font', () => main.evaluate(async () => { await document.fonts.load('600 18px Poppins'); return document.fonts.check('600 18px Poppins') && [...document.fonts].some(f => f.family === 'Poppins' && f.status === 'loaded'); }));
  await main.getByRole('button', { name: 'Make your own…' }).click();
  await main.getByLabel('Name').fill('Beach'); await main.locator('.maker-row input[type=color]').fill('#f5c518');
  assert.equal(await main.getByText('Some text will be hard to read').count(), 0);
  await main.getByRole('button', { name: 'Edit every colour' }).click(); await main.getByLabel('Text', { exact: true }).fill('#eeeeee');
  await main.getByText('Some text will be hard to read').waitFor();
  await main.getByRole('button', { name: 'Fix these' }).click(); await until('the warning to go', async () => !await main.getByText('Some text will be hard to read').count());
  await main.getByRole('button', { name: 'Save theme' }).click();
  await until('the saved theme', async () => { const s = await call<{ theme: string; customThemes: { id: string }[] }>(main, 'settings.get'); return s.theme === 'custom-beach' && s.customThemes.length === 1; });
  await main.getByRole('button', { name: 'Delete Beach' }).click(); await main.locator('dialog[open]').last().getByRole('button', { name: 'Delete', exact: true }).click();
  await until('it to go', async () => (await call<{ customThemes: unknown[] }>(main, 'settings.get')).customThemes.length === 0);
  await main.keyboard.press('Escape'); await call(main, 'settings.set', { theme: 'colorful' });
});

test('quitting the program straight after typing loses nothing', async () => {
  const { w, id } = await open({ mode: 'new' });
  await w.getByRole('textbox', { name: 'Subject' }).fill('Quit'); await text(w).click(); await text(w).pressSequentially('Written a moment before quitting');
  const closed = new Promise<void>(r => app.once('close', () => r()));
  await app.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); }); await closed;
  ({ app, page: main } = await launch({ data })); watch(main); await main.locator('.ribbon').waitFor();
  assert.match((await call<Draft>(main, 'compose.load', id)).html, /Written a moment before quitting/);
  await call(main, 'compose.discard', id);
});

test('no script errors along the way', () => assert.deepEqual(problems, []));
