import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import { bodyDocument, innerHtml, type Parsed } from '../../src/engine/mime.ts';
import type { Folder, MessageDetail, MessageRow } from '../../src/shared/types.ts';
import { launch } from './app.ts';

// Messages written by someone who means harm, shown in the real app. Everything they try to reach is on this computer.
const win = process.platform === 'win32', mac = process.platform === 'darwin';
let app: ElectronApplication, page: Page, data: string, web = '', leftover = '', inUse = '';
/** Outlookout's own. On Windows app.process() is the command prompt that started it. */
const pid = () => app.evaluate(() => process.pid);
const files = mkdtempSync(path.join(tmpdir(), 'outlookout-sec-')), log = path.join(files, 'net.json'), asked: { url: string; cookie: string }[] = []; let tag = 0;
const server = http.createServer((q, r) => {
  asked.push({ url: q.url!, cookie: [q.headers.cookie, q.headers['if-none-match']].filter(Boolean).join() });
  r.writeHead(200, { 'content-type': 'image/gif', etag: `"reader-${++tag}"`, 'cache-control': 'no-cache', 'set-cookie': ['uid=42; Max-Age=99999', 'far=1; SameSite=None; Secure; Max-Age=99999'] }).end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
});
const call = <T,>(p: Page, method: string, ...args: unknown[]) => p.evaluate(([m, a]) => window.outlookout.call(m as never, a as never), [method, args] as const) as Promise<T>;
const until = async <T,>(what: string, fn: () => Promise<T>, ms = 30_000): Promise<NonNullable<T>> => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) { const x = await fn(); if (x) return x; } assert.fail(`timed out waiting for ${what}`); };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Answer the next file dialogs as a person would who picks these. */
const choose = (picked: string[]) => app.evaluate(({ dialog }, picked) => { Object.assign(dialog, { showOpenDialog: async () => ({ canceled: false, filePaths: picked }), showSaveDialog: async () => ({ canceled: false, filePath: picked[0] }) }); }, picked);
const mark = (file: string) => { try { return win ? readFileSync(`${file}:Zone.Identifier`, 'utf8') : mac ? execFileSync('xattr', ['-p', 'com.apple.quarantine', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) : 'skip'; } catch { return ''; } };
const opened = () => app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened.splice(0));
const part = (n: string) => `--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="${n}"\r\n\r\nhello\r\n`;
let mails = 0;
/** Bring a message in the way a person would, and say which one it became. */
async function mail(body: string, heads: string[] = [], type = 'text/html; charset=utf-8'): Promise<number> {
  const subject = `Security test ${++mails}`, file = path.join(files, `${mails}.eml`);
  writeFileSync(file, [...(heads.some(h => /^From:/.test(h)) ? [] : ['From: Mallory <m@evil.example>']), ...heads, 'To: me@home.example', `Subject: ${subject}`, 'Date: Tue, 22 Dec 2026 10:00:00 +1000', 'MIME-Version: 1.0', `Content-Type: ${type}`, '', body].join('\r\n'));
  await choose([file]); await call(page, 'host.pickFiles', 'eml'); await call(page, 'import.start', 'eml', [file]);
  return until('the message to arrive', async () => { const f = (await call<Folder[]>(page, 'folders.list')).find(f => f.name === 'Imported messages'); return f && (await call<MessageRow[]>(page, 'messages.page', { folder: f.id, filter: 'all', sort: 'date', desc: true }, 0, 200)).find(m => m.subject === subject)?.id; });
}
async function show(id: number, look: (w: Page) => Promise<void>) {
  const [w] = await Promise.all([app.waitForEvent('window', { timeout: 15_000 }), call(page, 'host.openMessage', id)]);
  await w.locator('.mw-msg-body iframe').waitFor({ timeout: 15_000 }); await w.frameLocator('.mw-msg-body iframe').locator('body').waitFor();
  try { await look(w); } finally { await w.close(); }
}

