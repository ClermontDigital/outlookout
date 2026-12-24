import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import type { Account, AutomaticReplies, Settings } from '../../src/shared/types.ts';
import { launch } from './app.ts';

// Automatic replies in the real window. The sample accounts can have them; for what only a server can do, the engine's answers are replaced.
let app: ElectronApplication, page: Page, data: string, work: Account, home: Account;
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const reply = (p: Partial<AutomaticReplies> = {}): AutomaticReplies => ({ status: 'on', start: null, end: null, outsiders: 'none', inside: '<p>Away</p>', outside: '', ...p });
const state = (a: Account) => call<AutomaticReplies>('replies.get', a.id);
const dialog = () => page.getByRole('dialog', { name: /^Automatic Replies/ }), bars = () => page.locator('.mw-replies-bar'), text = (where: 'inside' | 'outside') => dialog().getByRole('textbox', { name: `Reply to people ${where}` });
const focused = () => page.evaluate(() => { const e = document.activeElement as HTMLElement; return e.closest('label')?.textContent || e.getAttribute('aria-label') || e.textContent!.slice(0, 40); });
const open = async (a: Account, ready = true) => { await tell({ type: 'command', command: `dialog:replies ${JSON.stringify({ accountId: a.id })}` }); if (ready) await dialog().getByRole('radio', { name: 'Do not send' }).waitFor(); };
const tell = (e: object) => app.evaluate(({ BrowserWindow }, e) => { for (const w of BrowserWindow.getAllWindows()) w.webContents.send('event', e); }, e);
const ok = () => dialog().getByRole('button', { name: 'OK' }).click(), gone = () => dialog().waitFor({ state: 'detached' });

/** From now on this is what the engine says when asked. hold: not until letGo(). Asking without an answer puts the real one back. */
const instead = (method: string, answer?: { value?: unknown; error?: string; hold?: boolean }) => app.evaluate((_, [method, answer]) => {
  const g = globalThis as unknown as { instead: Record<string, typeof answer>; asked: [string, unknown[]][] };
  if (answer) g.instead[method] = answer; else delete g.instead[method]; g.asked = g.asked.filter(x => x[0] !== method);
}, [method, answer] as const);
const letGo = () => app.evaluate(() => { const g = globalThis as unknown as { waiting: (() => void)[] }; for (const f of g.waiting.splice(0)) f(); });
const asked = (method: string) => app.evaluate((_, m) => (globalThis as unknown as { asked: [string, unknown[]][] }).asked.filter(x => x[0] === m).map(x => x[1]), method);
async function standIn() {
  await app.evaluate(async ({ ipcMain }) => {
    type Handler = (e: unknown, method: string, args: unknown[]) => unknown; const g = globalThis as unknown as { instead: Record<string, { value?: unknown; error?: string; hold?: boolean } | undefined>; asked: [string, unknown[]][]; waiting: (() => void)[] };
    g.instead = {}; g.asked = []; g.waiting = [];
    const all = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers; while (!all.has('call')) await new Promise(r => setTimeout(r, 10));
    const real = all.get('call')!; ipcMain.removeHandler('call');
    ipcMain.handle('call', async (e, method: string, args: unknown[]) => {
      const x = g.instead[method]; if (!x) return real(e, method, args);
      g.asked.push([method, args]); if (x.hold) await new Promise<void>(r => g.waiting.push(r)); if (x.error) throw new Error(x.error); return x.value;
    });
  });
}
async function start() {
  ({ app, page, data } = await launch(data ? { data } : {})); await standIn();
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor(); [work, home] = (await call<Account[]>('accounts.list')).filter(a => a.email) as [Account, Account];
}
before(start); after(() => app?.close());
// One that fails leaves nothing behind for the next.
afterEach(async () => { await app.evaluate(() => { const g = globalThis as unknown as { instead: object; waiting: (() => void)[] }; g.instead = {}; for (const f of g.waiting.splice(0)) f(); }); for (let i = 0; i < 3 && await page.locator('dialog[open]:not(.ghost), .backstage').count(); i++) await page.keyboard.press('Escape'); });

