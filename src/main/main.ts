import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, net, Notification, powerMonitor, protocol, screen, session, shell, type WebContents } from 'electron';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { APP_ID, APP_NAME } from '../shared/brand.ts';
import type { EngineApi, Handlers, HostApi, Method } from '../shared/api.ts';
import type { OutlookoutEvent, Reminder, Settings, Unsent } from '../shared/types.ts';
import { TEXT_SIZES } from '../shared/themes.ts';
import { canOpen, fileName, needsMark } from '../shared/unsafe.ts';
import { EngineHost } from './engine-host.ts';
import { findWords, turnPage } from './message-frame.ts';
import { source, Updates, type Hop } from './update.ts';
import { installedOnWindows, installerFor, makingWay } from './update-install.ts';

const mac = process.platform === 'darwin', win = process.platform === 'win32';
const demo = process.argv.includes('--demo');
const arg = (name: string) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
/** The version before this one tries whether this one starts, on an empty folder, before it makes way for it. The exit code is the answer. */
const trial = process.argv.includes('--trial');
if (trial || process.env.OUTLOOKOUT_UPDATE_TEST) app.commandLine.appendSwitch('use-mock-keychain'); // nobody is there to answer the question a Mac would ask
if (trial) app.dock?.hide();

app.setName(APP_NAME);
// Looking up a link's address before it is clicked tells its owner the message was read, and page policies don't cover it.
app.commandLine.appendSwitch('blink-settings', 'dnsPrefetchingEnabled=false');
// A stored picture is asked for again with the label its sender gave it, which works just like a cookie.
app.commandLine.appendSwitch('disable-http-cache');
if (win) app.setAppUserModelId(APP_ID);
// Mail stays on this computer's own disk. The Windows default (Roaming) can be a network share or a synced
// folder, which is one of the ways Outlook data files get damaged.
const base = arg('data') ?? path.join(win ? process.env.LOCALAPPDATA ?? app.getPath('appData') : app.getPath('appData'), demo ? `${APP_NAME} Demo` : APP_NAME);
mkdirSync(base, { recursive: true });
app.setPath('userData', path.join(base, 'Window'));
const dataDir = path.join(base, 'Mail');

