import { createHash } from 'node:crypto';
import type { Address } from '../../shared/types.ts';

export interface FilePart { name: string; type: string; data: Uint8Array; cid?: string; inline?: boolean }
export interface MailParts { headers: [name: string, value: string][]; text?: string; html?: string; calendar?: { ics: string; method: string }; files?: FilePart[] }

const ascii = /^[\x20-\x7e]*$/;
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

/** Header text as is when it can be, otherwise in RFC 2047 encoded words. */
export function encodeWords(s: string): string {
  if (ascii.test(s) && !s.includes('=?') && s.split(/\s/).every(w => w.length < 200)) return s;
  const words: string[] = []; let word = '', bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > 42) { words.push(word); word = ''; bytes = 0; }
    word += ch; bytes += n;
  }
  return [...words, word].map(w => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join(' ');
}
export function mailbox(a: Address): string {
  const address = clean(a.address).replace(/[<>\s]/g, ''), name = clean(a.name);
  if (!name || name === address) return address ? `<${address}>` : '';
  const shown = !ascii.test(name) ? encodeWords(name) : /^[\w !#$%&'*+/=?^`{|}~-]+$/.test(name) ? name : `"${name.replace(/["\\]/g, '\\$&')}"`;
  return `${shown} <${address}>`;
}
/** Addresses without a usable address keep the name, as an empty group, so nothing about who was written to is lost. */
export const mailboxes = (list: Address[]) => list.map(a => a.address ? mailbox(a) : a.name ? `${encodeWords(`"${clean(a.name).replace(/["\\]/g, '')}"`)}:;` : '').filter(Boolean).join(', ');

function fold(name: string, value: string): string {
  let line = `${name}:`; const lines: string[] = [];
  for (const word of clean(value).split(' ')) {
    if (line.length + word.length + 1 > 76 && line.trim() && !line.endsWith(':')) { lines.push(line); line = ''; }
    line += ` ${word}`;
  }
  return [...lines, line].join('\r\n');
}

/** Wrapped base64, built in pieces so one huge attachment never needs an equally huge string. */
function base64(data: Uint8Array): Buffer {
  const src = Buffer.from(data.buffer, data.byteOffset, data.byteLength), lines = Math.ceil(src.length / 57);
  const out = Buffer.allocUnsafe(Math.ceil(src.length / 3) * 4 + lines * 2); let at = 0;
  for (let i = 0; i < src.length; i += 57) { at += out.write(src.subarray(i, i + 57).toString('base64'), at, 'latin1'); out[at++] = 13; out[at++] = 10; }
  return out.subarray(0, at);
}
function quoted(src: Buffer): Buffer {
  const out = Buffer.allocUnsafe(src.length * 3 + Math.ceil(src.length / 20) * 3 + 8), hex = '0123456789ABCDEF'; let at = 0, col = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!, next = src[i + 1];
    if (c === 10) { out[at++] = 13; out[at++] = 10; col = 0; continue; }
    const safe = (c > 32 && c < 127 && c !== 61) || ((c === 32 || c === 9) && next !== 10 && next !== undefined);
    if (col + (safe ? 1 : 3) > 75) { out[at++] = 61; out[at++] = 13; out[at++] = 10; col = 0; }
    if (safe) { out[at++] = c; col++; } else { out[at++] = 61; out[at++] = hex.charCodeAt(c >> 4); out[at++] = hex.charCodeAt(c & 15); col += 3; }
  }
  return out.subarray(0, at);
}

interface Entity { head: string[]; body: Buffer[] }
const LF = Buffer.from('\r\n');
function textEntity(type: string, text: string): Entity {
  const lf = text.replace(/\r\n?/g, '\n'), src = Buffer.from(lf);
  let high = 0, width = 0, widest = 0; for (const c of src) { if (c > 126 || c === 0) high++; if (c === 10) width = 0; else if (++width > widest) widest = width; }
  const seven = !high && widest < 900;
  const [encoding, body] = seven ? ['7bit', Buffer.from(lf.replace(/\n/g, '\r\n'))] : high * 5 > src.length ? ['base64', base64(src)] : ['quoted-printable', quoted(src)];
  return { head: [`Content-Type: ${type}`, `Content-Transfer-Encoding: ${encoding}`], body: [body] };
}
function fileEntity(f: FilePart): Entity {
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(f.type) ? f.type.toLowerCase() : 'application/octet-stream', name = clean(f.name).slice(0, 250);
  const quotedName = name.replace(/["\\]/g, '\\$&'), wide = !ascii.test(name);
  const star = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const head = [`Content-Type: ${type}${name ? `;\r\n name="${wide ? encodeWords(name).replace(/ /g, '\r\n ') : quotedName}"` : ''}`];
  head.push(`Content-Disposition: ${f.inline ? 'inline' : 'attachment'}${name ? `;\r\n ${wide ? `filename*=UTF-8''${star}` : `filename="${quotedName}"`}` : ''}`);
  if (f.cid) head.push(`Content-ID: <${f.cid.replace(/[<>\s]/g, '')}>`);
  if (type === 'message/rfc822') { head.push(`Content-Transfer-Encoding: ${f.data.some(b => b > 127) ? '8bit' : '7bit'}`); return { head, body: [Buffer.from(f.data)] }; }
  head.push('Content-Transfer-Encoding: base64');
  return { head, body: [base64(f.data)] };
}
function group(kind: string, parts: Entity[], seed: string): Entity {
  if (parts.length === 1) return parts[0]!;
  const boundary = `=_${kind.slice(0, 3)}_${seed}`;
  return {
    head: [`Content-Type: multipart/${kind};\r\n boundary="${boundary}"`],
    body: [...parts.flatMap(p => [Buffer.from(`--${boundary}\r\n${p.head.join('\r\n')}\r\n\r\n`), ...p.body, LF]), Buffer.from(`--${boundary}--\r\n`)],
  };
}

/** Builds a message. The same input always gives the same bytes, so importing something twice can be noticed. */
export function buildMime(m: MailParts): Buffer {
  const h = createHash('sha256').update(JSON.stringify([m.headers, m.text, m.html, m.calendar, m.files?.map(f => [f.name, f.data.length, f.cid])]));
  const seed = h.digest('hex').slice(0, 24);
  const inline = m.html !== undefined ? m.files?.filter(f => f.cid && f.inline) ?? [] : [], rest = m.files?.filter(f => !inline.includes(f)) ?? [];
  const body: Entity[] = [];
  if (m.text !== undefined || m.html === undefined) body.push(textEntity('text/plain; charset=utf-8', m.text ?? ''));
  if (m.html !== undefined) body.push(group('related', [textEntity('text/html; charset=utf-8', m.html), ...inline.map(fileEntity)], seed));
  if (m.calendar) body.push(textEntity(`text/calendar; charset=utf-8; method=${m.calendar.method}`, m.calendar.ics));
  const root = group('mixed', [group('alternative', body, seed), ...rest.map(fileEntity)], seed);
  return Buffer.concat([Buffer.from([...m.headers.filter(x => x[1]).map(([n, v]) => fold(n, v)), 'MIME-Version: 1.0', ...root.head].join('\r\n') + '\r\n\r\n'), ...root.body]);
}

/** RFC 5322 date. offset is minutes ahead of UTC. */
export function mailDate(at: number, offset = 0): string {
  const d = new Date(at + offset * 60_000), two = (n: number) => String(Math.abs(n)).padStart(2, '0');
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${days[d.getUTCDay()]}, ${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} ${offset < 0 ? '-' : '+'}${two(Math.trunc(offset / 60))}${two(offset % 60)}`;
}