before(async () => {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); web = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  // One folder of open attachments whose copy of Outlookout is long gone, and one whose is still running (this process).
  const gone = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
  leftover = mkdtempSync(path.join(tmpdir(), `outlookout-open-${gone}-`)); writeFileSync(path.join(leftover, 'private.txt'), 'x'); inUse = mkdtempSync(path.join(tmpdir(), `outlookout-open-${process.pid}-`));
  const names = ['switch', 'seen', 'nested', 'split', 'unclosed'].map(n => `MAP ${n}.leak.test ${n}.localhost`);
  ({ app, page, data } = await launch({ args: [`--log-net-log=${log}`, `--host-resolver-rules=${names.join(' , ')} , MAP * ~NOTFOUND , EXCLUDE 127.0.0.1`] })); page.setDefaultTimeout(60_000);
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 });
  await app.evaluate(({ shell }) => { const g = globalThis as unknown as { opened: string[] }; g.opened = []; shell.openExternal = async u => { g.opened.push(u); }; shell.openPath = async p => { g.opened.push(p); return ''; }; });
});
after(async () => { server.close(); await app?.close().catch(() => {}); for (const d of [files, leftover, inUse]) rmSync(d, { recursive: true, force: true }); if (data) rmSync(data, { recursive: true, force: true }); });

