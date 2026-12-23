import type { FetchMessageObject, MessageAddressObject, MessageStructureObject } from 'imapflow';
import type { Address, FlagState, Importance } from '../../shared/types.ts';
import { imapKey, type FolderRec, type RemoteMessage, type RemoteState } from '../store/mailstore.ts';

/** IMAP has no "completed" flag, so other Outlookouts are told with a keyword. */
export const COMPLETE = '$Complete';
export const FORWARDED = '$Forwarded';
const SYSTEM = /^(?:[\\$].*|(?:not?|non)?-?junk(?:recorded)?|forwarded|redirected|mdnsent|unknown-\d+|receipt-handled)$/i;

/** Category names may hold anything; IMAP keywords only plain characters. "Blue category" ↔ Blue_20category */
export const toKeyword = (name: string) => [...Buffer.from(name)].map(b => /[A-Za-z0-9.-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `_${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');
/** The category a keyword stands for, or null when it's one of the mail system's own. */
export function fromKeyword(keyword: string): string | null {
  if (SYSTEM.test(keyword)) return null;
  if (!/^(?:[^_]|_[0-9A-F]{2})+$/.test(keyword)) return keyword;
  const text = Buffer.from(keyword.replace(/_([0-9A-F]{2})/g, (_a, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
  return text.includes('\ufffd') || /[\0-\x1f]/.test(text) ? keyword : text;
}

const has = (flags: Set<string>, name: string) => { if (flags.has(name)) return true; const n = name.toLowerCase(); for (const f of flags) if (f.toLowerCase() === n) return true; return false; };
export const isDeleted = (flags?: Set<string>) => Boolean(flags && has(flags, '\\Deleted'));
/** keywords: whether this folder can hold custom ones. If not, what only this computer knows is left alone. */
export function toState(flags: Set<string>, keywords: boolean): Omit<RemoteState, 'remoteId'> & { isRead: boolean } {
  const flag: FlagState | undefined = has(flags, '\\Flagged') ? 1 : has(flags, COMPLETE) ? 2 : 0;
  return {
    isRead: has(flags, '\\Seen'), flag, isAnswered: has(flags, '\\Answered') || undefined, isForwarded: has(flags, FORWARDED) || has(flags, 'Forwarded') || undefined,
    categories: keywords ? [...flags].map(fromKeyword).filter(c => c !== null) : undefined,
  };
}

const person = (a?: MessageAddressObject): Address => ({ name: a?.name ?? '', address: a?.address ?? '' });
const people = (a?: MessageAddressObject[]) => (a ?? []).map(person);
function headerLines(raw?: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of (raw?.toString('latin1') ?? '').replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0) out.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()); }
  return out;
}
export const HEADERS = ['References', 'Importance', 'X-Priority', 'X-MSMail-Priority'];
export function importanceOf(h: Map<string, string>): Importance {
  const word = h.get('importance') ?? h.get('x-msmail-priority') ?? '', n = parseInt(h.get('x-priority') ?? '3');
  return /high|urgent/i.test(word) || n === 1 || n === 2 ? 2 : /low/i.test(word) || n === 4 || n === 5 ? 0 : 1;
}

/** Whether to show the paperclip. Pictures placed in the text, signatures and delivery reports don't count. */
export function hasAttachments(s?: MessageStructureObject, inside = ''): boolean {
  if (!s) return false;
  const type = s.type.toLowerCase(), named = Boolean(s.dispositionParameters?.filename || s.parameters?.name);
  if (type.startsWith('multipart/')) return (s.childNodes ?? []).some(c => hasAttachments(c, type));
  if (type === 'message/rfc822') return inside !== 'multipart/report';
  if (inside === 'multipart/report' && /^(message\/|text\/rfc822)/.test(type)) return false;
  if (/^application\/(x-)?(pkcs7-(signature|mime)|pgp-(signature|encrypted))$/.test(type)) return false;
  if (inside === 'multipart/encrypted') return false;
  if (type.startsWith('image/') && s.id && (inside === 'multipart/related' || s.disposition !== 'attachment')) return false;
  if (s.disposition === 'attachment') return true;
  if (type === 'text/calendar' && inside === 'multipart/alternative') return false;
  return type.startsWith('text/') ? named : named || !/^(message\/|multipart\/)/.test(type);
}

const time = (d?: Date | string) => { const t = d ? new Date(d).getTime() : NaN; return Number.isFinite(t) && t > 0 ? t : 0; };
export const received = (m: FetchMessageObject) => time(m.internalDate) || time(m.envelope?.date);
export const sender = (m: FetchMessageObject) => person(m.envelope?.from?.[0] ?? m.envelope?.sender?.[0]);
export function toMessage(f: FolderRec, m: FetchMessageObject, keywords: boolean): RemoteMessage {
  const e = m.envelope ?? {}, h = headerLines(m.headers), from = sender(m), replyTo = people(e.replyTo);
  return {
    remoteId: imapKey(f.id, m.uid), uid: m.uid, ...toState(m.flags!, keywords), flag: toState(m.flags!, keywords).flag ?? 0,
    messageId: e.messageId || null, inReplyTo: /<[^<>\s]+>/.exec(e.inReplyTo ?? '')?.[0] ?? null, references: h.get('references')?.match(/<[^<>\s]+>/g) ?? [],
    subject: e.subject ?? '', from, to: people(e.to), cc: people(e.cc), bcc: people(e.bcc),
    replyTo: replyTo.length === 1 && replyTo[0]!.address.toLowerCase() === from.address.toLowerCase() ? [] : replyTo, // servers fill this in from From
    received: received(m) || Date.now(), size: m.size ?? 0,
    isDraft: f.role === 'drafts' || has(m.flags!, '\\Draft'), importance: importanceOf(h), hasAttachments: hasAttachments(m.bodyStructure),
  };
}

/** 5,4,3,9 → "3:5,9" */
export function ranges(uids: number[]): string {
  const s = [...uids].sort((a, b) => a - b), out: string[] = [];
  for (let i = 0; i < s.length;) { let j = i; while (j + 1 < s.length && s[j + 1]! <= s[j]! + 1) j++; out.push(s[i] === s[j] ? `${s[i]}` : `${s[i]}:${s[j]}`); i = j + 1; }
  return out.join(',');
}