test('set as in Outlook, from File: a time range, and a text for people outside', async () => {
  await page.getByRole('button', { name: 'File', exact: true }).or(page.getByRole('tab', { name: 'File', exact: true })).first().click();
  const tile = page.locator('.backstage').getByRole('button', { name: `Automatic Replies ${work.email}` }); assert.match((await tile.innerText()).replace(/\s+/g, ' '), /Let people know when you’re away/); await tile.click();
  const d = dialog(); await d.getByRole('radio', { name: 'Do not send' }).waitFor(); assert.equal(await d.getByRole('heading').innerText(), `Automatic Replies – ${work.email}`); await until('the focus', async () => await focused() === 'Do not send automatic replies');
  // Everything below is grey until they are switched on.
  assert.ok(await d.getByLabel('Only send during').isDisabled()); assert.equal(await text('inside').getAttribute('contenteditable'), 'false'); await page.keyboard.press('ArrowDown'); assert.ok(await d.getByRole('radio', { name: 'Send automatic replies', exact: true }).isChecked());
  assert.equal(await text('inside').getAttribute('contenteditable'), 'true'); const date = (n: string) => d.getByRole('textbox', { name: `${n} date` }), time = (n: string) => d.getByRole('combobox', { name: `${n} time` }); assert.ok(await date('Start').isDisabled());
  await page.keyboard.press('Tab'); assert.equal(await focused(), 'Only send during this time range:'); await page.keyboard.press('Space'); assert.ok(await date('Start').isEnabled());
  // The end has to be after the start and still to come.
  const before = await date('End').inputValue(); await date('End').focus(); for (let i = 0; i < 9; i++) await page.keyboard.press('ArrowUp');
  await d.getByRole('alert').filter({ hasText: 'The end has to be after the start.' }).waitFor(); assert.ok(await d.getByRole('button', { name: 'OK' }).isDisabled()); assert.equal(await date('End').getAttribute('aria-invalid'), 'true');
  await date('Start').focus(); for (let i = 0; i < 20; i++) await page.keyboard.press('ArrowUp'); await d.getByRole('alert').filter({ hasText: 'already passed' }).waitFor();
  // A start that moves past the end takes it along.
  for (let i = 0; i < 40; i++) await page.keyboard.press('ArrowDown'); await until('the end to have come along', async () => await d.getByRole('alert').count() === 0 && await date('End').inputValue() !== before);
  // The calendar beside a date, whole and with a button at either side.
  await d.getByRole('button', { name: 'Choose end date' }).click(); const month = page.locator('.date-popup'); await month.getByRole('button', { name: 'Next month' }).click(); await month.getByRole('button', { name: 'Previous month' }).click(); assert.ok(await month.locator('.mini').evaluate(el => el.scrollHeight <= el.clientHeight + 1 && el.clientHeight > 180)); await page.keyboard.press('Escape'); await month.waitFor({ state: 'detached' });
  await time('Start').fill('9:15'); await page.keyboard.press('Tab'); await date('End').focus(); await page.keyboard.press('ArrowDown'); await time('End').fill('17:30'); await page.keyboard.press('Tab');
  await text('inside').click(); await page.keyboard.type('Back on Monday. Ask Priya.');
  await d.getByRole('tab', { name: 'Inside My Organisation' }).focus(); await page.keyboard.press('ArrowRight'); assert.equal(await focused(), 'Outside My Organisation (On)');
  await d.getByLabel('Auto-reply to people outside').uncheck(); await d.getByRole('tab', { name: 'Outside My Organisation (Off)' }).waitFor(); assert.equal(await text('outside').getAttribute('contenteditable'), 'false'); await d.getByLabel('Auto-reply to people outside').check();
  await d.getByRole('radio', { name: 'My contacts only' }).check(); await d.getByRole('button', { name: 'Use the text for inside' }).click(); await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End'); await page.keyboard.type(' Or call.');
  await ok(); await gone();
  const r = await state(work); assert.deepEqual([r.status, r.outsiders], ['scheduled', 'contacts']); assert.match(r.inside, /^<html><body><div style="font-[^>]*>.*Back on Monday\. Ask Priya\.<\/div><\/div><\/body><\/html>$/); assert.match(r.outside, /Back on Monday\. Ask Priya\. Or call\./); assert.doesNotMatch(r.inside + r.outside, /outlookout/);
  const [a, b] = [new Date(r.start!), new Date(r.end!)]; assert.deepEqual([a.getHours(), a.getMinutes(), b.getHours(), b.getMinutes()], [9, 15, 17, 30]); assert.ok(a.getTime() > Date.now() && b > a);
  await page.locator('.backstage .tile.lit', { hasText: /On from .* to / }).waitFor(); assert.equal(await bars().count(), 0, 'not yet');
  await page.keyboard.press('Escape'); await page.locator('.backstage').waitFor({ state: 'detached' });
});

test('the bar comes and goes with the clock, and turning off is one key press', async () => {
  await call('replies.set', work.id, reply({ status: 'scheduled', start: Date.now() + 1500, end: Date.now() + 6500 })); assert.equal(await bars().count(), 0);
  await bars().waitFor(); assert.match(await bars().innerText(), new RegExp(`Automatic replies are being sent for ${work.email.replaceAll('.', '\\.')}\\.\\s*Turn off`)); await bars().waitFor({ state: 'detached' });
  await call('replies.set', work.id, reply()); await call('replies.set', home.id, reply({ inside: '<p>At home</p>' })); await until('both', async () => await bars().count() === 2);
  // Another bar there leaves room for these.
  await tell({ type: 'engine', state: 'repairing' }); const other = page.locator('.mw-engine-banner'); await other.waitFor(); const [x, y, z] = [(await other.boundingBox())!, (await bars().first().boundingBox())!, (await page.locator('.mw-ribbon-slot').first().boundingBox())!]; assert.ok(x.y + x.height <= y.y + .5 && y.y + 2 * y.height <= z.y + .5); await tell({ type: 'engine', state: 'ready' }); await other.waitFor({ state: 'detached' });
  await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'Calendar' }).click(); assert.equal(await bars().count(), 2, 'also beside the calendar'); await page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'Mail' }).click();
  await page.getByRole('button', { name: `Turn off automatic replies for ${home.email}` }).focus(); await page.keyboard.press('Enter'); await until('one left', async () => await bars().count() === 1); assert.deepEqual([(await state(home)).status, (await state(home)).inside, (await state(work)).status], ['off', '<p>At home</p>', 'on']);
  await until('the keyboard to be in the list', () => page.evaluate(() => !!document.activeElement?.closest('.mw-list-scroll')));
  await page.locator('.toast', { hasText: `Automatic replies for ${home.email} are off.` }).waitFor();
});

