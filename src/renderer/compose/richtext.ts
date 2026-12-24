import { call, isMac, mod } from '../lib/api.ts';
import type { Pictures } from './pictures.ts';
import { BLANK, BODY, QUOTE, SIGNATURE, clean, cleanPaste, inert } from './sanitize.ts';

export interface Format { bold: boolean; italic: boolean; underline: boolean; strike: boolean; bullets: boolean; numbers: boolean; align: 'left' | 'center' | 'right' | 'justify'; font: string; size: number; link: boolean }
export const NO_FORMAT: Format = { bold: false, italic: false, underline: false, strike: false, bullets: false, numbers: false, align: 'left', font: '', size: 0, link: false };

interface Events {
  change: () => void;
  format: (f: Format) => void;
  /** Files pasted into the text. Pictures should be placed with insertPicture, everything else attached. */
  files: (files: File[]) => void;
  /** A picture that arrived inside pasted html and needs storing under this content id. */
  embed: (cid: string, file: File) => void;
  askLink: () => void;
}
/** Formatting that, with nothing selected, is for what is typed next. */
const TYPING = new Set(['bold', 'italic', 'underline', 'strikeThrough', 'fontName', 'fontSize', 'foreColor', 'hiliteColor', 'backColor']);
const BLOCKS = 'div, p, li, td, th, h1, h2, h3, h4, h5, h6, blockquote, pre';
export const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
export const newCid = () => `${crypto.randomUUID()}@outlookout`;
const EMPTY = '<div><br></div>';
const URL_AT_END = /(?:^|[\s(])((?:https?:\/\/|www\.)[^\s<>"]+[^\s<>".,;:!?)'\]]|[^\s<>()@,;:]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i;

const SERIF = /^(times|georgia|cambria|garamond|palatino)/i, MONO = /^(consolas|courier)/i;
/** A font with sensible stand-ins, for people who don't have it. */
export const fontStack = (name: string) => `${/\s/.test(name) ? `"${name}"` : name}, ${SERIF.test(name) ? 'Georgia, serif' : MONO.test(name) ? 'monospace' : 'Calibri, Arial, sans-serif'}`;
export const fontName = (stack: string) => stack.split(',')[0]!.replace(/["']/g, '').trim();

/** Returns a safe, complete address, or null when it isn't one we allow in mail. */
export function tidyUrl(raw: string): string | null {
  let url = raw.trim();
  if (!url) return null;
  if (/^[^\s@/:]+@[^\s@/:]+\.[^\s@]+$/.test(url)) url = `mailto:${url}`;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
  if (!/^(https?|mailto|tel|sips?):/i.test(url)) return null;
  try { return new URL(url).href; } catch { return null; }
}

/** Rich text editing on one contenteditable element. */
export class RichText {
  readonly root: HTMLElement;
  private pictures: Pictures;
  private on: Events;
  private range: Range | null = null;
  private size = 0;
  private dragging = false;
  /** What was chosen for the text typed next, and where. The browser forgets it as soon as the focus goes to the toolbar or a menu for one more choice. */
  private next: { node: Node; offset: number; chosen: Map<string, string | boolean> } | null = null;
  private last = '';
  private stop = new AbortController();
  private inDialog: boolean;

  /** inDialog: a short text among other fields. Embedded pictures stay as they are, for there is nowhere to attach files, and Tab goes on to the next field. */
  constructor(root: HTMLElement, pictures: Pictures, on: Events, inDialog = false) {
    this.inDialog = inDialog;
    this.root = root; this.pictures = pictures; this.on = on;
    const listen = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => root.addEventListener(type, fn, { signal: this.stop.signal });
    listen('input', () => { this.next = null; this.settle(); this.on.change(); });
    listen('focus', () => this.resume());
    listen('keydown', e => this.key(e));
    listen('paste', e => this.paste(e));
    listen('dragstart', () => { this.dragging = true; });
    listen('dragend', () => { this.dragging = false; });
    listen('drop', e => this.drop(e));
    listen('click', e => {
      const a = (e.target as Element).closest('a');
      if (a && mod(e)) { e.preventDefault(); void call('host.openLink', a.href).catch(() => {}); }
    });
    document.addEventListener('selectionchange', () => this.track(), { signal: this.stop.signal });
    document.execCommand('defaultParagraphSeparator', false, 'div');
  }
  destroy() { this.stop.abort(); }

  /** Replace everything with html from outside. */
  load(html: string) {
    this.root.innerHTML = clean(html);
    const wrap = this.root.children.length === 1 && this.root.firstElementChild!.id === BODY ? this.root.firstElementChild as HTMLElement : null;
    if (wrap) {
      if (wrap.style.fontFamily) this.root.style.fontFamily = wrap.style.fontFamily;
      if (wrap.style.fontSize) this.root.style.fontSize = wrap.style.fontSize;
      wrap.replaceWith(...wrap.childNodes);
    }
    // A plain <p> puts a blank line after every Enter; Outlook's paragraphs have no gap.
    for (const p of this.root.querySelectorAll(':scope > p')) if (!p.attributes.length && !p.textContent) { const d = document.createElement('div'); d.append(...p.childNodes); p.replaceWith(d); }
    const first = this.root.firstElementChild;
    if (!this.root.hasChildNodes() || first?.id === QUOTE || first?.id === SIGNATURE) this.root.insertAdjacentHTML('afterbegin', EMPTY);
    for (const a of this.root.querySelectorAll('a')) if (!/^(tel|sips?):/i.test(a.href)) a.title = `${a.href}\n${isMac ? 'Cmd' : 'Ctrl'}+click to follow the link`;
    this.storeEmbedded(this.root);
    void this.pictures.show(this.root);
  }

  focusStart() {
    this.root.focus({ preventScroll: true });
    const r = document.createRange();
    r.setStart(this.root.firstElementChild ?? this.root, 0); r.collapse(true);
    this.select(r);
    this.root.scrollTop = 0;
  }
  /** The text has moved down by this much. Scroll it back from where it was, but never so far that the caret's line is hidden. */
  hold(by: number, from: number) {
    const el = this.root, writing = document.activeElement === el && this.range;
    const room = writing ? (writing.getClientRects()[0] ?? this.at()!.getBoundingClientRect()).top - el.getBoundingClientRect().top - 8 : from && by;
    el.scrollTop = from + Math.min(by, Math.max(0, room));
  }
  private select(r: Range) { const s = getSelection()!; s.removeAllRanges(); s.addRange(r); this.range = r.cloneRange(); }
  /** Give focus back to the text with the selection it had before a menu or dialog took over. */
  restore() {
    if (document.activeElement !== this.root) this.root.focus({ preventScroll: true });
    if (this.range && this.root.contains(this.range.commonAncestorContainer)) this.select(this.range);
  }
  exec(cmd: string, value?: string) {
    if (cmd === 'removeFormat') this.next = null; // that goes for what was chosen for the next words, too
    this.restore();
    document.execCommand('styleWithCSS', false, 'true');
    this.resume();
    const ok = document.execCommand(cmd, false, value), s = getSelection();
    if (TYPING.has(cmd) && s?.isCollapsed && s.anchorNode) (this.next ??= { node: s.anchorNode, offset: s.anchorOffset, chosen: new Map() }).chosen.set(cmd, value ?? document.queryCommandState(cmd));
    this.settle(); this.track();
    return ok;
  }
  private resume() {
    const s = getSelection();
    if (!this.next || !s?.isCollapsed || s.anchorNode !== this.next.node || s.anchorOffset !== this.next.offset) { this.next = null; return; }
    for (const [cmd, v] of [...this.next.chosen]) if (typeof v === 'string') document.execCommand(cmd, false, v); else if (document.queryCommandState(cmd) !== v) document.execCommand(cmd);
  }
  setSize(pt: number) { this.size = pt; this.exec('fontSize', '7'); }
  /** Chromium only knows seven sizes; the largest is used as a marker and replaced with the real one. */
  private settle() {
    if (!this.root.hasChildNodes()) { this.root.innerHTML = EMPTY; this.select(rangeAt(this.root.firstChild!, 0)); }
    if (this.size) for (const el of this.root.querySelectorAll<HTMLElement>('[style*="xxx-large"]')) el.style.fontSize = `${this.size}pt`;
  }

  private at(): Element | null {
    const n = this.range?.startContainer;
    return n instanceof Element ? n.childNodes[this.range!.startOffset] instanceof Element && this.range!.collapsed === false ? n.childNodes[this.range!.startOffset] as Element : n : n?.parentElement ?? null;
  }
  private track() {
    const s = getSelection();
    if (!s?.rangeCount || !this.root.contains(s.anchorNode)) return;
    this.range = s.getRangeAt(0).cloneRange();
    if (this.next && (s.anchorNode !== this.next.node || s.anchorOffset !== this.next.offset || !s.isCollapsed)) this.next = null;
    const is = (c: string) => document.queryCommandState(c);
    const css = getComputedStyle(this.at() ?? this.root);
    const pending = document.queryCommandValue('fontSize') === '7' && this.size && this.range.collapsed ? this.size : 0;
    const f: Format = {
      bold: is('bold'), italic: is('italic'), underline: is('underline'), strike: is('strikeThrough'), bullets: is('insertUnorderedList'), numbers: is('insertOrderedList'),
      align: is('justifyCenter') ? 'center' : is('justifyRight') ? 'right' : is('justifyFull') ? 'justify' : 'left',
      font: fontName(document.queryCommandValue('fontName') || css.fontFamily), size: pending || Math.round(parseFloat(css.fontSize) * 1.5) / 2, link: !!this.link(),
    };
    const key = JSON.stringify(f);
    if (key !== this.last) { this.last = key; this.on.format(f); }
  }

  insertHtml(html: string) { this.exec('insertHTML', html); }
  insertPicture(url: string, cid: string, width: number, alt: string) { this.insertHtml(`<img src="${url}" data-cid="${esc(cid)}" alt="${esc(alt)}"${width ? ` width="${width}"` : ''}>`); }
  insertTable(rows: number, cols: number) {
    const cell = '<td style="border:1px solid #A6A6A6;padding:2px 7px;vertical-align:top;min-width:40px"><br></td>';
    this.insertHtml(`<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;table-layout:fixed"><tbody>${`<tr>${cell.repeat(cols)}</tr>`.repeat(rows)}</tbody></table>${EMPTY}`);
    const cells = [...this.root.querySelectorAll('table')].filter(t => t.compareDocumentPosition(this.range!.startContainer) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1)?.querySelector('td');
    if (cells) this.select(rangeAt(cells, 0));
  }

  link(): HTMLAnchorElement | null { const a = this.at()?.closest('a') ?? null; return a && this.root.contains(a) ? a : null; }
  linkText() { return this.link()?.textContent ?? this.range?.toString() ?? ''; }
  setLink(text: string, href: string) {
    const a = this.link();
    this.restore();
    if (a) { const r = document.createRange(); r.selectNode(a); this.select(r); }
    this.insertHtml(`<a href="${esc(href)}">${esc(text || href)}</a>`);
  }
  unlink() { const a = this.link(); if (!a) return; const r = document.createRange(); r.selectNodeContents(a); this.range = r; this.exec('unlink'); }

  /** The signature in this message, in the form gist() gives, or null if it has none. */
  signature() { const el = this.root.querySelector(`#${SIGNATURE}`); return el && gist(el); }
  /** Swap the signature block, or add one above the quoted message. */
  setSignature(html: string | null, quiet = false) {
    const old = this.root.querySelector(`#${SIGNATURE}`);
    const el = document.createElement('div');
    el.id = SIGNATURE;
    if (html) { el.innerHTML = clean(html); this.storeEmbedded(el); void this.pictures.show(el); }
    if (old) { if (html) old.replaceWith(el); else old.remove(); }
    else if (html) { const quote = this.root.querySelector(`#${QUOTE}`); if (quote) quote.before(el); else { this.root.insertAdjacentHTML('beforeend', EMPTY); this.root.append(el); } }
    if (!quiet) this.on.change();
  }

  /** What the person wrote themselves, without the signature or the quoted message. */
  ownText() {
    const copy = this.root.cloneNode(true) as HTMLElement;
    copy.querySelectorAll(`#${QUOTE}, #${SIGNATURE}`).forEach(e => e.remove());
    copy.querySelectorAll(`br, ${BLOCKS}`).forEach(e => e.before('\n'));
    return copy.textContent!.trim();
  }
  hasOwnPictures() { return [...this.root.querySelectorAll('img')].some(i => !i.closest(`#${QUOTE}, #${SIGNATURE}`)); }

  /** Turn pictures written into the html itself into attachments; many mail programs won't show them otherwise. */
  private storeEmbedded(root: ParentNode) {
    if (!this.inDialog) for (const img of root.querySelectorAll('img')) {
      const src = img.getAttribute('src') ?? '', m = /^data:(image\/[a-z]+);base64,(.+)$/is.exec(src);
      if (!m || src === BLANK) continue;
      try {
        const data = Uint8Array.from(atob(m[2]!.replace(/\s/g, '')), c => c.charCodeAt(0)), cid = newCid();
        img.src = this.pictures.add(cid, data, m[1]!); img.dataset.cid = cid;
        this.on.embed(cid, new File([data], `picture.${m[1]!.split('/')[1]!.replace('jpeg', 'jpg')}`, { type: m[1] }));
      } catch { img.remove(); }
    }
  }
  /** Clean html from the clipboard or a drop. */
  private prepare(html: string): string {
    const t = document.createElement('template');
    t.innerHTML = cleanPaste(this.pictures.toCid(html));
    void this.pictures.show(t.content);
    for (const img of t.content.querySelectorAll('img')) if (img.getAttribute('src') === BLANK ? !img.dataset.remote : !img.getAttribute('src')) img.remove();
    this.storeEmbedded(t.content);
    return t.innerHTML;
  }
  private insertFrom(d: DataTransfer) {
    const html = d.getData('text/html'), text = d.getData('text/plain');
    if (html) this.insertHtml(this.prepare(html));
    else if (text) { this.exec('insertText', text); this.autoLink(); }
  }
  private paste(e: ClipboardEvent) {
    const d = e.clipboardData;
    if (!d) return;
    e.preventDefault(); e.stopPropagation(); this.track();
    const files = [...d.files], html = d.getData('text/html');
    // A copied picture often comes with html that only points at the original; the file itself is better.
    const justPicture = files.some(f => f.type.startsWith('image/')) && !new DOMParser().parseFromString(html, 'text/html').body.textContent!.trim();
    if (files.length && (!html || justPicture)) this.on.files(files); else this.insertFrom(d);
  }
  private drop(e: DragEvent) {
    const d = e.dataTransfer;
    if (!d || this.dragging || d.files.length) return;
    e.preventDefault(); e.stopPropagation();
    this.caretAt(e.clientX, e.clientY); this.insertFrom(d);
  }
  caretAt(x: number, y: number) {
    const p = document.caretPositionFromPoint(x, y);
    if (p && this.root.contains(p.offsetNode)) this.select(rangeAt(p.offsetNode, p.offset));
  }

  private block() { const b = this.at()?.closest(BLOCKS); return b && b !== this.root && this.root.contains(b) ? b : this.root; }
  /** Text between the start of the paragraph and the caret. */
  private before() {
    if (!this.range?.collapsed) return '';
    const r = document.createRange();
    r.setStart(this.block(), 0); r.setEnd(this.range.startContainer, this.range.startOffset);
    const s = r.toString();
    // Without a block of its own the first line sits directly in the root; stop at the last line break.
    return s.slice(s.lastIndexOf('\n') + 1);
  }
  private autoLink() {
    const node = this.range?.startContainer, end = this.range?.startOffset ?? 0;
    if (!(node instanceof Text) || this.link()) return;
    const url = URL_AT_END.exec(node.data.slice(0, end))?.[1], href = url && tidyUrl(url);
    if (!href) return;
    const r = document.createRange(), caret = document.createRange();
    r.setStart(node, end - url.length); r.setEnd(node, end);
    this.select(r); this.exec('createLink', href);
    caret.setStartAfter(this.link() ?? node); caret.collapse(true); this.select(caret);
  }

  private key(e: KeyboardEvent) {
    this.track();
    const k = e.key.toLowerCase();
    if (mod(e) && !e.altKey) {
      const cmd = e.shiftKey ? { l: 'insertUnorderedList' }[k] : { b: 'bold', i: 'italic', u: 'underline', l: 'justifyLeft', e: 'justifyCenter', r: 'justifyRight', ' ': 'removeFormat' }[k];
      if (cmd) { e.preventDefault(); this.exec(cmd); }
      else if (k === 'k') { e.preventDefault(); this.on.askLink(); }
      else if (e.shiftKey && (e.code === 'Period' || e.code === 'Comma')) { e.preventDefault(); this.setSize(nextSize(JSON.parse(this.last).size, e.code === 'Period' ? 1 : -1)); }
      return;
    }
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) this.tab(e);
    else if (e.key === ' ' || e.key === 'Enter') {
      const start = this.before();
      if (e.key === ' ' && /^([*-]|1[.)])$/.test(start) && !this.at()?.closest('li')) {
        e.preventDefault();
        for (let i = 0; i < start.length; i++) document.execCommand('delete');
        this.track(); this.exec(start.startsWith('1') ? 'insertOrderedList' : 'insertUnorderedList');
      } else this.autoLink();
    }
  }
  /** Tab indents a list, moves through a table, or types a tab. Shift+Tab elsewhere leaves the text, and in a dialog so does Tab. */
  private tab(e: KeyboardEvent) {
    const at = this.at(), cell = at?.closest('td, th'), item = at?.closest('li');
    if (item && this.root.contains(item)) { e.preventDefault(); this.exec(e.shiftKey ? 'outdent' : 'indent'); }
    else if (cell && this.root.contains(cell)) {
      const table = cell.closest('table')!, cells = [...table.querySelectorAll('td, th')], i = cells.indexOf(cell) + (e.shiftKey ? -1 : 1);
      if (i < 0) return;
      e.preventDefault();
      if (!cells[i]) {
        const row = cell.parentElement!.cloneNode(true) as HTMLElement;
        for (const c of row.children) c.innerHTML = '<br>';
        cell.parentElement!.after(row); this.on.change();
        this.select(rangeAt(row.firstElementChild!, 0));
      } else { const r = document.createRange(); r.selectNodeContents(cells[i]); if (!cells[i].textContent) r.collapse(true); this.select(r); }
    } else if (!e.shiftKey && !this.inDialog) { e.preventDefault(); this.exec('insertText', '\t'); }
  }
}

/** A signature however its pictures and links are kept at the moment, so that one nobody has changed is recognised. */
function gist(el: Element) {
  const copy = inert.importNode(el, true);
  for (const i of copy.querySelectorAll('img')) for (const a of ['src', 'alt', 'data-cid']) i.removeAttribute(a);
  for (const a of copy.querySelectorAll('a')) a.removeAttribute('title');
  return copy.innerHTML.replace(/\s+/g, ' ').trim();
}
export function signatureGist(html: string) { const el = inert.createElement('div'); el.innerHTML = clean(html); return gist(el); }

function rangeAt(n: Node, offset: number) { const r = document.createRange(); r.setStart(n, offset); r.collapse(true); return r; }
export const SIZES = [8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48, 72];
export const nextSize = (now: number, d: 1 | -1) => (d > 0 ? SIZES.find(s => s > now) : SIZES.findLast(s => s < now)) ?? now;
