import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { ElectronApplication, Locator, Page } from 'playwright-core';
import type { Folder, MessageDetail, MessageRow } from '../../src/shared/types.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { launch, slowly } from './app.ts';

let app: ElectronApplication, page: Page, here: number, files: string;
const problems: string[] = [], MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async (what: string, fn: () => Promise<unknown>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) if (await fn()) return; assert.fail(`timed out waiting for ${what}`); };
const pause = (ms: number) => page.waitForTimeout(ms), set = (patch: object) => call('settings.set', patch);
const line = (name: string) => page.locator('.mw-line').filter({ has: page.getByText(name, { exact: true }) }).first();
const message = (id: number) => call<MessageDetail | null>('messages.get', id), folders = () => call<Folder[]>('folders.list');
const role = async (id: number) => { const m = await message(id); return (await folders()).find(f => f.id === m?.folderId)?.role ?? m?.folderId; };
const toast = (text: string | RegExp) => page.locator('.toast:not(.leaving)', { hasText: text });
/** Messages of our own, by a short name: a1 is the first about "Fence plan", and so on. */
const id: Record<string, number> = {}, nameOf = (n: number) => Object.keys(id).find(k => id[k] === n) ?? String(n);
const TOPICS: Record<string, string> = { a: 'Fence plan', b: 'Roof survey', s1: 'Timber order', s2: 'Car park', s3: 'Lunch', s4: 'Old notice' };
/** Bring in mail as someone would, from files. All but the first of a conversation answer the one before. */
async function bring(...mails: [name: string, from: string, hour: number][]) {
  const paths = mails.map(([n, from, hour]) => {
    const about = TOPICS[n] ?? TOPICS[n[0]!]!, before = Number(n[1]) - 1, answers = !TOPICS[n] && before > 0, f = path.join(files, `${n}.eml`);
    writeFileSync(f, [`From: ${from} <${from.toLowerCase()}@example.com>`, 'To: you@harrowfinch.example', `Subject: ${answers ? 'RE: ' : ''}${about}`, `Message-ID: <${n}@talk.example>`, ...(answers ? [`In-Reply-To: <${n[0]}${before}@talk.example>`] : []), `Date: Tue, 22 Dec 2026 ${String(hour).padStart(2, '0')}:00:00 +0000`, '', `This is ${n}.`].join('\r\n')); return f;
  });
  await app.evaluate(({ dialog }, filePaths) => { const real = dialog.showOpenDialog; Object.assign(dialog, { showOpenDialog: async () => { Object.assign(dialog, { showOpenDialog: real }); return { canceled: false, filePaths }; } }); }, paths);
  await call('host.pickFiles', 'eml'); await call('import.start', 'eml', paths);
  await until('the mail to come in', async () => {
    here = (await folders()).find(f => f.name === 'Imported messages')?.id ?? 0; if (!here) return false;
    for (const m of await flat()) id[(await message(m.id))!.preview.match(/This is (\w+)/)?.[1] ?? ''] = m.id;
    return mails.every(([n]) => id[n]);
  });
}
const flat = () => call<MessageRow[]>('messages.page', { folder: here, filter: 'all', sort: 'date', desc: true }, 0, 200);
/** The list as it is on screen: a conversation as "a4*3", with + in front while it is open, and what is below it after a dash. */
const shown = () => page.locator('.mw-row:not(.mw-skeleton)').evaluateAll(all => all.sort((a, b) => Number((a as HTMLElement).dataset.index) - Number((b as HTMLElement).dataset.index)).map(e => ({ id: Number(e.id.slice(2)), within: e.classList.contains('mw-within'), n: e.querySelector('.mw-size')?.textContent, open: e.getAttribute('aria-expanded') === 'true', on: e.classList.contains('mw-sel') })))
  .then(all => all.map(r => `${r.on ? '>' : ''}${r.within ? '-' : ''}${r.open ? '+' : ''}${nameOf(r.id)}${r.n ? `*${r.n}` : ''}`).join(' '));