test('it is still there after Outlookout was closed and opened again', async () => { await app.close(); await start(); await bars().waitFor(); assert.match(await bars().innerText(), new RegExp(work.email)); });

test('a text from elsewhere looks as it was, does nothing, and stays as it is unless it is changed', async () => {
  const asked: string[] = []; page.on('request', r => { if (/^https?:/.test(r.url())) asked.push(r.url()); });
  const inside = '<html>\n<head><style>.x { color: rgb(255, 0, 0) }</style></head>\n<body>\n<div style="font-family:Georgia,serif; font-size:14pt"><p class="x" onclick="hacked=1">Hello <b>there</b></p><img src="x" onerror="hacked=1"><img src="https://tracker.example/x.gif" alt="logo"><script>hacked=1</script><a href="javascript:hacked=1">here</a><iframe srcdoc="<script>parent.hacked=1</script>"></iframe></div>\n</body>\n</html>\n', outside = 'Plain <3 text\nTwo lines';
  await call('replies.set', work.id, reply({ inside, outside, outsiders: 'all' })); await open(work); const d = dialog();
  assert.equal(await d.getByRole('combobox', { name: 'Font', exact: true }).first().inputValue(), 'Georgia'); assert.equal(await d.getByRole('combobox', { name: 'Font size' }).first().inputValue(), '14'); assert.equal(await text('inside').locator('p').evaluate(p => getComputedStyle(p).color), 'rgb(255, 0, 0)');
  assert.equal(await text('inside').locator('script, iframe, [onclick], [onerror], a[href]').count(), 0); await text('inside').getByText('there').click(); await page.waitForTimeout(200); assert.equal(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked), undefined);
  await d.getByRole('tab', { name: /^Outside/ }).click(); assert.equal(await text('outside').innerText(), 'Plain <3 text\nTwo lines'); await ok(); await gone(); assert.deepEqual([(await state(work)).inside, (await state(work)).outside], [inside, outside]);
  await open(work); await text('inside').getByText('there').click(); await page.keyboard.press('End'); await page.keyboard.type('!'); await ok(); await gone();
  const now = (await state(work)).inside; assert.match(now, /^<html><body><div style="font-family: Georgia, serif; font-size: 14pt;">\s*<p style="color: rgb\(255, 0, 0\);">Hello <b>there!?<\/b>!?<\/p>.*<img src="https:\/\/tracker\.example\/x\.gif" alt="logo">/s); assert.doesNotMatch(now, /hacked|script|outlookout|data-/); assert.equal((await state(work)).outside, outside); assert.deepEqual(asked, []);
});

