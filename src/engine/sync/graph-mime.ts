import type { Address, FlagState, Importance } from '../../shared/types.ts';
import { esc, parseMail, type Part } from '../mime.ts';

interface Leaf { from: number; to: number; start: number; end: number; head: string }
const field = (head: string, name: string) => new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(head)?.[1]?.trim() ?? '';
function headEnd(b: Buffer, start: number, end: number): number {
  for (let i = start; i < end;) {
    const nl = b.indexOf(10, i);
    if (nl < 0 || nl >= end) return end;
    if (nl === i || (nl === i + 1 && b[i] === 13)) return nl + 1;
    i = nl + 1;
  }
  return end;
}
const headOf = (b: Buffer, start: number, end: number) => b.toString('latin1', start, headEnd(b, start, end)).replace(/\r?\n[ \t]+/g, ' ');

/** The parts of a message that aren't containers. [from, to) is what to cut out to remove one. */
function leaves(b: Buffer, start: number, end: number, from: number, to: number, out: Leaf[]) {
  const head = headOf(b, start, end), type = field(head, 'content-type'), boundary = /boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i.exec(type);
  if (!/^multipart\//i.test(type) || !boundary) { out.push({ from, to, start, end, head }); return; }
  const mark = Buffer.from(`--${boundary[1] ?? boundary[2]}`, 'latin1'), at: number[] = [];
  for (let i = headEnd(b, start, end); (i = b.indexOf(mark, i)) >= 0 && i < end; i += mark.length) {
    const next = b[i + mark.length];
    if ((i === 0 || b[i - 1] === 10) && (next === undefined || next === 10 || next === 13 || next === 32 || next === 45)) at.push(i);
  }
  for (let k = 0; k + 1 < at.length; k++) {
    const body = b.indexOf(10, at[k]!) + 1, stop = at[k + 1]! - (b[at[k + 1]! - 2] === 13 ? 2 : 1);
    if (body > 0 && stop > body) leaves(b, body, stop, at[k]!, at[k + 1]!, out);
  }
}

export const header = (raw: Buffer, name: string) => field(headOf(raw, 0, raw.length), name);
/** Signed or encrypted: changing a single byte would spoil it. */
export const isSealed = (raw: Buffer) => /^(multipart\/(signed|encrypted)|application\/(x-)?pkcs7-mime)/i.test(header(raw, 'content-type'));

/** Take the largest attachments out until the rest is small enough. Everything left is byte for byte what it was. null if that can't be done. */
export async function split(raw: Buffer, limit: number): Promise<{ rest: Buffer; files: Part[] } | null> {
  if (raw.length <= limit) return { rest: raw, files: [] };
  if (isSealed(raw)) return null;
  const all: Leaf[] = [];
  leaves(raw, 0, raw.length, 0, raw.length, all);
  const loose = all.filter(l => l.from > 0 && (/^(attachment|inline)\b.*name/i.test(field(l.head, 'content-disposition')) || !/^(text|multipart)\//i.test(field(l.head, 'content-type') || 'text/plain'))).sort((a, b) => (b.to - b.from) - (a.to - a.from));
  const cut: Leaf[] = [];
  for (let size = raw.length; size > limit;) { const l = loose.shift(); if (!l) return null; cut.push(l); size -= l.to - l.from; }
  cut.sort((a, b) => a.from - b.from);
  const files: Part[] = [], keep: Buffer[] = [];
  let at = 0;
  for (const l of cut) {
    keep.push(raw.subarray(at, l.from)); at = l.to;
    const p = (await parseMail(raw.subarray(l.start, l.end))).parts[0];
    if (!p) return null;
    files.push({ ...p, inline: Boolean(p.cid) && !/^attachment/i.test(field(l.head, 'content-disposition')) });
  }
  keep.push(raw.subarray(at));
  return { rest: Buffer.concat(keep), files };
}

const person = (a: Address) => ({ emailAddress: { address: a.address, name: a.name || a.address } });
export const fileJson = (p: Part) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: p.name, contentType: p.mime, contentBytes: p.data.toString('base64'), isInline: p.inline, ...(p.cid ? { contentId: p.cid } : {}) });
/** Says in the message itself which of its files aren't kept with it. */
export function without(message: Record<string, unknown>, files: Part[]) {
  const b = message.body as { contentType: string; content: string }, html = b.contentType === 'html', said = `These files were sent with this message, but Microsoft 365 doesn’t let files this large be kept in a shared mailbox: ${files.map(f => `${f.name} (${(f.data.length / 2 ** 20).toFixed(1)} MB)`).join(', ')}.`;
  const body = html ? /<body\b[^>]*>/i.exec(b.content) : null, at = body ? body.index + body[0].length : 0;
  message.body = { ...b, content: `${b.content.slice(0, at)}${html ? `<p><i>${esc(said)}</i></p>` : `${said}\r\n\r\n`}${b.content.slice(at)}` };
}
export const importanceName = (i: Importance) => (['low', 'normal', 'high'] as const)[i];
export const flagStatus = (f: FlagState) => ({ flagStatus: (['notFlagged', 'flagged', 'complete'] as const)[f] });

/**
 * A finished message (received or sent, not a draft) as Graph can create it. Graph marks everything it creates from
 * MIME as an unsent draft, and only PR_MESSAGE_FLAGS given at the moment of creation prevents that.
 */
export async function asJson(raw: Buffer, m: { isRead: boolean; flag: FlagState; importance: Importance; categories: string[]; received: number }): Promise<{ message: Record<string, unknown>; files: Part[] }> {
  const p = await parseMail(raw), property = (id: string, value: string | null | undefined) => value ? [{ id, value }] : [];
  return {
    files: p.parts,
    message: {
      subject: p.subject, body: p.html !== null ? { contentType: 'html', content: p.html } : { contentType: 'text', content: p.text },
      ...(p.from.address ? { from: person(p.from), sender: person(p.from) } : {}),
      toRecipients: p.to.filter(a => a.address).map(person), ccRecipients: p.cc.filter(a => a.address).map(person), bccRecipients: p.bcc.filter(a => a.address).map(person), replyTo: p.replyTo.filter(a => a.address).map(person),
      ...(p.messageId ? { internetMessageId: p.messageId } : {}), importance: importanceName(m.importance), categories: m.categories, flag: flagStatus(m.flag),
      singleValueExtendedProperties: [
        { id: 'Integer 0x0E07', value: m.isRead ? '1' : '0' }, { id: 'SystemTime 0x0E06', value: new Date(m.received).toISOString() }, { id: 'SystemTime 0x0039', value: new Date(p.date || m.received).toISOString() },
        ...property('String 0x1042', p.inReplyTo), ...property('String 0x1039', p.references.join(' ')),
      ],
    },
  };
}