protocol.registerSchemesAsPrivileged([{ scheme: 'outlookout', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

const engine = new EngineHost(dataDir, demo ? ['--demo'] : []);
const APP_ORIGIN = 'outlookout://app';
const windows = new Map<string, BrowserWindow>();
let main: BrowserWindow | null = null;
let quitting = false;
/** Everything is closing, and nobody has anything left to say about it. */
let leaving = false;

// ---- one copy at a time: two processes must never share a mail store ---------------------------
const updatesDir = path.join(base, 'Updates');
// The installer opens the new version with --updated as the last thing it does, so that one has nothing to wait for.
if (win && existsSync(updatesDir) && !process.argv.includes('--updated')) void makingWay(updatesDir).then(yes => { if (yes) app.exit(0); else begin(); }); else begin();
function begin() {
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  app.on('second-instance', (_e, argv) => { const m = argv.find(a => a.startsWith('mailto:')); if (comeBack(m)) return; focusMain(); if (m) void openMailto(m); });
  app.on('open-url', (e, url) => { e.preventDefault(); if (!comeBack(url)) void app.whenReady().then(() => openMailto(url)); });
  void app.whenReady().then(start);
}
/** Somebody opens Outlookout while it is closing to be replaced. Then it opens again afterwards, whatever was planned. */
function comeBack(mailto?: string) { if (!leaving) return false; again = [...again ?? STAY, ...(mailto ? [mailto] : [])]; return true; }

async function openMailto(url: string) { if (/^mailto:/i.test(url)) await host['host.compose']({ mode: 'new', mailto: url }); }
function focusMain() { if (!main) createMain(); else { if (main.isMinimized()) main.restore(); if (arg('hidden') === undefined) { main.show(); main.focus(); } } }
/** Bring up something in the main window. A new one finds it in its address, as it isn't listening yet. */
function showInMain(what: 'message' | 'event' | 'task', id: number) {
  if (!main) createMain({ show: `${what}:${id}` });
  else { focusMain(); main.webContents.send('event', { type: 'show', what, id } satisfies OutlookoutEvent); }
}

// ---- content served to windows ----------------------------------------------------------------
const APP_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src outlookout://mail; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const mailCsp = (remote: boolean) => `default-src 'none'; style-src 'unsafe-inline'; img-src data: outlookout://mail${remote ? ' https: http:' : ''}; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors outlookout://app; sandbox allow-popups allow-popups-to-escape-sandbox`;
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.map': 'application/json' };

/** Messages being printed together, by the last part of their address. */
const printing = new Map<string, string>();

async function serve(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.host === 'app') {
    const root = path.join(__dirname, '../renderer');
    const file = path.normalize(path.join(root, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)));
    if (!file.startsWith(root + path.sep)) return new Response('', { status: 403 });
    try {
      return new Response(new Uint8Array(await readFile(file)), { headers: { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'content-security-policy': APP_CSP, 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache' } });
    } catch { return new Response('', { status: 404 }); }
  }
  if (url.host === 'mail') {
    // outlookout://mail/<id> is the message body (?images=1 allows remote pictures, dark=1, find=word marks a word, print=1 adds a header); outlookout://mail/<id>/<cid> is a picture inside it.
    const [, id, cid] = url.pathname.split('/');
    const headers = (remote: boolean) => ({ 'content-type': 'text/html; charset=utf-8', 'content-security-policy': mailCsp(remote), 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    if (id === 'several') return new Response(printing.get(cid ?? '') ?? '', { headers: headers(false) });
    const messageId = Number(id);
    if (!Number.isSafeInteger(messageId)) return new Response('', { status: 400 });
    if (cid) {
      const part = await engine.call('body.part', [messageId, decodeURIComponent(cid)]) as { mime: string; data: Uint8Array } | null;
      if (!part || !/^image\//i.test(part.mime)) return new Response('', { status: 404 });
      return new Response(new Uint8Array(part.data), { headers: { 'content-type': part.mime, 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'x-content-type-options': 'nosniff' } });
    }
    const remote = url.searchParams.get('images') === '1';
    const flag = (n: string) => url.searchParams.get(n) === '1';
    const html = await engine.call('body.html', [messageId, { images: remote, dark: flag('dark'), print: flag('print'), find: url.searchParams.getAll('find') }]).catch((e: Error) => `<p>${e.message.replace(/[<&]/g, '')}</p>`) as string;
    return new Response(html, { headers: headers(remote) });
  }
  return new Response('', { status: 404 });
}

// ---- windows ------------------------------------------------------------------------------------
const boundsFile = path.join(base, 'window.json');
function savedBounds(): { width: number; height: number; x?: number; y?: number; maximized?: boolean } {
  try { return JSON.parse(readFileSync(boundsFile, 'utf8')); } catch { return { width: 1440, height: 900 }; }
}

/** The theme's colours and the text size from last time. A window is on screen before its settings arrive, and in a dark theme a light one would flash. */
const lookFile = path.join(base, 'look.json'), isColor = (c: unknown): c is string => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
let look = { bg: '#0F6CBD', fg: '#FFFFFF', page: '#F0F0F0', size: 100 }, lookTimer: NodeJS.Timeout | undefined, kept = false;
try { const was = JSON.parse(readFileSync(lookFile, 'utf8')); if ([was.bg, was.fg, was.page].every(isColor)) { look = { bg: was.bg, fg: was.fg, page: was.page, size: TEXT_SIZES.includes(was.size) ? was.size : 100 }; kept = true; } } catch { /* the first start */ }
const saveLook = () => { if (!lookTimer) return; clearTimeout(lookTimer); lookTimer = undefined; try { writeFileSync(lookFile, JSON.stringify(look)); } catch { /* cosmetic only */ } };
app.on('will-quit', saveLook);
const saveLookSoon = () => { clearTimeout(lookTimer); lookTimer = setTimeout(saveLook, 500); };

/** The title bar grows with the text, and the system's own buttons stay in the middle of it. */
/** How small a window may be: with bigger text it needs more room. The main window has some to spare, and at the biggest size still fits half of a common screen. */
function least(view: string) {
  const z = Math.max(1, look.size / 100), [w, h] = view === 'compose' ? [620 * z, 420 * z] : view === 'message' ? [520 * z, 360 * z] : view === 'reminders' ? [380 * z, 280 * z] : view === 'quit' ? [480 * z, 300 * z] : [Math.max(820, 640 * z), Math.max(520, 400 * z)];
  return { minWidth: Math.round(w), minHeight: Math.round(h) };
}
const titleHeight = () => Math.round(40 * look.size / 100), lights = () => ({ x: 14, y: Math.round(titleHeight() / 2) - 6 });
function setTextSize(size: number) {
  if (!TEXT_SIZES.includes(size) || size === look.size) return;
  look = { ...look, size }; saveLookSoon();
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.webContents.getURL().startsWith(`${APP_ORIGIN}/`)) continue; // a page being printed
    w.webContents.setZoomFactor(size / 100);
    const { minWidth, minHeight } = least(new URL(w.webContents.getURL()).searchParams.get('view') ?? 'main'), [a, b] = w.getSize() as [number, number];
    w.setMinimumSize(minWidth, minHeight); if (a < minWidth || b < minHeight) w.setSize(Math.max(a, minWidth), Math.max(b, minHeight));
    if (mac) w.setWindowButtonPosition(lights()); else try { w.setTitleBarOverlay({ height: titleHeight() }); } catch { /* window without an overlay */ }
  }
}
let telling = 0;
/** Bigger, smaller, or back to normal with 0. */
function stepTextSize(d: 1 | -1 | 0) {
  const i = TEXT_SIZES.indexOf(look.size), size = d ? TEXT_SIZES[Math.max(0, Math.min(TEXT_SIZES.length - 1, i + d))]! : 100;
  if (size === look.size) return;
  // While a step is being stored, news of the one before it would only take the text back for a moment.
  setTextSize(size); telling++; void engine.call('settings.set', [{ textSize: size }]).catch(() => {}).finally(() => { telling--; });
}

function createWindow(view: string, params: Record<string, string>, opts: Electron.BrowserWindowConstructorOptions, appear = (w: BrowserWindow) => w.show()): BrowserWindow {
  const w = new BrowserWindow({
    show: false, backgroundColor: look.page, title: APP_NAME,
    icon: mac ? undefined : path.join(__dirname, 'icon.png'),
    titleBarStyle: mac ? 'hiddenInset' : 'hidden',
    ...(mac ? { trafficLightPosition: lights() } : { titleBarOverlay: { color: look.bg, symbolColor: look.fg, height: titleHeight() } }),
    ...opts,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: true, zoomFactor: look.size / 100 },
  });
  if (win) { const down = () => { goingDown = performance.now(); updates.halt(); }; w.on('query-session-end', down); w.on('session-end', down); }
  const q = new URLSearchParams({ view, page: look.page, ...params });
  void w.loadURL(`${APP_ORIGIN}/index.html?${q}`);
  w.once('ready-to-show', () => { if (arg('hidden') === undefined) appear(w); });
  return w;
}

function createMain(params: Record<string, string> = {}) {
  const b = savedBounds();
  main = createWindow('main', params, { width: b.width, height: b.height, x: b.x, y: b.y, ...least('main') });
  if (b.maximized) main.maximize();
  const w = main;
  w.on('close', e => {
    // Closing the last window quits. If there is something to ask first, better while it's still there.
    if (!mac && !leaving && BrowserWindow.getAllWindows().every(x => x === w || x === asking || x === windows.get('reminders'))) { e.preventDefault(); app.quit(); return; }
    try { writeFileSync(boundsFile, JSON.stringify({ ...w.getNormalBounds(), maximized: w.isMaximized() })); } catch { /* cosmetic only */ }
  });
  w.on('closed', () => { main = null; });
  // Windows is shutting down and won't wait for an ordinary goodbye.
  w.on('session-end', () => { void engine.stop(); });
}

/** Lock every page down: nothing navigates away, nothing opens inside the app, no permissions. */
function harden(contents: WebContents) {
  contents.on('will-attach-webview', e => e.preventDefault());
  contents.on('will-frame-navigate', e => {
    // Message bodies may load their own first page and nothing else, and only when we ask for it: a link inside a message
    // to its own address with ?images=1 would turn the pictures on.
    if (e.url.startsWith(`${APP_ORIGIN}/index.html?`) || (!e.isMainFrame && e.url.startsWith('outlookout://mail/') && e.initiator?.url.startsWith(`${APP_ORIGIN}/`))) return;
    e.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => { void openLink(url); return { action: 'deny' }; });
  contents.on('update-target-url', (_e, url) => { contents.send('event', { type: 'link-hover', url: url.startsWith('outlookout://') ? '' : url } satisfies OutlookoutEvent); });
  contents.on('before-input-event', (e, i) => {
    const d = { '+': 1, '=': 1, '-': -1, '0': 0 }[i.key] as 1 | -1 | 0 | undefined;
    if (i.type !== 'keyDown' || d === undefined || !(mac ? i.meta : i.control) || i.alt) return;
    e.preventDefault(); stepTextSize(d);
  });
  // A message body has no scripts, so shortcuts pressed while reading it are passed on from here.
  contents.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown' || !contents.focusedFrame?.url.startsWith('outlookout://mail/')) return;
    // F3 and F6 matter most here: they are how someone without a mouse gets back out of the message.
    const mod = mac ? i.meta : i.control, key = i.key.length === 1 ? i.key.toLowerCase() : i.key;
    if (!(mod && (mac ? /^([nrfdutezpoy1-4,]|Enter)$/ : /^([nrfdquezpoy1-4,]|Enter)$/).test(key)) && !(mod && i.shift && /^[vmiack]$/.test(key)) && !(mac && i.control && key === 'e') && !/^(Delete|Backspace|F3|F4|F6|F9|Insert|Escape| )$/.test(key)) return;
    e.preventDefault();
    contents.send('event', { type: 'key', key, mod, shift: i.shift, alt: i.alt, ctrl: i.control } satisfies OutlookoutEvent);
  });
  contents.on('context-menu', (_e, p) => {
    const items: Electron.MenuItemConstructorOptions[] = [];
    for (const s of p.dictionarySuggestions) items.push({ label: s, click: () => contents.replaceMisspelling(s) });
    if (items.length) items.push({ type: 'separator' });
    if (p.isEditable) items.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle', label: 'Paste as plain text' }, { type: 'separator' }, { role: 'selectAll' });
    else if (p.selectionText) items.push({ role: 'copy' });
    if (/^(https?|mailto):/i.test(p.linkURL)) items.push({ label: 'Open link', click: () => void openLink(p.linkURL) }, { label: 'Copy link', click: () => { void import('electron').then(({ clipboard }) => clipboard.writeText(p.linkURL)); } });
    if (items.length) Menu.buildFromTemplate(items).popup();
  });
}

async function openLink(raw: string) {
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  if (url.protocol === 'mailto:') return openMailto(url.href);
  if (url.protocol === 'https:' || url.protocol === 'http:') await shell.openExternal(url.href);
}

// ---- things only the main process may do ------------------------------------------------------
/** Files and folders someone picked in one of our own dialogs: the only ones an import may read or an export may write. */
const chosen = new Map<string, string>();
const placeOf = (p: unknown) => { const full = path.resolve(String(p)); return win ? full.toLowerCase() : full; };
/** What the dialog gave, however the page wrote it. It stays good until Outlookout closes, so trying again works. */
const asChosen = (p: unknown) => { const own = chosen.get(placeOf(p)); if (own === undefined) throw new Error('Please choose the file again.'); return own; };
/** Attachments that are open in other programs, in a folder of this copy's own that only this person can look in. */
const OPEN = 'outlookout-open-';
let openDir = '';
/** Made again when it is gone: systems clear out old temporary files, and Outlookout can run for weeks. */
const openFolder = async () => existsSync(openDir) ? openDir : openDir = await mkdtemp(path.join(os.tmpdir(), `${OPEN}${process.pid}-`));
/** Folders left behind by a copy that never got to tidy up. */
async function clearLeftovers() {
  for (const name of await readdir(os.tmpdir()).catch(() => [])) {
    const pid = Number(new RegExp(`^${OPEN}(\\d+)-`).exec(name)?.[1]); if (!pid || pid === process.pid) continue;
    try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') await rm(path.join(os.tmpdir(), name), { recursive: true, force: true }).catch(() => {}); }
  }
}
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.html': 'text/html', '.zip': 'application/zip', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };

/** Mark a file as coming from the internet, so Windows and macOS apply their own protections to it. Whether that worked: a disk that isn't Windows' or Apple's own kind may not keep such a mark. */
async function markFromInternet(file: string): Promise<boolean> {
  if (win) return writeFile(`${file}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n').then(() => true, () => false);
  if (mac) return new Promise<boolean>(r => execFile('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0081;${Math.floor(Date.now() / 1000).toString(16)};${APP_NAME};`, file], e => r(!e)));
  return false;
}
/** opening: it is about to be opened, not just kept. */
async function writeUnique(dir: string, name: string, data: Uint8Array, opening = false) {
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
  let file = path.join(dir, name);
  for (let i = 1; existsSync(file); i++) file = path.join(dir, `${stem} (${i})${ext}`);
  await writeFile(file, data, { flag: 'wx' });
  if (!await markFromInternet(file) && opening && needsMark(name)) { await rm(file, { force: true }); throw new Error(`${APP_NAME} couldn't mark ${name} as coming from outside, and without that mark it would open unprotected. Save it first if you trust it.`); }
  return file;
}
type Part = Awaited<ReturnType<EngineApi['attachments.read']>>;
async function openPart(a: Part) {
  const name = fileName(a.name);
  if (!canOpen(name)) throw new Error(`${APP_NAME} doesn't open this type of file straight from a message, because it could be unsafe. Save ${name} first if you trust it.`);
  const problem = await shell.openPath(await writeUnique(await openFolder(), name, a.data, true));
  if (problem) throw new Error(problem);
}
async function savePart(a: Part) {
  const opts = { defaultPath: path.join(app.getPath('downloads'), fileName(a.name)) };
  const r = await ask(w => w ? dialog.showSaveDialog(w, opts) : dialog.showSaveDialog(opts));
  if (r.canceled || !r.filePath) return null;
  await writeFile(r.filePath, a.data);
  await markFromInternet(r.filePath);
  return r.filePath;
}
/** The page that made the current request, so its dialogs and actions land on the right window. */
const caller = new AsyncLocalStorage<WebContents>();
const sender = (): BrowserWindow | undefined => { const c = caller.getStore(); return (c && BrowserWindow.fromWebContents(c)) ?? BrowserWindow.getFocusedWindow() ?? main ?? undefined; };
const ask = <T>(fn: (w: BrowserWindow | undefined) => Promise<T>) => fn(sender());

const host: Handlers<HostApi> = {
  'host.info': () => ({ platform: process.platform as 'darwin' | 'win32' | 'linux', version: app.getVersion(), dataDir, demo }),
  'host.openCompose': id => {
    const key = `compose:${id}`, open = windows.get(key);
    if (open) { open.focus(); return; }
    const w = createWindow('compose', { id: String(id) }, { width: 960, height: 760, ...least('compose') });
    windows.set(key, w);
    w.on('closed', () => { windows.delete(key); void engine.call('compose.close', [id]).catch(() => {}); });
  },
  'host.openMessage': id => {
    const key = `message:${id}`, open = windows.get(key);
    if (open) { open.focus(); return; }
    const w = createWindow('message', { id: String(id) }, { width: 900, height: 740, ...least('message') });
    windows.set(key, w);
    w.on('closed', () => windows.delete(key));
  },
  'host.showItem': (what, id) => showInMain(what, id),
  'host.showReminders': () => showReminders(w => w.show()),
  'host.compose': async input => { const d = await engine.call('compose.create', [input]) as { id: number }; await host['host.openCompose'](d.id); },
  'host.quit': go => { if (asking && caller.getStore() === asking.webContents) answer?.(go); },
  'host.closeWindow': () => { sender()?.close(); },
  'host.edit': action => { const c = caller.getStore(); if (c && ['cut', 'copy', 'paste', 'pasteAndMatchStyle'].includes(action)) c[action](); },
  'host.copyText': text => clipboard.writeText(text),
  'host.inMain': command => { focusMain(); main?.webContents.send('event', { type: 'command', command } satisfies OutlookoutEvent); },
  'host.openLink': url => openLink(url),
  'host.openAttachment': async (messageId, index) => openPart(await engine.call('attachments.read', [messageId, index]) as Part),
  'host.openAttached': async (draftId, id) => openPart(await engine.call('compose.file', [draftId, id]) as Part),
  'host.saveAttached': async (draftId, id) => savePart(await engine.call('compose.file', [draftId, id]) as Part),
  'host.saveAttachment': async (messageId, index) => {
    if (index === null) {
      const r = await ask(w => w ? dialog.showOpenDialog(w, { properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Save here' }) : dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] }));
      if (r.canceled || !r.filePaths[0]) return null;
      const m = await engine.call('messages.get', [messageId]) as Awaited<ReturnType<EngineApi['messages.get']>>;
      for (const a of m?.attachments ?? []) if (!a.inline) { const f = await engine.call('attachments.read', [messageId, a.index]) as Part; await writeUnique(r.filePaths[0], fileName(f.name), f.data); }
      return r.filePaths[0];
    }
    return savePart(await engine.call('attachments.read', [messageId, index]) as Part);
  },
  'host.pickFiles': async (kind, folder) => {
    const filters: Record<string, Electron.FileFilter[]> = {
      image: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }], pst: [{ name: 'Outlook data files', extensions: ['pst', 'ost'] }],
      mbox: [{ name: 'Mailbox files', extensions: ['mbox', 'mbx', '*'] }], eml: [{ name: 'Email messages', extensions: ['eml'] }], theme: [{ name: 'Themes', extensions: ['json'] }],
    };
    const opts: Electron.OpenDialogOptions = folder && (kind === 'mbox' || kind === 'eml') ? { properties: ['openDirectory'] } : { properties: ['openFile', 'multiSelections'], filters: filters[kind] };
    const r = await ask(w => w ? dialog.showOpenDialog(w, opts) : dialog.showOpenDialog(opts));
    if (r.canceled) return [];
    for (const p of r.filePaths) chosen.set(placeOf(p), p);
    const withData = kind === 'attach' || kind === 'image' || kind === 'theme';
    return Promise.all(r.filePaths.map(async p => ({ path: p, name: path.basename(p), mime: MIME[path.extname(p).toLowerCase()] ?? 'application/octet-stream', data: withData ? new Uint8Array(await readFile(p)) : undefined })));
  },
  'host.pickSave': async (suggested, kind) => {
    const file = kind === 'folder' ? (await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Save here' })).filePaths[0]
      : (await dialog.showSaveDialog({ defaultPath: path.join(app.getPath('downloads'), fileName(suggested)) })).filePath;
    if (file) chosen.set(placeOf(file), file);
    return file || null;
  },
  'host.saveText': async (suggested, text) => {
    const r = await dialog.showSaveDialog({ defaultPath: path.join(app.getPath('downloads'), fileName(suggested)) });
    if (r.canceled || !r.filePath) return null;
    await writeFile(r.filePath, text);
    if (/\.eml$/i.test(suggested)) await markFromInternet(r.filePath); // a whole message, attachments and all
    return r.filePath;
  },
  'host.print': async which => {
    const ids = [which].flat(), key = String(ids[0]);
    if (ids.length > 1) printing.set(key, await engine.call('body.print', [ids]) as string);
    const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
    try {
      // The message is the whole page here, so long ones flow across sheets of paper.
      await w.loadURL(ids.length > 1 ? `outlookout://mail/several/${key}` : `outlookout://mail/${ids[0]}?print=1`);
      await new Promise<void>(r => w.webContents.print({}, () => r()));
    } finally { w.destroy(); printing.delete(key); }
  },
  'host.turnPage': (messageId, pages) => { const c = caller.getStore(); return c ? turnPage(c, messageId, pages) : Promise.resolve(null); },
  'host.findInMessage': (messageId, words, nth) => { const c = caller.getStore(); return c ? findWords(c, messageId, words, nth) : Promise.resolve(null); },
  'host.showDataFolder': () => { void shell.openPath(dataDir); },
  'host.engine': () => ({ state: engine.state.state, message: engine.state.message }),
  'host.restart': () => { if (quitting) return; again = STAY; app.quit(); },
  'host.update': () => updates.status,
  'host.checkUpdate': () => updates.check(true),
  'host.installUpdate': async () => { if (quitting || !await updates.prepare() || quitting) return; again = STAY; app.quit(); },
  'host.setTitleColors': (bg, fg, page) => {
    if (trial) app.exit(0); // the window is there, and the engine has given it its settings
    if (![bg, fg, page].every(isColor) || (kept && look.bg === bg && look.fg === fg && look.page === page)) return;
    look = { ...look, bg, fg, page }; kept = true; saveLookSoon(); // not at every step of a colour being dragged
    for (const w of BrowserWindow.getAllWindows()) w.setBackgroundColor(page);
    if (!mac) for (const w of BrowserWindow.getAllWindows()) try { w.setTitleBarOverlay({ color: bg, symbolColor: fg, height: titleHeight() }); } catch { /* window without an overlay */ }
  },
  'host.setDefaultMailApp': () => app.setAsDefaultProtocolClient('mailto'),
  'host.setBadge': n => { if (arg('hidden') === undefined) app.setBadgeCount(n); },
  'host.confirm': async o => {
    const opts: Electron.MessageBoxOptions = { type: o.danger ? 'warning' : 'question', message: o.message, detail: o.detail, buttons: [o.ok, o.cancel ?? 'Cancel'], defaultId: o.danger ? 1 : 0, cancelId: 1 };
    const r = await ask(w => w ? dialog.showMessageBox(w, opts) : dialog.showMessageBox(opts));
    return r.response === 0;
  },
};

// ---- newer versions ----------------------------------------------------------------------------
/** A session of its own, which leaves nothing on the disk, sends no cookies, and says nothing about the computer or the person. The computer's proxy settings count here too. */
const hop: Hop = (url, headers, signal) => new Promise((resolve, reject) => {
  const own = session.fromPartition('updates'); own.setUserAgent(APP_NAME, 'en');
  const r = net.request({ url, session: own, redirect: 'manual', credentials: 'omit', cache: 'no-store' }), stop = () => r.abort();
  for (const [k, v] of Object.entries(headers)) r.setHeader(k, v);
  signal.addEventListener('abort', stop, { once: true }); if (signal.aborted) stop();
  r.on('redirect', (status, _method, location) => { resolve({ status, location, body: (async function* () {})() }); r.abort(); });
  r.on('response', a => resolve({ status: a.statusCode, range: [a.headers['content-range']].flat()[0], body: a as unknown as AsyncIterable<Uint8Array> }));
  r.on('error', reject); r.on('abort', () => reject(signal.reason ?? new Error('stopped'))); r.end();
});
const updates = new Updates({
  version: app.getVersion(), platform: process.platform, arch: mac && app.runningUnderARM64Translation ? 'arm64' : process.arch, dir: updatesDir, source, hop,
  installer: installerFor(process.platform, process.execPath, updatesDir, process.getSystemVersion()),
  off: demo ? `${APP_NAME} with sample mail doesn’t update itself.` : !app.isPackaged || !(mac || win) ? 'This copy runs from its source code, so it doesn’t update itself.' : win && !installedOnWindows(process.execPath) ? 'This copy wasn’t put here by the installer, so it can’t update itself.' : null,
  online: () => net.isOnline(), changed: update => { for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('event', { type: 'update', update } satisfies OutlookoutEvent); },
});
/** What a copy that opens again keeps of the way it was started, and whether it is to open again: null means it isn't. */
const STAY = process.argv.slice(1).filter(a => /^--(data|hidden)=/.test(a)); let again: string[] | null = null;

// ---- startup -----------------------------------------------------------------------------------
function start() {
  protocol.handle('outlookout', serve);
  if (mac && arg('hidden') !== undefined) app.dock?.hide(); // automated runs stay out of the way
  else if (mac && !app.isPackaged) app.dock?.setIcon(path.join(__dirname, 'icon.png')); // run from source there is no app bundle to carry it
  session.defaultSession.setPermissionRequestHandler((_c, _p, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  // The only things fetched are pictures someone asked to see. Cookies would tell a sender which messages one person reads.
  const web = { urls: ['http://*/*', 'https://*/*'] }, without = <T>(all: Record<string, T> | undefined, name: RegExp) => Object.fromEntries(Object.entries(all ?? {}).filter(([k]) => !name.test(k)));
  session.defaultSession.webRequest.onBeforeSendHeaders(web, (d, done) => done({ requestHeaders: without(d.requestHeaders, /^cookie$/i) }));
  session.defaultSession.webRequest.onHeadersReceived(web, (d, done) => done({ responseHeaders: without(d.responseHeaders, /^set-cookie$/i) }));
  void clearLeftovers();
  app.on('web-contents-created', (_e, c) => harden(c));
  nativeTheme.themeSource = 'system';
  buildMenu();

  ipcMain.handle('call', async (e, method: Method, args: unknown[]) => {
    // Only our own top-level pages may call in; a message body never can.
    if (!e.senderFrame || e.senderFrame.parent || !e.senderFrame.url.startsWith(`${APP_ORIGIN}/`)) throw new Error('Not allowed');
    if (!Array.isArray(args)) throw new Error('Bad request');
    // The recovery key is for the main window only. Others show mail from strangers in an editor, and have no use for it.
    if (/^key\.(?!status$)/.test(method) && e.sender !== main?.webContents) throw new Error('Please do this in the main window.');
    if (method === 'import.start') args = [args[0], [args[1]].flat().map(asChosen)];
    if (method === 'export.start') args = [args[0], args[1], asChosen(args[2])];
    const fn = Object.hasOwn(host, method) ? (host as Record<string, (...a: unknown[]) => unknown>)[method] : undefined;
    return fn ? caller.run(e.sender, () => fn(...args)) : engine.call(method, args);
  });

  engine.on('event', (event: OutlookoutEvent) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('event', event);
    if (event.type === 'new-mail') notify(event);
    if (event.type === 'settings' && !telling) setTextSize(event.settings.textSize);
    if (event.type === 'settings') updates.setAuto(event.settings.updates);
    if (event.type === 'reminders') remind(event);
  });
  engine.start();
  createMain();
  if (trial) setTimeout(() => app.exit(1), 60_000);
  const down = () => { goingDown = performance.now(); updates.halt(); answer?.(true); };
  powerMonitor.on('shutdown', down);
  for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) process.on(s, () => { down(); app.quit(); });
  void engine.call('settings.get', []).then(s => { setTextSize((s as Settings).textSize); void updates.start((s as Settings).updates); }, () => {});
  setTimeout(() => void updates.start(), 3 * 60_000); // if there is no answer by then
  powerMonitor.on('resume', () => { void engine.call('sync.now', []).catch(() => {}); });
  setInterval(() => { if (net.isOnline() !== online) { online = !online; if (online) void engine.call('sync.now', []).catch(() => {}); } }, 5000);
  const mailto = process.argv.find(a => a.startsWith('mailto:'));
  if (mailto) void openMailto(mailto);
}
let online = true;

function notify(event: Extract<OutlookoutEvent, { type: 'new-mail' }>) {
  if (!Notification.isSupported() || !event.messages.length) return;
  const [first] = event.messages;
  const many = event.messages.length > 3;
  for (const m of many ? [first!] : event.messages) {
    const n = many ? new Notification({ title: `${event.messages.length} new messages`, body: event.messages.slice(0, 3).map(x => x.fromName || x.fromAddr).join(', ') })
      : new Notification({ title: m.fromName || m.fromAddr, body: `${m.subject}\n${m.preview.slice(0, 120)}` });
    n.on('click', () => showInMain('message', m.id));
    n.show();
  }
}

let remindersAt: Partial<Electron.Rectangle> | undefined;
function showReminders(appear: (w: BrowserWindow) => void) {
  const open = windows.get('reminders');
  if (open) { if (arg('hidden') === undefined) appear(open); return; }
  const z = Math.max(1, look.size / 100), width = Math.round(460 * z), height = Math.round(400 * z), { workArea: a } = main ? screen.getDisplayMatching(main.getBounds()) : screen.getPrimaryDisplay();
  // To the side, so that it doesn't cover what someone is typing.
  const w = createWindow('reminders', {}, { width, height, x: a.x + a.width - width - 24, y: a.y + Math.round((a.height - height) / 2), ...least('reminders'), ...remindersAt, minimizable: false, maximizable: false, fullscreenable: false }, appear);
  windows.set('reminders', w);
  w.on('focus', () => { if (win) w.flashFrame(false); });
  w.on('close', () => { remindersAt = w.getBounds(); });
  w.on('closed', () => windows.delete('reminders'));
}
/** Reminders come up by themselves, but never take the keyboard from whatever someone is doing. The window goes when all are dealt with. */
function remind({ due, fresh }: { due: Reminder[]; fresh: string[] }) {
  if (!due.length) { windows.get('reminders')?.close(); return; }
  const news = due.filter(r => fresh.includes(r.key)), hidden = arg('hidden') !== undefined;
  if (!news.length || quitting || (hidden && arg('reminders') === undefined)) return;
  showReminders(w => { w.showInactive(); w.moveTop(); if (win) w.flashFrame(true); else if (mac) app.dock?.bounce('informational'); });
  if (hidden || !Notification.isSupported()) return;
  const day = (t: number) => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }), today = day(Date.now());
  const when = (r: Reminder) => [day(r.start) !== today && day(r.start), !r.allDay && new Date(r.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })].filter(Boolean).join(', ') || 'Today';
  for (const r of news.length > 3 ? [news[0]!] : news) {
    const n = news.length > 3 ? new Notification({ title: `${news.length} reminders`, body: news.slice(0, 3).map(x => x.subject || 'No subject').join(', ') })
      : new Notification({ title: r.subject || 'Reminder', body: `${when(r)}${r.location ? ` · ${r.location}` : ''}` });
    n.on('click', () => showReminders(w => w.show())); n.show();
  }
}