const shows = (want: string) => until(want, async () => await shown() === want).catch(async () => assert.equal(await shown(), want));
const all = (n: string) => page.locator(`#m-${id[n]}`), one = (n: string) => page.locator(`#w-${id[n]}`), arrow = (n: string) => all(n).locator('.mw-twist');
const reads = (n: string) => until(`${n} in the reading pane`, async () => (await page.locator('.mw-msg-body iframe').getAttribute('src').catch(() => ''))?.includes(`/${id[n]}`));
const status = () => page.locator('.mw-status-bar').textContent();
const where = (...names: string[]) => Promise.all(names.map(async n => (await role(id[n]!)) === here ? 'here' : await role(id[n]!)));
const CLOSED = 's1 a4*4 b3*3 s2 s3 s4';

before(async () => {
  files = mkdtempSync(path.join(tmpdir(), 'outlookout-talk-'));
  ({ app, page } = await launch()); page.setDefaultTimeout(60_000); page.on('pageerror', e => problems.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/^Loading the image '.*Content Security Policy/.test(m.text())) problems.push(m.text()); });
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.setContentSize(1440, 900)); await set({ markReadSeconds: -1, undoSendSeconds: 0 });
  await bring(['a1', 'Ann', 1], ['b1', 'Bob', 2], ['s4', 'Sue', 0], ['s3', 'Sue', 3], ['a2', 'Ben', 4], ['b2', 'Dana', 5], ['a3', 'Cleo', 6], ['s2', 'Sue', 5], ['b3', 'Bob', 7], ['a4', 'Ben', 8], ['s1', 'Sue', 9]);
  await page.getByRole('tab', { name: 'View' }).click(); await page.getByRole('button', { name: 'Show as Conversations' }).click();
});
after(async () => { await app?.close(); rmSync(files, { recursive: true, force: true }); });
/** Every test starts with our own mail, all of it read, nothing open and the first row selected. */
beforeEach(async () => {
  await set({ conversations: true, conversationsElsewhere: true, markReadSeconds: -1 }); await line('Inbox').click(); await until('another folder', async () => !(await shown()).includes('s1')); await call('messages.setRead', Object.values(id), true); await call('messages.move', Object.values(id), here); await line('Imported messages').click();
  await until('our mail', async () => (await shown()).endsWith(CLOSED.slice(3))); await all('s1').click(); await shows(`>${CLOSED}`);
});