test('fonts, sizes, lists and the rest, also with the keyboard; pictures stay out', async () => {
  await call('replies.set', work.id, reply({ inside: '', outsiders: 'none' })); await open(work); const d = dialog(), b = (name: string) => d.locator('[data-text=inside]').getByRole('button', { name, exact: true });
  await text('inside').click(); await page.keyboard.type('Away '); await b('Bold').click(); assert.equal(await b('Bold').getAttribute('aria-pressed'), 'true'); await page.keyboard.type('until May'); await b('Bold').click();
  await d.getByRole('combobox', { name: 'Font', exact: true }).first().selectOption('Verdana'); await d.getByRole('combobox', { name: 'Font size' }).first().selectOption('18'); await text('inside').focus(); await page.keyboard.type(' big'); await page.keyboard.press('Enter'); await b('Bullets').click(); await page.keyboard.type('one'); await page.keyboard.press('Enter'); await page.keyboard.type('two');
  await text('inside').evaluate(el => { const c = new DataTransfer(); c.setData('text/html', '<i>pasted</i><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA8">'); el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: c, bubbles: true, cancelable: true })); });
  await ok(); await gone(); const { inside } = await state(work); assert.match(inside, /Away <(b|span)[^>]*>until May/); assert.match(inside, /<span style="[^"]*Verdana[^>]*>.*big/); assert.match(inside, /18pt/); assert.match(inside, /<ul[^>]*><li[^>]*>.*one.*<li[^>]*>.*two.*pasted/s); assert.doesNotMatch(inside, /<img/);
});

test('Tab leaves the text, so nobody is stuck in it; in a list or a table it works as it does there', async () => {
  await call('replies.set', work.id, reply({ inside: '', outsiders: 'none' })); await open(work); const box = 'Reply to people inside my organisation', now = async (what: string) => until(`the focus on ${what}, not ${await focused()}`, async () => await focused() === what, 5000);
  await text('inside').click(); await page.keyboard.type('Away'); await page.keyboard.press('Tab'); await now('Cancel'); await page.keyboard.press('Shift+Tab'); await now(box); await page.keyboard.press('Shift+Tab'); await now('Link'); await page.keyboard.press('Tab'); await now(box);
  await page.keyboard.press('End'); await page.keyboard.press('Enter'); await dialog().locator('[data-text=inside]').getByRole('button', { name: 'Bullets', exact: true }).click(); await page.keyboard.type('one'); await page.keyboard.press('Enter'); await page.keyboard.type('two'); await page.keyboard.press('Tab'); assert.equal(await text('inside').locator('li li, ul ul').count() > 0, true, 'further in'); assert.equal(await focused(), box);
  await page.keyboard.press('Shift+Tab'); assert.equal(await text('inside').locator('li li, ul ul').count(), 0, 'and back'); await page.keyboard.press('Shift+Tab'); assert.equal(await focused(), box, 'out of the list'); await page.keyboard.press('Tab'); await now('Cancel');
  await page.keyboard.press('Shift+Tab'); await now(box); await text('inside').evaluate(el => { const c = new DataTransfer(); c.setData('text/html', '<table><tr><td>Priya</td><td></td></tr></table>'); el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: c, bubbles: true, cancelable: true })); });
  await text('inside').locator('td').first().click(); await page.keyboard.press('Tab'); await page.keyboard.type('ext 12'); assert.equal((await text('inside').locator('td').nth(1).innerText()).trim(), 'ext 12'); await ok(); await gone(); assert.doesNotMatch((await state(work)).inside, /\t/);
});

