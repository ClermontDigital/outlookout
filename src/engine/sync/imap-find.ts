import type { FetchMessageObject } from 'imapflow';
import type { MessageRec, RemoteMessage } from '../store/mailstore.ts';
import { received, sender } from './imap-messages.ts';

/**
 * What tells one message from another. The Message-ID is not enough: whoever sends a message chooses it, and can copy it from
 * someone else's. The size and the moment of arrival are the server's own. Parts that aren't known are left out.
 */
export interface Traits { id: string | null; size?: number; received?: number; subject?: string; from?: string }
export type Rule = (known: Traits, there: Traits) => boolean;

/** Servers find a Message-ID by any part of it, and "@" is part of nearly all of them, so only a complete one is ever looked for. */
export const searchable = (id: string | null | undefined): id is string => typeof id === 'string' && id.length <= 998 && /^<[\x21-\x3b\x3d\x3f-\x7e]+>$/.test(id);

const flat = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase(), second = (ms: number) => Math.floor(ms / 1000);
// Some servers understate the size, and the one kept here is the real one once a message has been downloaded.
const facts: Rule = (a, b) => (!a.size || b.size! <= a.size) && (!a.received || second(a.received) === second(b.received ?? 0));
const words: Rule = (a, b) => (a.subject === undefined || flat(a.subject) === flat(b.subject ?? '')) && (a.from === undefined || flat(a.from) === flat(b.from ?? ''));
/** Agrees in everything that is known. The rule wherever a mistake could move or delete someone else's message. */
export const certain: Rule = (a, b) => a.id !== null && a.id === b.id && facts(a, b) && words(a, b);
/** The better match where two messages would do, such as the same one received directly and through a mailing list. */
export const exact: Rule = (a, b) => certain(a, b) && (!a.size || a.size === b.size);
/** For what this computer wrote itself, in folders nobody else can put mail in. A server may file its own copy, with another size and time. */
export const ours: Rule = (a, b) => a.id !== null && a.id === b.id && words(a, b);
/** Good enough to keep showing a message the server has renumbered, when nothing else lays claim to it. */
export const likely: Rule = (a, b) => ours(a, b) || a.id !== null && a.id === b.id && Boolean(a.size && a.received) && a.size === b.size && facts(a, b);

export const ofRow = (m: MessageRec): Traits => ({ id: m.messageId, size: m.size, received: m.received, subject: m.subject, from: m.fromAddr });
export const ofRemote = (m: RemoteMessage): Traits => ({ id: m.messageId ?? null, size: m.size, received: m.received, subject: m.subject, from: m.from.address });
export const TRAITS = { uid: true, envelope: true, size: true, internalDate: true } as const;
export const ofServer = (m: FetchMessageObject): Traits => ({ id: m.envelope?.messageId || null, size: m.size ?? 0, received: received(m), subject: m.envelope?.subject ?? '', from: sender(m).address });