test('mail that belongs together is one row, and the arrow and the keys open and close it', async () => {
  assert.match((await status())!, /Conversations: 6/); assert.equal(await page.getByRole('button', { name: 'Show as Conversations' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await all('a4').locator('.mw-from').textContent(), 'Ben; Cleo; Ann'); assert.equal(await all('a4').locator('.mw-subject').textContent(), 'Fence plan');
  assert.match((await all('a4').getAttribute('aria-label'))!, /^Conversation, 4 messages, Ben; Cleo; Ann, Fence plan, /); assert.equal(await all('a4').getAttribute('aria-expanded'), 'false'); assert.equal(await all('s2').getAttribute('aria-expanded'), null);
  await arrow('a4').click(); await shows('>s1 +a4*4 -a4 -a3 -a2 -a1 b3*3 s2 s3 s4');
  assert.equal(await one('a3').locator('.mw-from').textContent(), 'Cleo'); assert.match((await status())!, /Conversations: 6/);
  // What a screen reader says of it: only in a tree can something be open, and at a level.
  const says = (l: Locator) => l.evaluate(e => ['role', 'aria-level', 'aria-posinset', 'aria-setsize', 'aria-expanded'].map(a => e.getAttribute(a))), list = page.locator('.mw-list-scroll');
  assert.equal(await list.getAttribute('role'), 'tree'); assert.deepEqual([await says(all('a4')), await says(one('a3')), await says(all('b3'))], [['treeitem', '2', '2', '6', 'true'], ['treeitem', '3', '2', '4', null], ['treeitem', '2', '3', '6', 'false']]);
  assert.deepEqual((await says(page.locator('.mw-group').first())).slice(0, 2), ['treeitem', '1']);
  await arrow('a4').click(); await shows(`>${CLOSED}`);
  await page.locator('.mw-list-scroll').focus(); for (const [key, want] of [
    ['ArrowDown', 's1 >a4*4 b3*3 s2 s3 s4'], ['ArrowRight', 's1 >+a4*4 >-a4 >-a3 >-a2 >-a1 b3*3 s2 s3 s4'], ['ArrowRight', 's1 +a4*4 >-a4 -a3 -a2 -a1 b3*3 s2 s3 s4'],
    ['ArrowDown', 's1 +a4*4 -a4 >-a3 -a2 -a1 b3*3 s2 s3 s4'], ['ArrowLeft', 's1 >+a4*4 >-a4 >-a3 >-a2 >-a1 b3*3 s2 s3 s4'], ['ArrowLeft', 's1 >a4*4 b3*3 s2 s3 s4']] as const) { await page.keyboard.press(key); await shows(want); }
  await page.keyboard.press('ArrowLeft'); await until('the date to close', async () => await page.locator('.mw-group').first().getAttribute('aria-expanded') === 'false'); assert.match((await page.locator('.mw-group').first().textContent())!, /\(6\)$/);
  await page.keyboard.press('ArrowRight'); await shows(`>${CLOSED}`);
});

test('a closed conversation is selected as a whole, and its newest message is shown and marked read', async () => {
  await call('messages.setRead', [id.a4, id.a3, id.a1], false); await until('the count', async () => await all('a4').locator('.mw-news').textContent().catch(() => '') === '(3)');
  await set({ markReadSeconds: 1 });
  try {
    await all('a4').click(); await shows('s1 >a4*4 b3*3 s2 s3 s4'); await reads('a4'); assert.equal(await page.locator('.mw-many').count(), 0); await pause(400); assert.equal((await message(id.a4!))!.isRead, false);
    await until('it to be read', async () => (await message(id.a4!))!.isRead); assert.equal((await message(id.a3!))!.isRead, false, 'nobody has seen this one'); await until('the count', async () => await all('a4').locator('.mw-news').textContent() === '(2)');
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+t' : 'Control+q'); await until('all of it to be read', async () => (await Promise.all(['a1', 'a2', 'a3', 'a4'].map(n => message(id[n]!)))).every(m => m!.isRead)); await until('no count', async () => !await all('a4').locator('.mw-news').count());
    await page.keyboard.press(`${MOD}+u`); await pause(1400); assert.deepEqual((await Promise.all(['a1', 'a4'].map(n => message(id[n]!)))).map(m => m!.isRead), [false, false], 'marked unread by hand, it stays that way while it is open');
    // Closing it around one of its messages selects it, but that isn't asking to read the newest one.
    await arrow('a4').click(); await one('a2').click(); await reads('a2'); await until('a2 to be read', async () => (await message(id.a2!))!.isRead); await arrow('a4').click(); await shows('s1 >a4*4 b3*3 s2 s3 s4'); await reads('a4'); await pause(1300); assert.equal((await message(id.a4!))!.isRead, false);
  } finally { await set({ markReadSeconds: -1 }); }
});

test('what is done to a closed conversation is done to all of it, and to one message only to that', async () => {
  await all('a4').click(); await page.keyboard.press('Delete'); await toast('4 messages moved to Deleted Items').waitFor(); await shows('s1 >b3*3 s2 s3 s4'); assert.deepEqual(await where('a1', 'a2', 'a3', 'a4', 'b3'), ['trash', 'trash', 'trash', 'trash', 'here']);
  assert.equal(await page.locator('.mw-title-left button').nth(1).getAttribute('aria-label'), 'Undo: Delete 4 messages'); await page.keyboard.press(`${MOD}+z`); await shows('s1 a4*4 >b3*3 s2 s3 s4');
  await arrow('a4').click(); await one('a3').click(); await page.keyboard.press('Delete'); await toast('1 message moved to Deleted Items').waitFor(); await shows('s1 +a4*3 -a4 >-a2 -a1 b3*3 s2 s3 s4'); assert.deepEqual(await where('a3', 'a4'), ['trash', 'here']);
  await page.keyboard.press(`${MOD}+z`); await shows('s1 +a4*4 -a4 -a3 >-a2 -a1 b3*3 s2 s3 s4');
  // From the end of an open one it goes on to the next conversation, and an open one goes with all that is below it.
  await one('a1').click(); await page.keyboard.press('Delete'); await shows('s1 +a4*3 -a4 -a3 -a2 >b3*3 s2 s3 s4'); await page.keyboard.press(`${MOD}+z`); await shows('s1 +a4*4 -a4 -a3 -a2 -a1 >b3*3 s2 s3 s4');
  await all('a4').click(); await page.keyboard.press('Delete'); await shows('s1 >b3*3 s2 s3 s4'); await page.keyboard.press(`${MOD}+z`); await until('it to be back', async () => (await where('a1', 'a2', 'a3', 'a4')).every(x => x === 'here')); await until('all rows', async () => (await shown()).includes('a4*4'));
  await all('b3').hover(); await all('b3').getByRole('button', { name: 'Delete 3 messages' }).click(); await toast('3 messages moved').waitFor(); await until('it to go', async () => !(await shown()).includes('b3')); assert.match(await shown(), />s2 s3 s4$/); await page.keyboard.press(`${MOD}+z`); await until('it to be back', async () => (await shown()).includes('b3*3'));
});

test('a flag goes on the newest message, and a category on all of them', async () => {
  const flags = async () => (await Promise.all(['a1', 'a2', 'a3', 'a4'].map(n => message(id[n]!)))).map(m => m!.flag).join(''), cats = async () => (await Promise.all(['a1', 'a2', 'a3', 'a4'].map(n => message(id[n]!)))).filter(m => m!.categories.includes('Purple category')).length;
  const press = async (name: string) => { await all('a4').hover(); await all('a4').getByRole('button', { name, exact: true }).click(); };
  await press('Flag the newest message'); await until('the flag', async () => await flags() === '0001'); await press('Mark complete'); await until('it to be done', async () => await flags() === '0002');
  await call('messages.setFlag', [id.a4], 0); await call('messages.setFlag', [id.a2], 1); await until('the flag of an older one', () => all('a4').locator('.mw-marks .mw-is-flag').count());
  await press('Mark complete'); await until('that one to be done', async () => await flags() === '0200'); await all('a4').click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Follow up' }).hover(); await page.getByRole('menuitem', { name: 'Clear flag' }).click(); await until('no flags', async () => await flags() === '0000');
  const category = async () => { await all('a4').click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Categorize' }).hover(); return page.locator('.menu-sub [role^=menuitem]', { hasText: 'Purple category' }); };
  await (await category()).click(); await until('the category', async () => await cats() === 4); assert.equal(await all('a4').locator('.mw-dot').count(), 1);
  const ticked = await category(); assert.equal(await ticked.getAttribute('aria-checked'), 'true'); await ticked.click(); await until('it to be gone', async () => await cats() === 0 && !await all('a4').locator('.mw-dot').count());
});

test('ranges, single picks and everything count messages, not rows', async () => {
  const many = (n: number) => until(`${n} messages`, async () => await page.locator('.mw-many h2').textContent().catch(() => '') === `${n} messages selected`);
  await all('b3').click({ modifiers: ['Shift'] }); await many(8); await shows('>s1 >a4*4 >b3*3 s2 s3 s4');
  await all('s2').click({ modifiers: [MOD] }); await many(9); await all('a4').click({ modifiers: [MOD] }); await many(5); await all('s1').click({ modifiers: [MOD] }); await all('s2').click({ modifiers: [MOD] });
  await shows('s1 a4*4 >b3*3 s2 s3 s4'); assert.equal(await page.locator('.mw-many').count(), 0, 'what is left is one conversation'); await reads('b3');
  await arrow('a4').click(); await until('its messages', () => one('a1').count()); await one('a3').click(); await one('a1').click({ modifiers: ['Shift'] }); await many(3); await shows('s1 +a4*4 -a4 >-a3 >-a2 >-a1 b3*3 s2 s3 s4');
  await page.keyboard.press(`${MOD}+a`); await many(11); await page.keyboard.press('Delete'); await toast('11 messages moved').waitFor(); await page.getByText("There's nothing here").waitFor();
  await page.keyboard.press(`${MOD}+z`); await until('it all to be back', async () => (await flat()).length === 11);
});

test('conversations can be dragged and moved, several at once', async () => {
  const to = (await folders()).find(f => f.name === 'Notes from the shed')?.id ?? await (async () => { const f = (await folders()).find(f => f.id === here)!; await call('folders.create', f.accountId, null, 'Notes from the shed'); await until('the folder', () => line('Notes from the shed').count()); return (await folders()).find(f => f.name === 'Notes from the shed')!.id; })();
  await all('b3').dragTo(line('Notes from the shed')); await toast('3 messages moved to Notes from the shed').waitFor(); assert.deepEqual(await Promise.all(['b1', 'b2', 'b3'].map(n => role(id[n]!))), [to, to, to]); await page.keyboard.press(`${MOD}+z`); await until('it to be back', async () => (await shown()).includes('b3*3'));
  await all('a4').click(); await all('b3').click({ modifiers: [MOD] }); await all('a4').dragTo(line('Notes from the shed')); await toast('7 messages moved to Notes from the shed').waitFor(); await shows('s1 >s2 s3 s4'); await page.keyboard.press(`${MOD}+z`); await until('it to be back', async () => (await shown()).includes('a4*4 b3*3'));
});

test('in a list of unread mail a conversation counts its unread messages, and what is being read stays', async () => {
  await call('messages.setRead', [id.a4, id.a2, id.b1, id.s3], false); await set({ markReadSeconds: 0 });
  try {
    await page.getByRole('button', { name: 'Unread', exact: true }).click(); await until('the unread ones', async () => (await shown()).replace('>', '').startsWith('a4*'));
    assert.match((await status())!, /Conversations: 3/); await all('b1').click(); await until('b1 to be read', async () => (await message(id.b1!))!.isRead); await pause(700); assert.match(await shown(), />b1/, 'still there while it is read');
    await all('a4').click(); await until('b1 to leave', async () => !/b1/.test(await shown())); await until('a4 to be read', async () => (await message(id.a4!))!.isRead); await pause(700); assert.match(await shown(), /^>a4\*2 /);
    await arrow('a4').click(); await until('its messages', () => one('a2').count()); await one('a2').click(); await until('a2 to be read', async () => (await message(id.a2!))!.isRead); await all('s3').click(); await until('the rest to leave', async () => await shown() === '>s3');
  } finally { await set({ markReadSeconds: -1 }); await page.getByRole('button', { name: 'All', exact: true }).click(); }
});

test('mail that arrives joins its conversation, and leaves what is selected alone', async () => {
  await arrow('a4').click(); await one('a3').click(); await arrow('b3').click(); await until('its messages', () => one('b1').count()); await arrow('b3').click(); await shows('s1 +a4*4 -a4 >-a3 -a2 -a1 b3*3 s2 s3 s4');
  await bring(['a5', 'Ann', 10]); await shows('+a5*5 -a5 -a4 >-a3 -a2 -a1 s1 b3*3 s2 s3 s4');
  await arrow('a5').click(); await shows('>a5*5 s1 b3*3 s2 s3 s4'); await call('messages.move', [id.a5], (await folders()).find(f => f.role === 'archive')!.id); await until('one less', async () => (await shown()).includes('a4*'));
  await all('b3').click(); await bring(['b4', 'Dana', 11]); await until('the new one', async () => (await shown()).includes('b4*4')); await page.keyboard.press('Delete'); await toast('3 messages moved').waitFor();
  assert.deepEqual(await where('b1', 'b2', 'b3', 'b4'), ['trash', 'trash', 'trash', 'here'], 'nobody had chosen the one that came in meanwhile');
  await page.keyboard.press(`${MOD}+z`); await until('it to be back', async () => (await shown()).includes('b4*4')); await call('messages.delete', [id.b4, id.a5], true); delete id.b4; delete id.a5; await until('the start again', async () => (await shown()).replace('>', '').endsWith('b3*3 s2 s3 s4'));
});

test('a message that is asked for by name is shown, also inside a conversation; sorting and searching show single messages', async () => {
  await line('Inbox').click(); await until('another folder', async () => !(await shown()).includes('s1')); await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('view=main'))!.webContents.send('event', { type: 'show', what: 'message', id }), id.a2!);
  await shows('s1 +a4*4 -a4 -a3 >-a2 -a1 b3*3 s2 s3 s4'); await reads('a2');
  // Turning it off and on keeps the message that is being read.
  const tick = page.getByRole('button', { name: 'Show as Conversations' }); await tick.click(); await shows('s1 a4 b3 a3 s2 b2 >a2 s3 b1 a1 s4'); assert.match((await status())!, /Items: 11/); await tick.click(); await shows('s1 +a4*4 -a4 -a3 >-a2 -a1 b3*3 s2 s3 s4');
  await page.locator('.mw-list-sort').click(); await page.getByRole('menuitemcheckbox', { name: 'Subject' }).click(); await until('a plain list', async () => await page.locator('.mw-list-scroll').getAttribute('role') === 'listbox' && !await page.locator('.mw-row[aria-level]').count()); await until('single messages', async () => (await shown()).split(' ').length === 11 && /Items: 11/.test((await status())!)); assert.equal(await tick.getAttribute('aria-pressed'), 'false');
  await page.locator('.mw-list-sort').click(); await page.getByRole('menuitemcheckbox', { name: 'Show as Conversations (sorted by date)' }).click(); await until('conversations', async () => /Conversations: 6/.test((await status())!)); assert.match((await page.locator('.mw-list-sort').textContent())!, /By Date/);
  await until('the rows', async () => (await shown()).includes('b3*3')); await all('b3').click(); if (!(await shown()).includes('+b3')) await arrow('b3').click(); await until('its messages', () => one('b1').count()); await one('b2').click(); const was = await shown();
  await page.keyboard.press(`${MOD}+e`); await page.keyboard.type('fence plan'); await until('the results', async () => /Results: 4/.test((await status())!)); assert.ok(await tick.isDisabled());
  for (let i = 0; i < 2 && await page.getByRole('combobox').inputValue(); i++) await page.keyboard.press('Escape'); await shows(was); await reads('b2');
});

test('what is in Sent Items is shown with it and named, but left alone; and that can be turned off', async () => {
  await line('All Inboxes').click(); await until('the inbox', async () => (await page.locator('.mw-row .mw-size').count()) > 0);
  const m = await call<MessageRow[]>('messages.page', { folder: 'inboxes', filter: 'all', sort: 'date', desc: true, conversations: true, others: true }, 0, 20).then(all => all.find(r => r.conversation?.others === 1 && r.conversation.ids.length === 1)!), head = page.locator(`#m-${m.id}`), sent = page.locator('.mw-within', { hasText: 'Sent Items' });
  assert.equal(await head.locator('.mw-size').textContent(), '2'); await head.locator('.mw-twist').click(); await sent.waitFor(); const other = Number((await sent.getAttribute('id'))!.slice(2)); assert.match((await sent.getAttribute('aria-label'))!, /, in Sent Items/);
  // Answering it is seen here at once, though nothing in the inbox has changed.
  const d = await call<{ id: number }>('compose.create', { mode: 'reply', sourceId: m.id }); await call('compose.send', d.id); await until('the answer', async () => await head.locator('.mw-size').textContent() === '3');
  await head.click(); await page.keyboard.press('Delete'); await toast('1 message moved to Deleted Items').waitFor(); await until('it to go', async () => !await head.count()); assert.equal(await role(other), 'sent'); await page.keyboard.press(`${MOD}+z`); await head.waitFor();
  if (await head.getAttribute('aria-expanded') !== 'true') await head.locator('.mw-twist').click(); await page.locator(`#w-${other}`).click(); await until('the sent one alone', async () => (await page.locator('.mw-row.mw-sel').evaluateAll(e => e.map(x => x.id))).join() === `w-${other}`);
  await page.getByRole('button', { name: 'Conversation Settings' }).click(); await page.getByRole('menuitemcheckbox', { name: 'Show messages from other folders' }).click(); await until('it to be a single message', async () => await head.count() && !await head.locator('.mw-size').count());
  await page.getByRole('button', { name: 'Conversation Settings' }).click(); await page.getByRole('menuitemcheckbox', { name: 'Show messages from other folders' }).click(); await until('both again', () => head.locator('.mw-size').count());
});

test('with a slow mail engine, what was clicked is what is opened, shown and deleted', async () => {
  await slowly(app, 150);
  try {
    await arrow('a4').click(); await arrow('b3').click(); assert.deepEqual([await all('a4').getAttribute('aria-expanded'), await all('b3').getAttribute('aria-expanded')], ['true', 'true'], 'the arrows turn at once');
    await all('s2').click(); await shows('s1 +a4*4 -a4 -a3 -a2 -a1 +b3*3 -b3 -b2 -b1 >s2 s3 s4');
    await arrow('a4').click(); await arrow('a4').click(); await arrow('a4').click(); await all('b3').click(); await page.keyboard.press('Delete'); await toast('3 messages moved').waitFor(); await shows('s1 a4*4 >s2 s3 s4'); assert.deepEqual(await where('b1', 'b2', 'b3', 'a1', 's2'), ['trash', 'trash', 'trash', 'here', 'here']);
    await page.keyboard.press(`${MOD}+z`); await until('it to be back', async () => (await shown()).includes('b3*3')); await arrow('a4').click(); await all('a4').click(); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowDown');
    await until('the second of its messages', async () => (await shown()).startsWith('s1 +a4*4 -a4 >-a3 -a2 -a1')); await pause(1500); assert.match(await shown(), /^s1 \+a4\*4 -a4 >-a3 -a2 -a1 [^>]*$/);
  } finally { await slowly(app); }
});

test('nothing went wrong behind the scenes', () => assert.deepEqual(problems, []));

// Last, as it is another mailbox and another start.
test('in a big mailbox it says how far it is, and the message that was selected stays the only one when all are together', async t => {
  await app.close(); const data = mkdtempSync(path.join(tmpdir(), 'outlookout-big-')), s = new MailStore(path.join(data, 'Mail')), inbox = s.role(s.localId(), 'inbox').id, N = 12_000, now = Date.now();
  const about = (i: number) => i - i % 3;
  s.db.tx(() => { for (let i = 0; i < N; i++) s.insert(s.localId(), inbox, { messageId: `<n${i}@talk.example>`, inReplyTo: i % 3 ? `<n${i - 1}@talk.example>` : null, references: i % 3 ? [`<n${about(i)}@talk.example>`] : [], subject: `${i % 3 ? 'RE: ' : ''}Topic ${about(i)}`, from: { name: `Writer ${i}`, address: 'writer@example.com' }, to: [], received: now - i * 60_000, size: 900, isRead: true, flag: 0, hasAttachments: false }); }); s.close();
  ({ app, page } = await launch({ demo: false, data })); page.on('pageerror', e => problems.push(e.message)); t.after(async () => { await app.close(); rmSync(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });
  await page.getByRole('button', { name: 'Not now' }).click();
  await line('Inbox').click(); await until('the list', async () => /Items: 12,000/.test((await status())!)); const row = (n: number) => page.locator('.mw-row', { hasText: new RegExp(`Writer ${n}(?!\\d)`) });
  await row(4).click(); await page.getByRole('tab', { name: 'View' }).click();
  // It can take less than a second, so everything the status bar says is written down.
  await page.evaluate(() => { const said: string[] = [], bar = document.querySelector('.mw-status-bar')!; Object.assign(window, { said }); new MutationObserver(() => { said.push(bar.textContent!); }).observe(bar, { subtree: true, childList: true, characterData: true }); });
  await page.getByRole('button', { name: 'Show as Conversations' }).click(); await until('all of them', async () => /Conversations: 4,000Unread: 0(?!Putting)/.test((await status())!), 120_000);
  const said = await page.evaluate(() => (window as unknown as { said: string[] }).said); assert.ok(said.some(x => /^Items: 12,000Unread: 0Putting conversations together: \d+%/.test(x)), JSON.stringify(said.slice(0, 20)));
  // Nobody has chosen the rest of its conversation.
  await until('its conversation', () => page.locator('.mw-row', { hasText: 'Writer 3; Writer 4; Writer 5' }).count());
  await page.locator('.mw-list-scroll').focus(); await page.keyboard.press('Delete'); await toast('1 message moved to Deleted Items').waitFor(); await until('the count', async () => await page.locator('.mw-row', { hasText: 'Writer 3; Writer 5' }).count()); assert.deepEqual(problems, []);
});
