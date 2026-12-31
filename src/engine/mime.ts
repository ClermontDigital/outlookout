import { randomUUID } from 'node:crypto';
import { simpleParser, type AddressObject } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { direction, RTL } from '../shared/direction.ts';
import type { Address, Importance } from '../shared/types.ts';
import { finder } from '../shared/found.ts';
import { unturned } from '../shared/unsafe.ts';
import type { RemoteMessage } from './store/mailstore.ts';

export interface Part { name: string; mime: string; size: number; cid: string | null; inline: boolean; data: Buffer }
export interface Parsed {
  html: string | null; text: string; parts: Part[]; calendar: string | null;
  subject: string; from: Address; to: Address[]; cc: Address[]; bcc: Address[]; replyTo: Address[];
  date: number; messageId: string | null; inReplyTo: string | null; references: string[]; importance: Importance; header(name: string): string | null;
}

const list = (a?: AddressObject | AddressObject[]): Address[] => (Array.isArray(a) ? a : a ? [a] : []).flatMap(x => x.value).flatMap(v => v.group ?? [v]).map(v => ({ name: unturned(v.name ?? '').trim(), address: unturned(v.address ?? '') })).filter(v => v.address || v.name);
const cache = new Map<string, Parsed>();
let cached = 0;
const sizes = new Map<string, number>();