test('links to a phone number or a chat stay when the text is changed, and no picture gets in, wherever it is from', async () => {
  await call('replies.set', work.id, reply({ inside: '<p>Call <a href="tel:+61299990000">me</a>, <a href="sip:dana@contoso.com">chat</a> or <a href="javascript:alert(1)">no</a></p><img src="https://contoso.com/logo.png" alt="Contoso"><p>Bye</p>' })); await open(work);
  await text('inside').getByText('Bye').click(); await page.keyboard.press('End'); await page.keyboard.type('!');
  await text('inside').evaluate(el => { const c = new DataTransfer(); c.setData('text/html', '<i>pasted</i><img src="https://tracker.example/x.gif"><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA8">'); el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: c, bubbles: true, cancelable: true })); });
  await ok(); await gone(); const { inside } = await state(work); assert.match(inside, /Bye!.*pasted/s); assert.match(inside, /<a href="tel:\+61299990000">me<\/a>/); assert.match(inside, /<a href="sip:dana@contoso\.com">chat<\/a>/); assert.doesNotMatch(inside, /javascript/); assert.deepEqual([...inside.matchAll(/<img[^>]*src="([^"]*)"/g)].map(m => m[1]), ['https://contoso.com/logo.png'], 'the one that was there stays, and no other');
});

