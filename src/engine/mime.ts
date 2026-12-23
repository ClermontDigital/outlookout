import { randomUUID } from 'node:crypto';
import { simpleParser, type AddressObject } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import type { Address, Importance } from '../shared/types.ts';
import type { RemoteMessage } from './store/mailstore.ts';

export interface Part { name: string; mime: string; size: number; cid: string | null; inline: boolean; data: Buffer }
export interface Parsed {
  html: string | null; text: string; parts: Part[]; calendar: string | null;
  subject: string; from: Address; to: Address[]; cc: Address[]; bcc: Address[]; replyTo: Address[];
  date: number; messageId: string | null; inReplyTo: string | null; references: string[]; importance: Importance; header(name: string): string | null;
}

const list = (a?: AddressObject | AddressObject[]): Address[] => (Array.isArray(a) ? a : a ? [a] : []).flatMap(x => x.value).flatMap(v => v.group ?? [v]).map(v => ({ name: v.name ?? '', address: v.address ?? '' })).filter(v => v.address || v.name);
const cache = new Map<string, Parsed>();
let cached = 0;

export async function parseMail(raw: Buffer, key?: string): Promise<Parsed> {
  const hit = key && cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
  const m = await simpleParser(raw, { skipImageLinks: true, skipHtmlToText: true, skipTextToHtml: true, skipTextLinks: true });
  const html = m.html || null, used = new Set([...(html ?? '').matchAll(/cid:([^"'\s)>]+)/gi)].map(x => decode(x[1]!)));
  let calendar: string | null = null;
  const parts = m.attachments.map((a, i): Part => {
    const cid = a.cid ?? null, inline = Boolean(cid && used.has(cid));
    if (/^text\/calendar/i.test(a.contentType)) calendar ??= a.content.toString('utf8');
    return { name: a.filename || (/^message\/rfc822/i.test(a.contentType) ? 'Message.eml' : /^text\/calendar/i.test(a.contentType) ? 'invite.ics' : `attachment-${i + 1}`), mime: a.contentType || 'application/octet-stream', size: a.size, cid, inline, data: a.content };
  });
  const head = (n: string) => { const v = m.headerLines.find(h => h.key === n.toLowerCase()); return v ? v.line.slice(v.line.indexOf(':') + 1).replace(/\r?\n\s+/g, ' ').trim() : null; };
  const prio = `${head('importance') ?? ''} ${head('x-priority') ?? ''}`;
  const p: Parsed = {
    html, text: m.text ?? '', parts, calendar, subject: m.subject ?? '', from: list(m.from)[0] ?? { name: '', address: '' }, to: list(m.to), cc: list(m.cc), bcc: list(m.bcc), replyTo: list(m.replyTo),
    date: m.date?.getTime() ?? 0, messageId: m.messageId ?? null, inReplyTo: m.inReplyTo ?? null, references: Array.isArray(m.references) ? m.references : m.references ? [m.references] : [],
    importance: /high|\b[12]\b/i.test(prio) ? 2 : /low|\b[45]\b/i.test(prio) ? 0 : 1, header: head,
  };
  if (key && raw.length < 40e6) {
    cache.set(key, p); cached += raw.length;
    for (const k of cache.keys()) { if (cache.size <= 12 && cached < 120e6) break; if (k === key) break; cached -= raw.length; cache.delete(k); }
    if (cache.size === 1) cached = raw.length;
  }
  return p;
}
const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

export async function summarize(raw: Buffer): Promise<Omit<RemoteMessage, 'remoteId' | 'isRead' | 'flag'>> {
  const p = await parseMail(raw);
  return { messageId: p.messageId, inReplyTo: p.inReplyTo, references: p.references, subject: p.subject, from: p.from, to: p.to, cc: p.cc, bcc: p.bcc, replyTo: p.replyTo, received: p.date || Date.now(), size: raw.length, preview: previewOf(p), importance: p.importance, hasAttachments: p.parts.some(x => !x.inline) };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bull: '•', zwnj: '', zwj: '', shy: '' };
export function htmlToText(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, '').replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d|hr)\b[^>]*>/gi, '\n').replace(/<\/t[dh]>/gi, ' ').replace(/<[^>]*>/g, '')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e: string) => { if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all; const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1)); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; })
    .replace(/[ \t\u00a0\u200b-\u200d\u034f\u00ad\ufeff]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
export const textOf = (p: Parsed) => p.html ? htmlToText(p.html) : p.text;
export const previewOf = (p: Parsed) => textOf(p).slice(0, 2000).replace(/\s+/g, ' ').trim().slice(0, 255);

export const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const linkify = (s: string) => esc(s).replace(/\bhttps?:&#47;&#47;[^\s<]+|\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]]/gi, u => `<a href="${u}">${u}</a>`).replace(/(^|[\s(&#;])([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g, '$1<a href="mailto:$2">$2</a>');
const REMOTE = /(?:src|background|srcset|poster)\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\//i;
export const hasRemoteImages = (p: Parsed) => Boolean(p.html && REMOTE.test(p.html));

/** The inner part of a message, with active content taken out. The sandbox and CSP are what enforce safety; this is a second layer. */
export function innerHtml(p: Parsed): { body: string; styles: string } {
  if (!p.html) return { body: `<div class="plain">${linkify(p.text)}</div>`, styles: '' };
  const h = p.html.replace(/<!--(?!\[if)[\s\S]*?-->/g, '').replace(/<(script|iframe|object|applet|noscript|template|title)\b[\s\S]*?<\/\1\s*>/gi, '').replace(/<\/?(script|iframe|object|embed|applet|form|input|button|select|textarea|link|meta|base|frame|frameset|audio|video|source|portal)\b[^>]*>/gi, '');
  const styles = [...h.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)].map(s => s[1]).join('\n');
  const body = h.replace(/<style\b[\s\S]*?<\/style\s*>/gi, '').replace(/^[\s\S]*?<body\b([^>]*)>/i, (_a, attrs: string) => { const bg = /bgcolor\s*=\s*["']?([#\w]+)/i.exec(attrs)?.[1]; return `<div${bg ? ` style="background:${bg}"` : ''}>`; }).replace(/<\/body[\s\S]*$/i, '</div>').replace(/<\/?(html|head|body)\b[^>]*>/gi, '');
  return { body, styles };
}
/**
 * Dark mode. A message that paints its own background (a newsletter, a coloured table) is shown as it was designed, on
 * white. Everything else goes dark, and its text colours are kept but made light enough to read, so red is still red.
 */
const PLAIN = /^(?:white|#?f{3,8}|rgba?\(255,255,255(?:,[\d.]+)?\)|window|transparent|none|inherit|initial|unset|auto|(?:no-)?repeat|scroll|0(?:%|px)?)$/i;
const isPlain = (v: string) => v.replace(/!\s*important/i, '').replace(/\s*,\s*|(?<=\()\s+|\s+(?=\))/g, m => m.includes(',') ? ',' : '').split(/\s+/).every(w => !w || PLAIN.test(w));
const paints = (css: string) => [...css.matchAll(/(?<![-\w])background(?:-color|-image)?\s*:\s*([^;}"']*)/gi)].some(m => !isPlain(m[1]!));
const lighten = (css: string) => css.replace(/(?<![-\w])color\s*:\s*((?:[^;}"'!(]|\([^)]{0,100}\))+)/gi, (_a, c: string) => `color:oklch(from ${c.trim()} max(l,.78) c h)`)
  .replace(/(?<![-\w])background(?:-color)?\s*:\s*[^;}"']*/gi, 'background:none');
const TAG = /<[a-z][^<>]*>/gi, STYLE = /(\sstyle\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/gi;
function darken(body: string, styles: string): { body: string; styles: string } | null {
  if (paints(styles)) return null;
  for (const [tag] of body.matchAll(TAG)) {
    for (const m of tag.matchAll(STYLE)) if (paints(decodeQuotes(m[2]!.replace(/^["']/, '').replace(/["']$/, '')))) return null;
    const own = /\s(?:bgcolor|background)\s*=\s*["']?\s*([^\s"'>]+)/i.exec(tag)?.[1];
    if (own && !isPlain(own.replace(/^(?=[0-9a-f]{6}$)/i, '#'))) return null;
  }
  return { styles: lighten(styles), body: body.replace(TAG, tag => tag.replace(STYLE, (_a, pre: string, css: string) => pre + lighten(css)).replace(/\sbgcolor\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')) };
}
const decodeQuotes = (s: string) => s.replace(/&quot;|&#34;|&apos;|&#39;/gi, ' ');

export function bodyDocument(p: Parsed, id: number, opts: { dark?: boolean; print?: boolean; header?: string }): string {
  const inner = innerHtml(p), night = opts.dark && !opts.print ? darken(inner.body, inner.styles) : null, dark = !!night;
  const { body, styles } = night ?? inner;
  return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>
html{background:${dark ? '#1f1f1f' : '#fff'};color:${dark ? '#fff' : '#242424'};color-scheme:${dark ? 'dark' : 'light'}}
body{margin:${opts.print ? '0' : '12px 20px 24px'};font:14.5px/1.45 Aptos,Calibri,"Segoe UI",-apple-system,"Helvetica Neue",Arial,sans-serif;overflow-wrap:break-word}
img{max-width:100%;height:auto}img[width]{height:auto}table{max-width:100%}pre{white-space:pre-wrap}.plain{white-space:pre-wrap}a{color:${dark ? '#62abf5' : '#0f6cbd'}}blockquote{margin:0 0 0 8px;padding-left:10px;border-left:2px solid #ccc}
.lk-head{border-bottom:2px solid #000;margin-bottom:16px;padding-bottom:10px;font:13px/1.5 "Segoe UI",Arial,sans-serif}.lk-head h1{font-size:18px;margin:0 0 8px}
${dark ? 'font[color]{color:oklch(from attr(color type(<color>)) max(l,.78) c h)}' : ''}</style><style>${styles.replace(/<\//g, '<\\/')}</style></head><body>${opts.header ?? ''}${body.replace(/(["'(=]\s*)cid:([^"'\s)>]+)/gi, (_a, pre: string, cid: string) => `${pre}lookout://mail/${id}/${encodeURIComponent(decode(cid))}`)}</body></html>`;
}

export interface Outgoing {
  from: Address; to: Address[]; cc: Address[]; bcc: Address[]; subject: string; html: string; importance: Importance; readReceipt: boolean;
  files: { name: string; mime: string; cid?: string | null; data: Buffer }[]; messageId?: string; inReplyTo?: string | null; references?: string[]; headers?: Record<string, string>; date?: number;
}
export const newMessageId = (from: string) => `<${randomUUID()}@${/@([\w.-]+)$/.exec(from)?.[1] ?? 'lookout.invalid'}>`;
/** Bcc stays in the stored copy so the sender can see it; SMTP strips it from what recipients get. */
export async function buildMail(o: Outgoing): Promise<Buffer> {
  // Many mail apps refuse pictures embedded as data: links, so send those as proper inline attachments.
  const pictures: Outgoing['files'] = [];
  const body = o.html.replace(/(<img\b[^>]*?\ssrc\s*=\s*)(["'])data:(image\/[\w.+-]+);base64,([^"']+)\2/gi, (_a, pre: string, q: string, mime: string, data: string) => {
    const cid = `${randomUUID()}@lookout`;
    pictures.push({ name: `image${pictures.length + 1}.${mime.slice(6).replace('jpeg', 'jpg').replace(/\W.*/, '')}`, mime, cid, data: Buffer.from(data, 'base64') });
    return `${pre}${q}cid:${cid}${q}`;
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