export async function parseMail(raw: Buffer, key?: string): Promise<Parsed> {
  const hit = key && cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
  const m = await simpleParser(raw, { skipImageLinks: true, skipHtmlToText: true, skipTextToHtml: true, skipTextLinks: true });
  const html = m.html || null, used = new Set([...(html ?? '').matchAll(/cid:([^"'\s)>]+)/gi)].map(x => decode(x[1]!)));
  let calendar: string | null = null;
  const parts = m.attachments.map((a, i): Part => {
    const cid = a.cid ?? null, inline = Boolean(cid && used.has(cid));
    if (/^text\/calendar/i.test(a.contentType)) calendar ??= a.content.toString('utf8');
    return { name: unturned(a.filename ?? '') || (/^message\/rfc822/i.test(a.contentType) ? 'Message.eml' : /^text\/calendar/i.test(a.contentType) ? 'invite.ics' : `attachment-${i + 1}`), mime: a.contentType || 'application/octet-stream', size: a.size, cid, inline, data: a.content };
  });
  const head = (n: string) => { const v = m.headerLines.find(h => h.key === n.toLowerCase()); return v ? v.line.slice(v.line.indexOf(':') + 1).replace(/\r?\n\s+/g, ' ').trim() : null; };
  const prio = `${head('importance') ?? ''} ${head('x-priority') ?? ''}`;
  const p: Parsed = {
    html, text: m.text ?? '', parts, calendar, subject: m.subject ?? '', from: list(m.from)[0] ?? { name: '', address: '' }, to: list(m.to), cc: list(m.cc), bcc: list(m.bcc), replyTo: list(m.replyTo),
    date: m.date?.getTime() ?? 0, messageId: m.messageId ?? null, inReplyTo: m.inReplyTo ?? null, references: Array.isArray(m.references) ? m.references : m.references ? [m.references] : [],
    importance: /high|\b[12]\b/i.test(prio) ? 2 : /low|\b[45]\b/i.test(prio) ? 0 : 1, header: head,
  };
  if (key && raw.length < 40e6) {
    cached += raw.length - (sizes.get(key) ?? 0); cache.delete(key); cache.set(key, p); sizes.set(key, raw.length);
    // The oldest make way, each taking its own size with it.
    for (const k of cache.keys()) { if (cache.size <= 12 && cached < 120e6 || k === key) break; cached -= sizes.get(k) ?? 0; sizes.delete(k); cache.delete(k); }
  }
  return p;
}
const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

export async function summarize(raw: Buffer): Promise<Omit<RemoteMessage, 'remoteId' | 'isRead' | 'flag'>> {
  const p = await parseMail(raw);
  return { messageId: p.messageId, inReplyTo: p.inReplyTo, references: p.references, subject: p.subject, from: p.from, to: p.to, cc: p.cc, bcc: p.bcc, replyTo: p.replyTo, received: p.date || Date.now(), size: raw.length, preview: previewOf(p), importance: p.importance, hasAttachments: p.parts.some(x => !x.inline) };
}

// ---- reading HTML ---------------------------------------------------------------------------------
interface Attr { name: string; value: string; from: number; to: number }
/** A tag as it was written. For an element that is taken as a whole, such as a style, `inside` is what it held. Comments and the like have no name. */
interface Tag { name: string; end: boolean; raw: string; attrs: Attr[]; inside: string }
const WHOLE = new Set(['style', 'script', 'title', 'iframe', 'object', 'applet', 'noscript', 'template']), TEXT_ONLY = new Set(['style', 'script', 'title', 'iframe']);
const NAME = /<(\/?)([a-z][^\t\n\f\r />]*)/iy, ATTR = /[\t\n\f\r /]*(?:([^\t\n\f\r />][^\t\n\f\r />=]*)([\t\n\f\r ]*=[\t\n\f\r ]*)?)?/y, BARE = /[^\t\n\f\r >]*/y;
/**
 * Goes through HTML once, by the same rules a browser uses: words come out as strings, everything else as tags. All that
 * was written comes out again in the same order, and a "<" that starts no tag comes out alone. Messages are written by
 * strangers, so nothing here may look over the same text twice (that is how a small message can take minutes), and
 * nothing may guess where a tag ends (that is how something left out can put a new tag together).
 */
function* walk(h: string): Generator<string | Tag> {
  const ends = new Map<string, number>(), other = (raw: string): Tag => ({ name: '', end: false, raw, attrs: [], inside: '' });
  const endOf = (name: string, from: number) => {
    let at = ends.get(name) ?? 0;
    if (at >= 0 && at < from) { const r = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi'); r.lastIndex = from; at = r.exec(h)?.index ?? -1; ends.set(name, at); }
    return at;
  };
  for (let i = 0; i < h.length;) {
    const lt = h.indexOf('<', i); if (lt !== i) yield h.slice(i, lt < 0 ? undefined : lt); if (lt < 0) return;
    NAME.lastIndex = lt; const m = NAME.exec(h);
    if (!m) {
      if (!/[!?/]/.test(h[lt + 1] ?? '')) { yield '<'; i = lt + 1; continue; }
      let to: number;
      if (h.startsWith('<!--', lt)) { const r = /--!?>/g; r.lastIndex = lt + 2; to = r.exec(h) ? r.lastIndex : -1; } else to = h.indexOf('>', lt) + 1;
      yield other(h.slice(lt, i = to > 0 ? to : h.length)); continue;
    }
    const attrs: Attr[] = []; let at = lt + m[0].length;
    for (;;) {
      ATTR.lastIndex = at; const a = ATTR.exec(h)!; at = ATTR.lastIndex;
      if (a[1] === undefined) break;
      const from = at - a[0].length, q = a[2] === undefined ? '' : h[at]; let value = '';
      if (q === '"' || q === "'") { const close = h.indexOf(q, at + 1); if (close < 0) { at = h.length; break; } value = h.slice(at + 1, close); at = close + 1; }
      else if (a[2] !== undefined) { BARE.lastIndex = at; value = BARE.exec(h)![0]; at = BARE.lastIndex; }
      attrs.push({ name: a[1].toLowerCase(), value, from: from - lt, to: at - lt });
    }
    if (h[at] !== '>') return yield other(h.slice(lt)); // never finished: a browser shows nothing from here on
    const name = m[2]!.toLowerCase(), end = m[1] === '/', open = ++at;
    if (!end && WHOLE.has(name)) { const e = endOf(name, open); if (e >= 0) at = e; else if (TEXT_ONLY.has(name)) at = h.length; }
    yield { name, end, raw: h.slice(lt, at), attrs, inside: h.slice(open, at) };
    i = at;
  }
}
const rewrite = (h: string, change: (t: Tag) => string) => { let out = ''; for (const t of walk(h)) out += typeof t === 'string' ? t : change(t); return out; };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bull: '•', zwnj: '', zwj: '', shy: '' };
const plain = (s: string) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e: string) => { if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all; const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1)); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; });
export function htmlToText(html: string): string {
  return plain(rewrite(html, t => /^(?:br|hr)$/.test(t.name) || (t.end && /^(?:p|div|tr|li|h\d)$/.test(t.name)) ? '\n' : t.end && /^t[dh]$/.test(t.name) ? ' ' : ''))
    .replace(/[ \t\u00a0\u200b-\u200d\u034f\u00ad\ufeff]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
export const textOf = (p: Parsed) => p.html ? htmlToText(p.html) : p.text;
export const previewOf = (p: Parsed) => textOf(p).slice(0, 2000).replace(/\s+/g, ' ').trim().slice(0, 255);

export const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const linkify = (s: string) => esc(s).replace(/\bhttps?:&#47;&#47;[^\s<]+|\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]]/gi, u => `<a href="${u}">${u}</a>`).replace(/(^|[\s(&#;])([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g, '$1<a href="mailto:$2">$2</a>');
const REMOTE = /(?:src|background|srcset|poster)\s*=\s*(?:["']\s*)?(?:https?:)?\/\/|url\(\s*(?:["']\s*)?(?:https?:)?\/\//i;
export const hasRemoteImages = (p: Parsed) => Boolean(p.html && REMOTE.test(p.html));

const LEFT_OUT = new Set([...WHOLE, '', 'html', 'head', 'body', 'embed', 'form', 'input', 'button', 'select', 'textarea', 'link', 'meta', 'base', 'frame', 'frameset', 'audio', 'video', 'source', 'portal', 'xmp', 'plaintext', 'noembed', 'noframes']);
/** The direction a tag gives to what is in it. */
const says = (t: Tag) => /^(?:rtl|ltr|auto)$/i.exec(t.attrs.find(a => a.name === 'dir')?.value.trim() ?? '')?.[0].toLowerCase() ?? /(?<![-\w])direction\s*:\s*(rtl|ltr)/i.exec(t.attrs.find(a => a.name === 'style')?.value ?? '')?.[1]!.toLowerCase();
const hasRtl = (h: string) => RTL.test(h) || (h.includes('&#') && RTL.test(plain(h)));
/** Blocks whose lines each read in the direction of their first letter, in a message that says nothing about it. */
const FREE = ':where(p,div,li,td,th,h1,h2,h3,h4,h5,h6,blockquote,pre,dt,dd,caption){unicode-bidi:plaintext}';
/** The inner part of a message, with active content taken out. The sandbox and CSP are what enforce safety; this is a second layer. */
export function innerHtml(p: Parsed): { body: string; styles: string; free?: boolean } {
  if (!p.html) return { body: `<div class="plain">${linkify(p.text)}</div>`, styles: '' };
  let out = '', page: string | null = null, dir: string | undefined, said = false; const styles: string[] = [];
  for (const t of walk(p.html)) {
    if (typeof t === 'string') { out += t === '<' ? '&lt;' : t; continue; }
    const way = t.end ? undefined : says(t); said ||= !!way || (t.name === 'style' && /(?<![-\w])direction\s*:/i.test(t.inside));
    if (way && (t.name === 'html' || t.name === 'body')) dir = way; // these two tags are left out, what they say isn't
    if (t.name === 'style' && !t.end) styles.push(t.inside);
    // What comes before the page itself is titles and settings.
    else if (t.name === 'body' && !t.end && page === null) { const bg = /^\s*([#\w]+)/.exec(t.attrs.find(a => a.name === 'bgcolor')?.value ?? '')?.[1]; page = `<div${bg ? ` style="background:${bg}"` : ''}>`; out = ''; }
    else if (!LEFT_OUT.has(t.name)) out += t.raw;
  }
  const free = !said && hasRtl(out), body = page === null ? out : `${page}${out}</div>`;
  if (free) dir = 'auto';
  return { body: dir ? `<div dir="${dir}">${body}</div>` : body, styles: styles.join('\n'), free };
}
/**
 * Dark mode. A message that paints its own background (a newsletter, a coloured table) is shown as it was designed, on
 * white. Everything else goes dark, and its text colours are kept but made light enough to read, so red is still red.
 */
const PLAIN = /^(?:white|#?f{3,8}|rgba?\(255,255,255(?:,[\d.]+)?\)|window|transparent|none|inherit|initial|unset|auto|(?:no-)?repeat|scroll|0(?:%|px)?)$/i;
const isPlain = (v: string) => v.replace(/!\s*important/i, '').replace(/\s+/g, ' ').replace(/ ?, ?|(?<=\() | (?=\))/g, m => m.includes(',') ? ',' : '').split(' ').every(w => !w || PLAIN.test(w));
const paints = (css: string) => [...css.matchAll(/(?<![-\w])background(?:-color|-image)?\s*:\s*([^;}"']*)/gi)].some(m => !isPlain(m[1]!));
const lighten = (css: string) => css.replace(/(?<![-\w])color\s*:\s*((?:[^;}"'!(]|\([^)]{0,100}\))+)/gi, (_a, c: string) => `color:oklch(from ${c.trim()} max(l,.78) c h)`)
  .replace(/(?<![-\w])background(?:-color)?\s*:\s*[^;}"']*/gi, 'background:none');
function darken(body: string, styles: string): { body: string; styles: string } | null {
  let own = paints(styles);
  const text = rewrite(body, t => {
    let raw = '', at = 0;
    for (const a of t.attrs) {
      const style = a.name === 'style', value = style || a.name === 'bgcolor' || a.name === 'background' ? plain(a.value) : '';
      if (style ? paints(value) : value && !isPlain(value.trim().replace(/^(?=[0-9a-f]{6}$)/i, '#'))) own = true;
      if (style || a.name === 'bgcolor') { raw += `${t.raw.slice(at, a.from)}${style ? ` style="${esc(lighten(value))}"` : ''}`; at = a.to; }
    }
    return raw + t.raw.slice(at);
  });
  return own ? null : { styles: lighten(styles), body: text };
}

/** Marks the words that were searched for. Pictures drawn in the text have their own rules, so those are left alone. */
function markWords(html: string, words: string[]): string {
  const find = finder(words.slice(0, 50).map(w => ({ text: w.replace(/^"|"$/g, ''), exact: w.startsWith('"'), field: '' }))); if (!find) return html;
  let out = '', apart = 0;
  for (const t of walk(html)) {
    if (typeof t !== 'string') { if (t.name === 'svg' || t.name === 'math') apart = Math.max(0, apart + (t.end ? -1 : 1)); out += t.raw; continue; }
    if (apart) { out += t; continue; }
    // Letters written as codes stay whole.
    for (const part of t.split(/(&#?\w{1,32};?)/)) { let at = 0; if (part[0] !== '&') for (const [a, b] of find(part)) { out += `${part.slice(at, a)}<mark class="lk-found">${part.slice(a, b)}</mark>`; at = b; } out += part.slice(at); }
  }
  return out;
}

export function bodyDocument(p: Parsed, id: number, opts: { dark?: boolean; print?: boolean; header?: string; find?: string[] }): string {
  const inner = innerHtml(p), night = opts.dark && !opts.print ? darken(inner.body, inner.styles) : null, dark = !!night;
  const { styles } = night ?? inner, body = opts.find?.length && !opts.print ? markWords((night ?? inner).body, opts.find) : (night ?? inner).body;
  const own = `<style>${styles.replace(/<\//g, '<\\/')}</style>`, text = body.replace(/(["'(=]\s*)cid:([^"'\s)>]+)/gi, (_a, pre: string, cid: string) => `${pre}outlookout://mail/${id}/${encodeURIComponent(decode(cid)).replace(/['()]/g, c => `%${c.charCodeAt(0).toString(16)}`)}`);
  const usual = `img{max-width:100%;height:auto}img[width]{height:auto}table{max-width:100%}pre{white-space:pre-wrap}.plain{white-space:pre-wrap;unicode-bidi:plaintext}${inner.free ? FREE : ''}a{color:${dark ? '#62abf5' : '#0f6cbd'}}blockquote{margin:0 0 0 8px;padding-left:10px;border-left:2px solid #ccc}.lk-found{background:#ffe17a!important;color:#1b1b1b!important}`;
  return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>
html{background:${dark ? '#1f1f1f' : '#fff'};color:${dark ? '#fff' : '#242424'};color-scheme:${dark ? 'dark' : 'light'}}
body{margin:${opts.print ? '0' : '12px 20px 24px'};font:14.5px/1.45 Aptos,Calibri,"Segoe UI",-apple-system,"Helvetica Neue",Arial,sans-serif;overflow-wrap:break-word}
${usual}
.lk-head{border-bottom:2px solid #000;margin-bottom:16px;padding-bottom:10px;font:13px/1.5 "Segoe UI",Arial,sans-serif}.lk-head h1{font-size:18px;margin:0 0 8px}.lk-message{contain:layout paint}
${dark ? 'font[color]{color:oklch(from attr(color type(<color>)) max(l,.78) c h)}' : ''}</style>${opts.header ? `</head><body>${opts.header}${apart(`<style>${usual}</style>${own}${text}`)}` : `${own}</head><body>${text}`}</body></html>`;
}
/** Several printed messages as one document, each beginning on a new sheet. */
export function together(docs: string[]): string {
  const START = '</head><body>', END = '</body></html>', [first = '', ...rest] = docs.map(d => d.slice(0, d.lastIndexOf(END)));
  return `${first}${rest.map(d => `<div style="break-before:page">${d.slice(d.indexOf(START) + START.length)}</div>`).join('')}${END}`;
}
/** Printed under our own From, To and date. A message kept apart like this can't restyle, cover or close anything outside its own space. */
const apart = (message: string) => `<div class="lk-message"><div><template shadowrootmode="open">${message}</template></div></div>`;

const BLOCKS = /^(?:p|div|li|ul|ol|table|td|th|h[1-6]|blockquote|pre)$/;
/** Tells other mail programs which paragraphs read from right to left. What already says so, such as a quoted message, stays as it is. */
export function withDirections(html: string): string {
  if (!hasRtl(html)) return html;
  type Open = { name: string; at: number; way?: string; own: boolean };
  const out: string[] = [], open: Open[] = [], all: Open[] = [], count = new Map<string, number>(), add = (name: string, n: number) => count.set(name, (count.get(name) ?? 0) + n);
  for (const t of walk(html)) {
    if (typeof t === 'string') {
      // Around a block that has its direction already, all the others have theirs.
      const way = direction(plain(t)); if (way) for (let i = open.length - 1; i >= 0 && !open[i]!.own && !open[i]!.way; i--) open[i]!.way = way;
    } else if (BLOCKS.test(t.name)) {
      if (t.end) { if (count.get(t.name)) for (let o = open.pop(); o; o = open.pop()) { add(o.name, -1); if (o.name === t.name) break; } }
      else { const own = says(t), o: Open = { name: t.name, at: out.length, way: own, own: !!own || !!open.at(-1)?.own }; open.push(o); all.push(o); add(t.name, 1); }
    }
    out.push(typeof t === 'string' ? t : t.raw);
  }
  // A paragraph the other way round inside one that is marked has to say so too.
  const rtl = all.some(o => !o.own && o.way === 'rtl');
  if (rtl) for (const o of all) if (!o.own && o.way) out[o.at] = out[o.at]!.replace(/^<[\w-]+/, m => `${m} dir="${o.way}"`);
  return out.join('');
}

export interface Outgoing {
  from: Address; to: Address[]; cc: Address[]; bcc: Address[]; subject: string; html: string; importance: Importance; readReceipt: boolean;
  files: { name: string; mime: string; cid?: string | null; data: Buffer }[]; messageId?: string; inReplyTo?: string | null; references?: string[]; headers?: Record<string, string>; date?: number;
}
export const newMessageId = (from: string) => `<${randomUUID()}@${/@([\w.-]+)$/.exec(from)?.[1] ?? 'outlookout.invalid'}>`;
/** Bcc stays in the stored copy so the sender can see it; SMTP strips it from what recipients get. */
export async function buildMail(o: Outgoing): Promise<Buffer> {
  // Many mail apps refuse pictures embedded as data: links, so send those as proper inline attachments.
  const pictures: Outgoing['files'] = [];
  const body = rewrite(withDirections(o.html), t => {
    const src = t.name === 'img' ? t.attrs.find(a => a.name === 'src') : undefined, m = src && /^data:(image\/[\w.+-]+);base64,/i.exec(src.value); if (!m) return t.raw;
    const mime = m[1]!, cid = `${randomUUID()}@outlookout`;
    pictures.push({ name: `image${pictures.length + 1}.${mime.slice(6).replace('jpeg', 'jpg').replace(/\W.*/, '')}`, mime, cid, data: Buffer.from(src.value.slice(m[0].length), 'base64') });
    return `${t.raw.slice(0, src.from)} src="cid:${cid}"${t.raw.slice(src.to)}`;
  });
  const html = `<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head><body>${body}</body></html>`;
  const mail = new MailComposer({
    from: o.from, to: o.to, cc: o.cc, bcc: o.bcc, subject: o.subject, html, text: htmlToText(o.html), date: new Date(o.date ?? Date.now()), messageId: o.messageId,
    inReplyTo: o.inReplyTo ?? undefined, references: o.references,
    attachments: [...o.files, ...pictures].map(f => ({ filename: f.name, contentType: f.mime, content: f.data, cid: f.cid ?? undefined, contentDisposition: f.cid ? 'inline' as const : 'attachment' as const })),
    headers: { ...o.headers, ...(o.importance === 2 ? { Importance: 'high', 'X-Priority': '1' } : o.importance === 0 ? { Importance: 'low', 'X-Priority': '5' } : {}), ...(o.readReceipt ? { 'Disposition-Notification-To': o.from.address } : {}) }, disableFileAccess: true, disableUrlAccess: true,
  }).compile();
  mail.keepBcc = true;
  return await mail.build();
}
