import type { FlagState } from '../../shared/types.ts';
import { summarize } from '../mime.ts';
import { decodeWords } from './pst-items.ts';
import type { Meta } from './save.ts';

// Messages that arrive as text: what their headers say about them, and the notes other mail programs leave in them.

export const MAX_MESSAGE = 500 * 2 ** 20;
const LF = 10, CR = 13;
/** Notes about a message rather than part of it. They are read, then left out, so the same message is recognised after it has been read or flagged elsewhere. */
const KEEPING = /^(status|x-status|x-mozilla-status2?|x-mozilla-keys|x-gmail-labels|x-gm-thrid|x-lookout-folder|content-length)$/i;
const TAGS: Record<string, string> = { $label1: 'Important', $label2: 'Work', $label3: 'Personal', $label4: 'To Do', $label5: 'Later' };

export interface Read { raw: Buffer; meta: Meta; folder: string[]; /** Deleted in the other program, but not cleared out yet. */ deleted: boolean }

/** RFC 5322 wants CRLF. A message that already has it is left exactly as it is. */
export function crlf(b: Buffer): Buffer {
  const first = b.indexOf(LF); if (first < 0 || b[first - 1] === CR) return b;
  let n = 0; for (let i = first; i >= 0; i = b.indexOf(LF, i + 1)) if (b[i - 1] !== CR) n++;
  const out = Buffer.allocUnsafeSlow(b.length + n); let from = 0, to = 0;
  for (let i = first; i >= 0; i = b.indexOf(LF, i + 1)) if (b[i - 1] !== CR) { to += b.copy(out, to, from, i); out[to++] = CR; out[to++] = LF; from = i + 1; }
  b.copy(out, to, from); return out;
}
export const looksLikeMail = (b: Buffer) => /^[!-9;-~]+[ \t]*:/.test(b.toString('latin1', 0, 200));

export async function readMail(b: Buffer, fallback: number): Promise<Read> {
  b = crlf(b);
  const end = b.indexOf('\r\n\r\n'), top = b.toString('latin1', 0, end < 0 ? b.length : end + 2), notes = new Map<string, string>(), lines = top.split(/(?<=\r\n)(?![ \t])/);
  const kept = lines.filter(l => { const name = /^([!-9;-~]+)[ \t]*:/.exec(l)?.[1]; if (!name || !KEEPING.test(name)) return true; notes.set(name.toLowerCase(), l.slice(l.indexOf(':') + 1).replace(/\r\n[ \t]+/g, ' ').trim()); return false; }).join('');
  const raw = notes.size ? Buffer.concat([Buffer.from(kept, 'latin1'), b.subarray(end < 0 ? b.length : end + 2)]) : b;
  const s = await summarize(raw), came = lines.find(l => /^received[ \t]*:/i.test(l)) ?? '', when = Date.parse(!came.includes(';') ? '' : came.slice(came.lastIndexOf(';') + 1).replace(/\([^()]*\)|\r\n/g, ' ').trim()), dated = /^date[ \t]*:/im.test(kept);
  const status = notes.get('status') ?? '', more = notes.get('x-status') ?? '', moz = parseInt(notes.get('x-mozilla-status') ?? '', 16), labels = decodeWords(notes.get('x-gmail-labels') ?? '').split(',').map(l => l.replace(/^[\s"]+|[\s"]+$/g, '')).filter(Boolean), has = (l: string) => labels.some(x => x.toLowerCase() === l);
  const meta: Meta = { ...s, size: raw.length, received: when > 0 ? when : dated && s.received ? s.received : fallback, isRead: true, flag: 0 };
  if (notes.has('status')) meta.isRead = /R/i.test(status); if (!Number.isNaN(moz)) meta.isRead = Boolean(moz & 1); if (labels.length) meta.isRead = !has('unread');
  meta.flag = Number(/F/i.test(more) || Boolean(moz & 4) || has('starred')) as FlagState; meta.isAnswered = /A/i.test(more) || Boolean(moz & 2); meta.isForwarded = Boolean(moz & 0x1000); meta.isDraft = /T/i.test(more) || has('drafts') || has('draft') || /^x-unsent:\s*1/im.test(kept);
  const own = labels.filter(l => !/^(inbox|unread|opened|starred|important|sent|drafts?|spam|trash|bin|archived|chat|category .*|\\.*)$/i.test(l)), tags = (notes.get('x-mozilla-keys') ?? '').split(/\s+/).flatMap(k => TAGS[k.toLowerCase()] ?? []);
  const folder = labels.length ? has('trash') || has('bin') ? ['Trash'] : has('spam') ? ['Spam'] : meta.isDraft ? ['Drafts'] : own.length ? own[0]!.split('/').map(x => x.trim()).filter(Boolean) : has('sent') ? ['Sent'] : has('inbox') ? ['Inbox'] : ['Archived'] : decodeWords(notes.get('x-lookout-folder') ?? '').split('/').map(decodeName).filter(Boolean);
  meta.categories = [...tags, ...own.slice(1)].slice(0, 30);
  return { raw, meta, folder: folder.slice(0, 40), deleted: Boolean(moz & 8) };
}
const decodeName = (s: string) => { try { return decodeURIComponent(s.trim()); } catch { return s.trim(); } };