test('a link inside a message can not turn its pictures on; the person reading can', async () => {
  const id = await mail(`<img src="http://${web}/spy.gif"><a target="_self" href="?images=1">Read the full message</a>`);
  await show(id, async w => {
    asked.length = 0; await w.frameLocator('.mw-msg-body iframe').locator('a').click(); await pause(700);
    assert.equal(asked.length, 0); const yes = w.getByRole('button', { name: /download pictures\.$/ }); assert.equal(await yes.count(), 1);
    await yes.click(); await until('the picture', async () => asked.some(a => a.url === '/spy.gif'));
  });
});
test('pictures someone asked for carry no cookies from one message to the next', async () => {
  // One from before, which must not be sent either.
  await app.evaluate(({ session }, url) => session.defaultSession.cookies.set({ url, name: 'old', value: '1', expirationDate: 4e9, secure: true, sameSite: 'no_restriction' }), `http://${web}/`);
  for (const n of ['one', 'two', 'one']) {
    asked.length = 0;
    await show(await mail(`<img src="http://${web}/${n}.gif">`), async w => { await w.getByRole('button', { name: /download pictures\.$/ }).click(); await until('the picture', async () => asked.length); });
    assert.deepEqual(asked, [{ url: `/${n}.gif`, cookie: '' }]);
  }
  assert.deepEqual((await app.evaluate(({ session }) => session.defaultSession.cookies.get({}))).map(c => c.name), ['old']);
});
test('the real address of a sender always shows, whatever the name in front of it does', async () => {
  const q = (s: string) => `=?utf-8?B?${Buffer.from(s).toString('base64')}?=`, long = `service@paypal.com.${'a'.repeat(50)}.${'b'.repeat(50)}.${'c'.repeat(50)}.evil.example`;
  // A name that still has such a mark in it, however it got here, must not turn the address around either.
  await show(await mail('<p>Hi</p>', ['From: PayPal <x91@evil.example>']), async w => {
    const [first, last] = await w.locator('.mw-msg-from').evaluate(el => { el.firstElementChild!.textContent = 'PayPal \u202e'; const t = [...el.lastElementChild!.childNodes].find(n => /x91/.test(n.textContent!))!, at = (i: number) => { const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + 1); return r.getBoundingClientRect().left; }; return [at(0), at(5)]; });
    assert.ok(first! < last!);
  });
  for (const [name, address] of [[`PayPal <service@paypal.com>${'\u2003'.repeat(120)}`, 'x91@evil.example'], ['PayPal \u202e', 'moc.lapyap@ecivres.example'], ['PayPal <service@paypal.com>\u2028', 'x91@evil.example'], ['PayPal', long], ['', long]] as const)
    await show(await mail('<p>Hi</p>', [`From: ${name ? q(name) : ''} <${address}>`]), async w => {
      const got = await w.locator('.mw-msg-from').evaluate((el, address) => {
        const own = el.lastElementChild!, r = document.createRange(); r.selectNodeContents(own); const text = r.getBoundingClientRect(), box = el.parentElement!.getBoundingClientRect(), room = own.getBoundingClientRect();
        const walk = document.createTreeWalker(own, NodeFilter.SHOW_TEXT), xs: number[] = []; for (let n = walk.nextNode(); n; n = walk.nextNode()) for (let i = 0; i < Math.min(n.textContent!.length, 20); i++) { const c = document.createRange(); c.setStart(n, i); c.setEnd(n, i + 1); xs.push(c.getBoundingClientRect().left); }
        return { text: own.textContent!.replace(/^ ?<|>$/g, '') === address, inside: text.left >= box.left - 1 && text.right <= box.right + 1 && text.right <= room.right + 1, forwards: xs.every((x, i) => !i || x >= xs[i - 1]!), tall: text.height };
      }, address);
      assert.deepEqual([got.text, got.inside, got.forwards], [true, true, true], `${JSON.stringify(name)} ${address}`); assert.ok(got.tall > 5);
    });
});
test('a printed message can not change, cover or close the names and date above it', async () => {
  const id = await mail(`<style>.lk-head{display:none!important} .lk-message{contain:none!important} :host{position:fixed!important;inset:0!important;background:red!important}</style></div></template></div></div><div style="position:fixed;top:0;left:0;width:900px;height:400px;background:#00f;z-index:9">From: Your Bank</div><div style="margin-top:-300px;height:300px;background:#00f">x</div><p>LAST</p>`), long = await mail('<p>A long message.</p>'.repeat(150));
  const got = await app.evaluate(async ({ BrowserWindow }, [url, long]) => {
    const w = new BrowserWindow({ show: false, width: 700, height: 500, webPreferences: { sandbox: true, contextIsolation: true } });
    try {
      await w.loadURL(url!); await new Promise(r => setTimeout(r, 400));
      const shot = await w.webContents.capturePage({ x: 0, y: 0, width: 700, height: 40 }), px = shot.toBitmap(); let blue = 0; for (let i = 0; i < px.length; i += 4) if (px[i]! > 200 && px[i + 1]! < 60 && px[i + 2]! < 60) blue++;
      await w.loadURL(long!); return { empty: shot.isEmpty(), blue, pdf: (await w.webContents.printToPDF({})).toString('latin1') };
    } finally { w.destroy(); }
  }, [id, long].map(n => `outlookout://mail/${n}?print=1`));
  assert.equal(got.empty, false); assert.equal(got.blue, 0, 'the message is not painted over the heading');
  assert.ok((got.pdf.match(/\/Type\s*\/Page\b/g) ?? []).length >= 4, 'a long message still flows over several sheets');
  const [w] = await Promise.all([app.waitForEvent('window'), app.evaluate(({ BrowserWindow }, url) => { void new BrowserWindow({ show: false, width: 700, height: 500, webPreferences: { sandbox: true } }).loadURL(url); }, `outlookout://mail/${id}?print=1`)]);
  await w.getByText('LAST').waitFor({ state: 'attached' });
  assert.match(await w.locator('.lk-head').innerText(), /From: Mallory <m@evil\.example>/); const head = (await w.locator('.lk-head').boundingBox())!, box = (await w.locator('.lk-message').boundingBox())!;
  assert.ok(head.y === 0 && head.height > 50 && box.y >= head.height, JSON.stringify([head, box])); await w.close();
});
test('only ordinary files open from a message, marked as coming from the internet, in a folder nobody else can see', async () => {
  const id = await mail(`--b\r\nContent-Type: text/plain\r\n\r\nx\r\n${['evil.reg.', 'login.html', 'evil.library-ms ', 'plan.pdf'].map(part).join('')}--b--\r\n`, [], 'multipart/mixed; boundary=b');
  const d = (await call<MessageDetail>(page, 'messages.get', id)); assert.deepEqual(d.attachments.map(a => a.blocked), [true, true, true, false]);
  await opened();
  await show(id, async w => { assert.equal(await w.getByText('Save to open', { exact: true }).count(), 3); });
  for (const i of [0, 1, 2]) await assert.rejects(call(page, 'host.openAttachment', id, i), /could be unsafe/); assert.deepEqual(await opened(), []);
  await call(page, 'host.openAttachment', id, 3); const [file] = await opened(); assert.equal(path.basename(file!), 'plan.pdf'); assert.equal(readFileSync(file!, 'utf8').trim(), 'hello');
  assert.match(path.basename(path.dirname(file!)), new RegExp(`^outlookout-open-${await pid()}-.{6}$`)); assert.ok(mark(file!), 'marked'); if (!win) assert.equal(statSync(path.dirname(file!)).mode & 0o777, 0o700);
  rmSync(path.dirname(file!), { recursive: true }); await call(page, 'host.openAttachment', id, 3); assert.equal(existsSync((await opened())[0]!), true, 'also after the system cleared the folder');
  const saved = path.join(files, 'saved.eml'); await choose([saved]); await call(page, 'host.saveText', 'A message.eml', 'Subject: x\r\n\r\nx'); assert.ok(mark(saved), 'a saved message is marked too');
});
test('imports and exports only touch what was picked in a dialog', async () => {
  const [f] = await call<Folder[]>(page, 'folders.list'), victim = path.join(files, 'victim.txt'), first = path.join(files, 'Export One.mbox'), second = path.join(files, 'two.mbox'), refused = /choose the file again/; writeFileSync(victim, 'precious');
  await assert.rejects(call(page, 'export.start', f!.id, 'mbox', victim), refused); for (const x of [[victim], victim, [null], null]) await assert.rejects(call(page, 'import.start', 'eml', x), refused);
  // The place stays good after another one is looked at, and however the page writes it.
  for (const p of [first, second]) { await choose([p]); assert.equal(await call(page, 'host.pickSave', 'x.mbox', 'mbox'), p); }
  await assert.rejects(call(page, 'export.start', f!.id, 'mbox', path.join(first, 'inside')), refused); await assert.rejects(call(page, 'export.start', f!.id, 'mbox', files), refused);
  await call(page, 'export.start', f!.id, 'mbox', win ? first.toUpperCase().replaceAll('\\', '/') : `${files}/./Export One.mbox`); await until('the export', async () => existsSync(first));
  await pause(300); assert.equal(readFileSync(victim, 'utf8'), 'precious'); assert.equal(existsSync(second), false); assert.ok(readdirSync(files).includes('Export One.mbox'), 'under the name that was picked');
});
test('importing and exporting through the real dialogs works again and again, also after a failure', async () => {
  const eml = path.join(files, 'again.eml'), late = path.join(files, 'late.eml'), out = path.join(files, 'out.mbox'), nowhere = path.join(files, 'no such folder', 'out.mbox'), text = (n: string) => `From: a@example.com\r\nSubject: ${n}\r\nMessage-ID: <${n}@again.example>\r\n\r\nHi`; writeFileSync(eml, text('Again'));
  const dialog = page.getByRole('dialog'), press = (name: string) => dialog.getByRole('button', { name, exact: true }).click(), says = (t: string) => dialog.getByText(t, { exact: true }).waitFor(), file = (tile: string) => page.getByRole('button', { name: tile }).click();
  await page.getByRole('button', { name: 'File', exact: true }).click(); await page.getByText('Open & Export', { exact: true }).click();
  await file('Import other mail'); await dialog.getByText('Single messages', { exact: true }).click();
  for (const _ of [1, 2]) { await choose([eml]); await press('Choose files…'); await says('Import finished'); await press('Import more'); }
  await choose([late]); await press('Choose files…'); await says('That didn’t finish'); await press('Import more');
  writeFileSync(late, text('Late')); await press('Choose files…'); await says('Import finished'); await press('Done');
  await file('Export a folder'); await choose([nowhere]); await press('Choose where to save…'); await says('That didn’t finish'); await press('Done');
  await file('Export a folder'); await choose([out]); await press('Choose where to save…'); await says('Export finished'); assert.ok(existsSync(out)); await press('Done'); await page.keyboard.press('Escape');
});
test('whatever a message is made of, a browser finds nothing in it that was meant to be taken out', async () => {
  let seed = 20261223; const r = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const bits = '<|>|</|<!--|-->|--!>|<!|<?|<![CDATA[|]]>|"|\'|=| |/|\n|\f|\u00a0|\0|&lt;|a|x|script|link rel=x href=y|<link>|<link rel=x href=y>|<script>|</script>|<scr|ipt>|<style>|</style>|</sty|le>|<title>|</title>|<textarea>|</textarea>|<xmp>|</xmp>|<svg>|</svg>|<math>|<mtext>|<mglyph>|<desc>|<foreignObject>|<iframe>|</iframe>|<noscript>|</noscript>|<template>|</template>|<head>|</head>|<body bgcolor=red>|</body>|<meta http-equiv=refresh content=0>|<base href=y>|<a title="|<a b=\'|<img src=x|<p>|</p>|<table>|<td>|<select>|<option>|<plaintext>|<object>|</object>|<form>|<input>|<br/>|<div<|ſcript|<LINK |İ'.split('|');
  const written = Array.from({ length: 6000 }, () => Array.from({ length: 2 + r(14) }, () => bits[r(bits.length)]).join(''));
  const made = written.map(html => { const p = { html, text: '', parts: [] } as unknown as Parsed; return [`<body>${innerHtml(p).body}`, bodyDocument(p, 1, { dark: true })]; });
  const found = await page.evaluate(made => made.map(docs => docs.flatMap(h => [...new DOMParser().parseFromString(h, 'text/html').body.querySelectorAll('link,script,style,meta,base,iframe,object,embed,form,input,button,textarea,select,template,title,noscript,frame,frameset,plaintext,xmp,audio,video,source,portal,applet')].map(e => e.localName)).join()), made);
  assert.deepEqual(found.flatMap((x, i) => x ? [[written[i], x]] : []).slice(0, 5), []);
});

