import type { AccountStatus } from '../shared/types.ts';
import type { FolderRec, MailStore, MessageRec, Op, Secret } from './store/mailstore.ts';

/**
 * offline: no connection, try later. retry: the server is busy. auth: sign-in needed.
 * gone: the item no longer exists there. rejected: the server refused and will refuse again.
 * closed: a shared mailbox can't be opened any more. Everything is kept as it is, and tried again now and then.
 */
export type ErrorKind = 'offline' | 'retry' | 'auth' | 'gone' | 'rejected' | 'closed';
export class MailError extends Error {
  kind: ErrorKind; retryAfter?: number;
  /** Something else has to finish first, however long that takes. Not a failed attempt. */ queued?: boolean;
  /** The server failed on this one request, rather than asking everybody for patience. */ fault?: boolean;
  /** message is shown to people, so write it in plain language. */
  constructor(kind: ErrorKind, message: string, retryAfter?: number) { super(message); this.kind = kind; this.retryAfter = retryAfter; }
}

export interface Context {
  store: MailStore; accountId: string;
  secret(): Promise<Secret>; saveSecret(s: Secret): Promise<void>;
  status(s: Partial<AccountStatus>): void;
  /** Messages that are new to this computer. first: part of the folder's initial download, so not "new mail". */
  arrived(ids: number[], folder: FolderRec, first: boolean): void;
  /** Call between pages of a long sync: sends any changes the person just made, and throws if stopping. */
  breathe(): Promise<void>;
  signal: AbortSignal;
}
export interface Envelope {
  from: string; to: string[];
  /** The moment the person chose for it to go. Without this it is due at once, apart from the wait that lets them undo. */ sendAt?: number;
  /** Nobody can tell whether it has gone. The person was told so, and if it is tried again it's because they want it sent anyway. */ unclear?: boolean;
}

/** The manager calls execute, sync and wait strictly one at a time. fetchBody and send may overlap with them. */
export interface Provider {
  /** quick: just the places new mail arrives. Otherwise folders, every folder's messages, calendar, contacts and tasks. */
  sync(quick: boolean): Promise<void>;
  /** Resolve when the server reports a change, or after ms, or when the signal aborts. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
  /** Tell the server about one local change. Repeating one that already happened must succeed. */
  execute(op: Op): Promise<void>;
  fetchBody(m: MessageRec): Promise<Buffer>;
  /**
   * Resolves as soon as the server has accepted the message, as from then on it mustn't be sent again: anything else that takes time
   * comes after that is on disk. savedToSent: the server files a copy itself. look: it may, so look for it before adding ours.
   */
  send(raw: Buffer, envelope: Envelope): Promise<{ savedToSent: boolean; look?: boolean }>;
  close(): Promise<void>;
}