function buildMenu() {
  if (!mac) { Menu.setApplicationMenu(null); return; }
  const cmd = (label: string, command: string, accelerator?: string): Electron.MenuItemConstructorOptions => ({ label, accelerator, click: () => (BrowserWindow.getFocusedWindow() ?? main)?.webContents.send('event', { type: 'command', command } satisfies OutlookoutEvent) });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: APP_NAME, submenu: [{ role: 'about' }, { type: 'separator' }, cmd('Settings…', 'options', 'Cmd+,'), { type: 'separator' }, { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] },
    { label: 'File', submenu: [cmd('New Email', 'new-mail', 'Cmd+N'), cmd('Send / Receive', 'sync'), cmd('Print…', 'print', 'Cmd+P'), { type: 'separator' }, { role: 'close' }] },
    { role: 'editMenu' },
    { label: 'View', submenu: [cmd('Mail', 'go-mail', 'Cmd+1'), cmd('Calendar', 'go-calendar', 'Cmd+2'), cmd('People', 'go-people', 'Cmd+3'), cmd('Tasks', 'go-tasks', 'Cmd+4'), { type: 'separator' }, cmd('Find in Message', 'find', 'F4'), { type: 'separator' },
      { label: 'Bigger Text', accelerator: 'Cmd+Plus', click: () => stepTextSize(1) }, { label: 'Smaller Text', accelerator: 'Cmd+-', click: () => stepTextSize(-1) }, { label: 'Normal Text Size', accelerator: 'Cmd+0', click: () => stepTextSize(0) }, { type: 'separator' }, { role: 'togglefullscreen' }, ...(process.env.OUTLOOKOUT_DEV ? [{ role: 'reload' as const }, { role: 'toggleDevTools' as const }] : [])] },
    { role: 'windowMenu' },
  ]));
}

