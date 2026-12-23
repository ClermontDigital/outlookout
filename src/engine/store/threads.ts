import { createHash } from 'node:crypto';
import type { Db, Row } from './db.ts';

/** What a message says about the conversation it is in. */
export interface Links { messageId?: string | null; inReplyTo?: string | null; references?: string[]; /** What the server itself calls the conversation. That settles it. */ conversation?: string | null }

/** No conversation gets longer than this; the next message begins a new one. Senders choose the ids, so without it 50,000 newsletters with the same id would be one row that takes for ever. */
export const MOST = 250;
/** How many references of one message are looked at: the first and the newest. */
const REFERENCES = 20;
const CONV = 'ifnull(thread, id)';

/** What a subject is about: without "Re:" in whatever language, the tag of a mailing list, spacing and capitals. */
export function topic(subject: string): string {
  const s = subject.slice(0, 2000).normalize('NFKC').replace(/\[[^[\]]{0,60}\]/g, ' ').replace(/^(\s*\p{L}{1,3}(\(\d{1,3}\))?\s*:)+/u, ' ').replace(/\s+/g, ' ');
  return s.slice(Math.max(s.lastIndexOf(': ') + 1, s.trimEnd().endsWith(':') ? s.lastIndexOf(':') + 1 : 0)).trim().toLowerCase().slice(0, 200);
}

/** Reads just what matters here from the top of a message. */
export function linksOf(raw: Uint8Array): Links {
  const top = Buffer.from(raw.buffer, raw.byteOffset, Math.min(raw.length, 256 * 1024)).toString('latin1'), end = top.search(/\r?\n\r?\n/), head = (end < 0 ? top : top.slice(0, end)).replace(/\r?\n[ \t]+/g, ' ');
  const ids = (name: string) => new RegExp(`^${name}[ \\t]*:(.*)$`, 'im').exec(head)?.[1]!.match(/<[^<>\s]+>/g) ?? [];
  return { messageId: ids('message-id')[0] ?? null, inReplyTo: ids('in-reply-to')[0] ?? null, references: ids('references') };
}

/**
 * Which messages belong together. A message joins the conversation of the one it answers if its subject is about the same thing. The
 * second half is what keeps a stranger who knows the id of an old message from slipping something quite different in among others.
 *
 * `names` leads from an id to a conversation, for messages that are here and for those only mentioned, so that two answers to a
 * message nobody has are together, and in whatever order mail arrives. Its key is a number made from the account, the topic and the id.
 * One message never brings together more than two conversations, and nothing here takes longer than MOST messages take.
 */
export class Threads {
  private db: Db;
  /** Told the folders whose lists look different now, beyond the one a message was put in. */
  private regrouped: (folders: number[]) => void;
  constructor(db: Db, regrouped: (folders: number[]) => void) { this.db = db; this.regrouped = regrouped; }

  private key(...of: string[]): bigint { return createHash('sha256').update(of.join('\n')).digest().readBigInt64BE(0); }
  private name(account: string, about: string, id: string) { return this.key(account, about, id.replace(/^\s*<|>\s*$/g, '').slice(0, 1000)); }
  private server(account: string, conversation: string) { return this.key(account, conversation); }
  private at(key: bigint): number | undefined { return this.db.get<{ t: number }>('SELECT thread t FROM names WHERE key=?', key)?.t; }
  private size(thread: number) { return this.db.get<{ n: number }>(`SELECT COUNT(*) n FROM (SELECT 1 FROM messages WHERE ${CONV}=? LIMIT ${MOST})`, thread)!.n; }
  room(thread: number, more = 1) { return this.size(thread) + more <= MOST; }
  /** The conversation this message is in. */
  of(id: number): number | undefined { return this.db.get<{ t: number }>(`SELECT ${CONV} t FROM messages WHERE id=?`, id)?.t; }
  /** A number for a conversation that a message leaves the one it began for. */
  private fresh() { return Math.min(0, this.db.get<{ n: number }>(`SELECT MIN(${CONV}) n FROM messages`)!.n) - 1; }
  /** Whether Microsoft calls something in here by another name than this one. */
  private claimed(thread: number, conversation?: string) {
    return !!this.db.get(`SELECT 1 FROM messages WHERE ${CONV}=? AND thread_key<>? AND instr(thread_key,'@')=0 AND instr(thread_key,'<')=0`, thread, conversation ?? '');
  }
  private above(account: string, about: string, l: Links): bigint[] {
    const r = l.references ?? [], ids = [...(l.inReplyTo ? [l.inReplyTo] : []), ...(r.length > REFERENCES ? [...r.slice(1 - REFERENCES), r[0]!] : r).toReversed()];
    return [...new Set(ids.map(i => this.name(account, about, i)))];
  }