test('nobody gets an empty reply by accident', async () => {
  await call('replies.set', work.id, reply({ status: 'off', inside: '<p>Hello</p>', outside: '', outsiders: 'all' })); await open(work); const d = dialog(), q = page.getByRole('dialog', { name: 'Send a reply without any text?' });
  await d.getByRole('radio', { name: 'Send automatic replies', exact: true }).check(); await ok(); await q.waitFor(); await q.getByRole('button', { name: 'Write something' }).click(); await until('the place to write', async () => await focused() === 'Reply to people outside my organisation'); assert.equal((await state(work)).status, 'off');
  await ok(); await q.getByRole('button', { name: 'Send them the same text' }).click(); await gone(); assert.deepEqual([(await state(work)).status, (await state(work)).outside], ['on', '<p>Hello</p>']);
  await open(work); await text('inside').click(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Delete'); await d.locator('[data-text=inside]').getByText('Nothing is written here yet.').waitFor(); await ok(); await q.waitFor(); await page.keyboard.press('Escape'); await q.waitFor({ state: 'detached' }); assert.equal(await d.count(), 1);
  // Switched off after all: then an empty one harms nobody.
  await d.getByRole('radio', { name: 'Do not send' }).check(); await ok(); await gone(); assert.equal((await state(work)).status, 'off');
});

test('a server that is slow, away or says no is never taken for a yes', async () => {
  await call('replies.set', work.id, reply({ status: 'off' })); await instead('replies.get', { hold: true, value: reply({ inside: '<p>Late</p>' }) });
  await open(work, false); await dialog().getByText('Getting your automatic replies…').waitFor(); await dialog().getByRole('button', { name: 'Cancel' }).click(); await gone(); await letGo(); await page.waitForTimeout(200); assert.equal(await dialog().count(), 0);
  await instead('replies.get', { error: 'Your automatic replies can\'t be shown right now. Can\'t reach Microsoft 365.' }); await open(work, false); await dialog().getByRole('alert').filter({ hasText: 'can\'t be shown right now' }).waitFor(); assert.equal(await dialog().getByRole('radio').count(), 0, 'nothing is guessed');
  await instead('replies.get'); await dialog().getByRole('button', { name: 'Try again' }).click(); await dialog().getByRole('radio', { name: 'Send automatic replies', exact: true }).check(); await text('inside').click(); await page.keyboard.press('End'); await page.keyboard.type(' for a week');
  await instead('replies.set', { hold: true, error: 'Your automatic replies couldn\'t be saved. Can\'t reach Microsoft 365.' }); await ok(); await dialog().getByText('Saving…').waitFor(); await dialog().getByRole('button', { name: 'OK' }).click({ force: true }); await letGo();
  await dialog().getByRole('alert').filter({ hasText: 'couldn\'t be saved' }).waitFor(); const sent = await asked('replies.set') as [string, AutomaticReplies, AutomaticReplies | null][]; assert.equal(sent.length, 1, 'pressed twice, sent once'); assert.deepEqual([sent[0]![2]!.status, sent[0]![2]!.inside, sent[0]![1].status], ['off', '<p>Away</p>', 'on'], 'with what it was changed from'); assert.equal((await text('inside').innerText()).trim(), 'Away for a week'); assert.equal(await bars().count(), 0);
  // Closed while it is being saved: how it ended is said all the same, and whatever is open by then stays open.
  await ok(); await dialog().getByText('Saving…').waitFor(); await dialog().getByRole('button', { name: 'Close' }).last().click(); await gone(); await tell({ type: 'command', command: 'dialog:options' }); await page.getByRole('dialog', { name: 'Options' }).waitFor(); assert.equal((await asked('replies.set')).at(-1)![2], null, 'after a failure all of it is sent'); await letGo(); await page.locator('.toast.error', { hasText: 'couldn\'t be saved' }).waitFor(); assert.equal(await page.getByRole('dialog', { name: 'Options' }).count(), 1); await page.keyboard.press('Escape');
  await instead('replies.set'); await call('replies.set', work.id, reply()); await bars().waitFor(); await instead('replies.set', { error: 'Your automatic replies couldn\'t be saved. Can\'t reach Microsoft 365.' }); await bars().getByRole('button').click(); await page.locator('.toast.error').last().waitFor(); await until('the button to be back', async () => /Turn off$/.test((await bars().innerText()).trim())); assert.equal((await state(work)).status, 'on'); await instead('replies.set');
});

test('what the organisation makes of it is said', async () => {
  await call('replies.set', work.id, reply({ outside: '<p>Out</p>', outsiders: 'all' })); await open(work); await instead('replies.set', { value: reply({ outside: '<p>Out</p>', outsiders: 'none' }) }); await dialog().getByRole('tab', { name: /^Outside/ }).click(); await dialog().getByRole('radio', { name: 'My contacts only' }).check(); await ok(); await gone(); await page.locator('.toast', { hasText: 'Your organisation decides who outside it gets automatic replies. At the moment that’s nobody.' }).waitFor(); await instead('replies.set');
});

test('an account from before is asked for permission first', async () => {
  await instead('accounts.can', { value: 'ask' }); await instead('accounts.allow', { hold: true }); await instead('accounts.cancelSignIn', {});
  await bars().getByRole('button').click(); await dialog().getByText('doesn’t have your permission yet').waitFor(); await dialog().getByRole('button', { name: 'Sign in with Microsoft' }).click(); await dialog().getByText('Finish signing in in your browser').waitFor(); assert.deepEqual(await asked('accounts.allow'), [[work.id, 'replies']]);
  await dialog().locator('.wait').getByRole('button', { name: 'Cancel' }).click(); await until('it to be called off', async () => (await asked('accounts.cancelSignIn')).length > 0); await letGo(); await page.waitForTimeout(200); assert.equal(await dialog().getByRole('radio').count(), 0, 'finished too late to count');
  await instead('accounts.allow', { error: 'Microsoft didn\'t give Outlookout that permission.' }); await dialog().getByRole('button', { name: 'Sign in with Microsoft' }).click(); await dialog().getByRole('alert').filter({ hasText: 'didn\'t give Outlookout that permission' }).waitFor();
  await instead('accounts.allow', {}); await instead('accounts.can'); await dialog().getByRole('button', { name: 'Sign in with Microsoft' }).click(); await dialog().getByRole('radio', { name: 'Send automatic replies', exact: true }).waitFor(); assert.ok(await dialog().getByRole('radio', { name: 'Send automatic replies', exact: true }).isChecked()); await page.keyboard.press('Escape'); await gone(); await instead('accounts.cancelSignIn');
});

test('a personal account has one text for everybody', async () => {
  await instead('replies.get', { value: reply({ personal: true, outsiders: 'none' }) }); await instead('replies.set', { value: reply({ personal: true, outsiders: 'contacts' }) }); await open(work); const d = dialog(); assert.equal(await d.getByRole('tab').count(), 0); assert.ok(await d.getByRole('radio', { name: 'Anyone who writes to me' }).isChecked());
  await d.getByRole('radio', { name: 'My contacts only' }).check(); await ok(); await gone(); const [[, sent]] = await asked('replies.set') as [[string, AutomaticReplies]]; assert.deepEqual([sent.status, sent.outsiders, sent.inside], ['on', 'contacts', '<p>Away</p>']); await instead('replies.get'); await instead('replies.set');
});

test('where it can not be set here, it says why and where it can', async () => {
  const all = await call<Account[]>('accounts.list'), as = (a: Account, p: Partial<Account>) => all.map(x => x.id === a.id ? { ...x, ...p } : x);
  const see = async (accounts: Account[], what: RegExp) => { await instead('accounts.list', { value: accounts }); await tell({ type: 'accounts' }); await page.locator('.options-page .tile.still', { hasText: what }).waitFor(); };
  await tell({ type: 'command', command: 'dialog:options {"page":"mail"}' }); await page.locator('.options-page .tile').first().waitFor(); assert.equal(await page.locator('.options-page .tile.still').count(), 0);
  await see(as(work, { kind: 'graph', config: { sharedFrom: 'x' } }), /only an administrator.*Shared mailboxes/); await see(as(work, { kind: 'imap', email: 'robin@gmail.com', config: { auth: 'google' } }), /Vacation responder/); await see(as(work, { kind: 'imap', email: 'robin@outlook.com', config: { auth: 'microsoft' } }), /Account > Automatic replies/); await see(as(work, { kind: 'imap', config: {} }), /your provider’s website/);
  await page.keyboard.press('Escape'); await instead('accounts.can', { value: 'no' }); await page.locator(`.mw-line[aria-label="${work.email}"]`).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Automatic replies…' }).click(); await dialog().getByText('your provider’s website').waitFor(); assert.equal(await dialog().getByRole('radio').count(), 0); await dialog().getByRole('button', { name: 'Close' }).last().click(); await gone();
  await instead('accounts.can'); await instead('accounts.list'); await tell({ type: 'accounts' });
});

test('signatures are still written in the same box', async () => {
  await tell({ type: 'command', command: 'dialog:options {"page":"compose"}' }); const d = page.getByRole('dialog', { name: 'Options' }); await d.getByRole('button', { name: 'New signature' }).click(); const box = d.getByRole('textbox', { name: 'Signature' }); await box.click(); await page.keyboard.press('End'); await d.getByRole('button', { name: 'Bold' }).click(); await page.keyboard.type(' Surveyor'); await page.keyboard.press('Tab'); await until('the focus to go on from the signature', async () => await focused() !== 'Signature', 5000); await page.keyboard.press('Shift+Tab'); assert.equal(await focused(), 'Signature');
  await until('it to be kept', async () => /Surveyor/.test((await call<Settings>('settings.get')).signatures[0]?.html ?? '')); assert.doesNotMatch((await call<Settings>('settings.get')).signatures[0]!.html, /outlookout-body|<html/); assert.equal(await d.getByRole('button', { name: 'Picture' }).count(), 1); await page.keyboard.press('Escape');
});