app.on('activate', () => { if (!comeBack()) focusMain(); });
app.on('window-all-closed', () => { if (!mac) app.quit(); });
let asking: BrowserWindow | null = null, answer: ((go: boolean) => void) | null = null, goingDown = -Infinity;
/**
 * Mail that hasn't left yet is worth a question, also when it could still be pulled back. Not while the computer is shutting down or
 * someone is logging out: that would hold it up, and the mail goes at the next start. An engine in trouble holds nobody up either.
 */
const isGoingDown = () => performance.now() - goingDown < 60_000; // someone may have called the shutdown off since
async function mayQuit(): Promise<boolean> {
  if (isGoingDown() || engine.state.state === 'locked') return true;
  const unsent = await Promise.race([engine.call('outbox.unsent', []) as Promise<Unsent[]>, new Promise<null>(r => setTimeout(r, 2000, null))]).catch(() => null);
  if (!unsent?.length) return true;
  const go = await new Promise<boolean>(done => {
    const parent = main && !main.isMinimized() ? main : undefined, { minWidth: width, minHeight: height } = least('quit'), box = { width, height }, at = parent?.getBounds();
    answer = done;
    asking = createWindow('quit', {}, { ...box, ...(at ? { parent, x: Math.round(at.x + (at.width - box.width) / 2), y: Math.round(at.y + (at.height - box.height) / 3) } : {}), resizable: false, minimizable: false, maximizable: false, fullscreenable: false });
    asking.on('closed', () => done(false)); asking.webContents.on('render-process-gone', () => done(true));
  });
  answer = null;
  if (!go) {
    if (!mac && BrowserWindow.getAllWindows().every(w => w === asking || w === windows.get('reminders'))) createMain(); // or closing this one would quit after all
    const w = asking!; asking = null; if (!w.isDestroyed()) w.close();
  }
  return go;
}
// Reminders alone don't keep the program open on Windows, where it ends with its last window.
app.on('browser-window-created', (_e, w) => w.on('closed', () => { const left = BrowserWindow.getAllWindows(), last = windows.get('reminders'); if (!mac && last && left.length === 1 && left[0] === last) last.close(); }));
let closedProperly = false;
app.on('before-quit', e => {
  if (closedProperly) return;
  // Also when asked again while this is going on: closing the last window does that by itself on Windows.
  e.preventDefault();
  if (quitting) { if (arg('hidden') === undefined && asking && !asking.isDestroyed()) asking.focus(); return; }
  quitting = true;
  void (async () => {
    if (!await mayQuit()) { quitting = false; again = null; void updates.undo(); return; }
    leaving = true;
    // Give compose windows the chance to save, then let the engine close its files properly.
    const open = BrowserWindow.getAllWindows();
    const closed = Promise.all(open.map(w => new Promise<void>(r => w.once('closed', () => r()))));
    for (const w of open) w.close();
    await Promise.race([closed, new Promise(r => setTimeout(r, 4000))]);
    await engine.stop();
    if (openDir) await rm(openDir, { recursive: true, force: true }).catch(() => {});
    // Never while the computer shuts down: an installer that is ended halfway leaves nothing that works. There is always a next time.
    if ((again || updates.due) && !isGoingDown() && !await updates.install(() => isGoingDown() ? 'leave' : again) && again && !isGoingDown()) app.relaunch({ args: again });
    closedProperly = true;
    app.quit();
  })();
});