  /** Where a new message goes. Null: it begins a conversation. */
  join(account: string, subject: string, l: Links): number | null {
    const about = topic(subject), own = l.messageId ? this.at(this.name(account, about, l.messageId)) : undefined;
    if (l.conversation) {
      const there = this.at(this.server(account, l.conversation));
      if (there !== undefined && this.room(there)) return there;
      return own !== undefined && this.room(own) && !this.claimed(own, l.conversation) ? own : null;
    }
    let up: number | undefined; for (const k of this.above(account, about, l)) if ((up = this.at(k)) !== undefined) break;
    if (own !== undefined && up !== undefined && own !== up) up = this.merge(own, up, 1) ?? up;
    return up !== undefined && this.room(up) ? up : own !== undefined && this.room(own) ? own : null;
  }
  /** Remember where the ids a message carries lead, for those that arrive later. */
  learn(account: string, subject: string, l: Links, thread: number) {
    const about = topic(subject), keys = [...(l.messageId ? [this.name(account, about, l.messageId)] : []), ...(l.conversation ? [this.server(account, l.conversation)] : this.above(account, about, l))];
    for (const k of keys) {
      const was = this.at(k);
      if (was === undefined) this.db.run('INSERT INTO names VALUES(?,?)', k, thread);
      else if (was !== thread && !this.room(was)) this.db.run('UPDATE names SET thread=? WHERE key=?', thread, k);
    }
  }
  /** A message that is here already, now that more is known about it. first: nobody has looked at it yet. */
  place(id: number, l: Links, first = false) {
    const m = this.db.get<Row>(`SELECT m.account_id a, m.subject, m.message_id was, m.thread_key k, ifnull(m.thread, m.id) t, a.kind FROM messages m JOIN accounts a ON a.id=m.account_id WHERE m.id=?`, id);
    if (!m) return;
    let now = m.t as number;
    if (l.conversation) {
      if (m.k === l.conversation && !first) return;
      if (m.k !== l.conversation) this.db.run('UPDATE messages SET thread_key=? WHERE id=?', l.conversation, id);
      const there = this.at(this.server(m.a, l.conversation));
      if (there !== undefined && there !== now && this.room(there)) this.shift(id, now, now = there);
      else if (there !== now && this.claimed(now, l.conversation)) this.shift(id, now, now = this.fresh());
    } else {
      if (m.kind === 'graph' && m.k && !/[@<]/.test(m.k)) return; // Microsoft has said, and knows best
      // A draft gets a new id every time it is saved.
      if (m.was && l.messageId && m.was !== l.messageId) this.db.run('DELETE FROM names WHERE key=? AND thread=?', this.name(m.a, topic(m.subject), m.was), now);
      const about = topic(m.subject), join = (t?: number) => { if (t !== undefined && t !== now) now = this.merge(now, t) ?? now; };
      if (l.messageId) join(this.at(this.name(m.a, about, l.messageId)));
      for (const k of this.above(m.a, about, l)) { const up = this.at(k); if (up !== undefined) { join(up); break; } }
    }
    this.learn(m.a, m.subject, l, now);
  }
  /** One message leaves for another conversation. Whoever it was with stays. */
  private shift(id: number, from: number, to: number) {
    const f = this.db.get<{ f: number }>('SELECT folder_id f FROM messages WHERE id=?', id)!.f;
    if (this.size(from) === 1) this.db.run('UPDATE names SET thread=? WHERE thread=?', to, from);
    this.db.run('UPDATE messages SET thread=? WHERE id=?', to, id);
    this.regrouped([f]);
  }
  /** To a conversation of its own, because it goes to another account. */
  leave(id: number) {
    const now = this.of(id); if (now === undefined) return;
    if (this.size(now) > 1) this.shift(id, now, this.fresh()); else this.db.run('DELETE FROM names WHERE thread=?', now);
  }
  /** Two that turn out to be one. The smaller joins the larger. Null if they have to stay apart. */
  private merge(a: number, b: number, more = 0): number | null {
    const x = this.size(a), y = this.size(b), [from, to] = x > y ? [b, a] : [a, b];
    if (x + y + more > MOST || (this.claimed(a) && this.claimed(b))) return null;
    const folders = this.db.all<{ f: number }>(`SELECT DISTINCT folder_id f FROM messages WHERE ${CONV}=?`, from).map(r => r.f);
    this.db.run(`UPDATE messages SET thread=? WHERE ${CONV}=?`, to, from);
    this.db.run('UPDATE names SET thread=? WHERE thread=?', to, from);
    this.regrouped(folders);
    return to;
  }
}