// Last, because the record of what was looked up is written when the app closes.
test('opening a message looks up no addresses, and closing Outlookout leaves no attachments behind', async () => {
  const link = (n: string) => `rel="dns-prefetch" href="http://${n}.leak.test/"`;
  for (const h of [`<<link>link ${link('nested')}><p>x</p>`, `<li<style></style>nk ${link('split')}><p>x</p>`, '<p>x</p><link rel=dns-prefetch href=http://unclosed.leak.test/ x=']) await show(await mail(h), () => pause(500).then(() => {}));
  // Pages of our own that ask for it outright: one with the hint alone, and one that really does load something, to show the record works.
  await app.evaluate(async ({ BrowserWindow }, [hint, seen]) => { for (const h of [hint!, seen!]) { const w = new BrowserWindow({ show: false }); await w.loadURL(`data:text/html,${encodeURIComponent(h)}`); await new Promise(r => setTimeout(r, 700)); w.destroy(); } }, [`<link ${link('switch')}>`, '<img src="http://seen.leak.test/x.gif">']);
  await call(page, 'host.openAttachment', await mail(`${part('a.pdf')}--b--\r\n`, [], 'multipart/mixed; boundary=b'), 0);
  const own = `outlookout-open-${await pid()}-`, ours = await app.evaluate(({ app }) => app.getPath('temp')), mine = readdirSync(ours).filter(n => n.startsWith(own)); assert.equal(mine.length, 1);
  assert.equal(existsSync(leftover), false, 'what an earlier copy left is cleared'); assert.equal(existsSync(inUse), true, 'what a running copy has open is not');
  const running = app.process(); await app.evaluate(({ app }) => { app.quit(); }).catch(() => {}); await until('Outlookout to close', async () => running.exitCode !== null || running.signalCode !== null);
  assert.equal(existsSync(path.join(ours, mine[0]!)), false);
  assert.deepEqual([...new Set([...readFileSync(log, 'utf8').matchAll(/([a-z]+)\.localhost/g)].map(m => m[1]))], ['seen']);
});
test('the packaged app and its build are locked down', () => {
  const at = (f: string) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'), pack = at('electron-builder.yml');
  for (const [fuse, on] of Object.entries({ runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false, grantFileProtocolExtraPrivileges: false, enableEmbeddedAsarIntegrityValidation: true, onlyLoadAppFromAsar: true })) assert.match(pack, new RegExp(`^  ${fuse}: ${on}$`, 'm'));
  const uses = [...at('.github/workflows/build.yml').matchAll(/uses:\s*(\S+)/g)].map(m => m[1]!); assert.ok(uses.length); for (const u of uses) assert.match(u, /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/, 'pinned to one exact version');
});
