import type { Db } from './db.ts';

/**
 * Keeps the lists of conversations, but only for those who look at them. It writes about as much again as storing the mail does, so with
 * the view off there are no triggers and the tables are empty. Turning it on goes through all mail that is there, a little at a time, and
 * turning it off clears the tables, so nothing that happened in between can be missing from them. How far it is gets saved together with
 * what was done, so it can be cut short anywhere.
 */

/** A message counts in a list for every filter it fits, numbered as in conversations.ts. */
const FITS = [(_: string) => '1', (m: string) => `${m}is_read=0`, (m: string) => `${m}flag=1`, (m: string) => `${m}has_attachments=1`, (m: string) => `${m}importance=2`];
/** When something about it changes it leaves the lists it was in and arrives in the ones it belongs in now, whatever the order of the two. */
const arrive = (unless = (_f: string) => '') => FITS.map((fits, i) => `
  INSERT INTO conversations SELECT NEW.folder_id, ${i}, NEW.thread, NEW.received, NEW.id, 1 WHERE ${fits('NEW.')}${unless(fits('OLD.'))}
    ON CONFLICT DO UPDATE SET n = n + 1, id = iif((excluded.received, excluded.id) > (received, id), excluded.id, id), received = max(received, excluded.received);`).join('');
const leave = (unless = (_f: string) => '') => FITS.map((fits, i) => {
  const row = `folder_id = OLD.folder_id AND filter = ${i} AND thread = OLD.thread AND ${fits('OLD.')}${unless(fits('NEW.'))}`;
  return `
  DELETE FROM conversations WHERE ${row} AND n = 1;
  UPDATE conversations SET n = n - 1 WHERE ${row};
  UPDATE conversations SET (received, id) = (SELECT received, id FROM grouped WHERE thread = OLD.thread AND folder_id = OLD.folder_id AND ${fits('')} ORDER BY received DESC, id DESC LIMIT 1) WHERE ${row} AND id = OLD.id;`;
}).join('');
const ELSEWHERE = 'OLD.folder_id <> NEW.folder_id OR OLD.thread <> NEW.thread OR OLD.received <> NEW.received', COLUMNS = ['folder_id', 'received', 'is_read', 'flag', 'importance', 'has_attachments', 'categories'];
const TRIGGERS: Record<string, string> = {
  messages_ungrouped: 'AFTER DELETE ON messages BEGIN DELETE FROM grouped WHERE id = OLD.id; END',
  messages_regrouped: `AFTER UPDATE OF ${COLUMNS} ON messages WHEN ${COLUMNS.map(c => `OLD.${c} <> NEW.${c}`).join(' OR ')} BEGIN UPDATE grouped SET ${COLUMNS.map(c => `${c} = NEW.${c}`)} WHERE id = NEW.id; END`,
  grouped_joined: `AFTER INSERT ON grouped BEGIN ${arrive()} END`,
  grouped_left: `AFTER DELETE ON grouped BEGIN ${leave()}
    DELETE FROM names WHERE thread = OLD.thread AND NOT EXISTS (SELECT 1 FROM grouped WHERE thread = OLD.thread); END`,
  grouped_rejoined: `AFTER UPDATE OF folder_id, thread, received ON grouped WHEN ${ELSEWHERE} BEGIN ${leave()}${arrive()} END`,
  grouped_marked: `AFTER UPDATE OF is_read, flag, has_attachments, importance ON grouped
    WHEN NOT (${ELSEWHERE}) AND (OLD.is_read <> NEW.is_read OR OLD.flag <> NEW.flag OR OLD.has_attachments <> NEW.has_attachments OR OLD.importance <> NEW.importance) BEGIN
    ${leave(f => ` AND NOT (${f})`)}${arrive(f => ` AND NOT (${f})`)} END`,
  conversations_added: 'AFTER INSERT ON conversations BEGIN INSERT INTO conversation_counts VALUES (NEW.folder_id, NEW.filter, 1) ON CONFLICT DO UPDATE SET n = n + 1; END',
  conversations_removed: 'AFTER DELETE ON conversations BEGIN UPDATE conversation_counts SET n = n - 1 WHERE folder_id = OLD.folder_id AND filter = OLD.filter; END',
};
/** Everything that is filled, with what its rows are ordered by. */
const FILLED: Record<string, string> = { grouped: 'thread, id', names: 'key', conversations: 'folder_id, filter, thread', conversation_counts: 'folder_id, filter' };

/** Nothing there; all mail up to `to` is being gone through and has been up to `at`; complete; or what there was is being cleared. */
type State = null | { at: number; to: number } | 'ready' | 'clearing';

export class Grouping {
  private db: Db;
  private state: State;
  constructor(db: Db) { this.db = db; this.state = JSON.parse(db.get<{ value: string }>("SELECT value FROM kv WHERE key='conversations'")?.value ?? 'null') as State; }

  /** The lists are complete. */
  get ready() { return this.state === 'ready'; }
  /** New mail is put into conversations as it comes. */
  get on() { return this.state !== null && this.state !== 'clearing'; }
  /** How much of the mail has been gone through, from 0 to 1. */
  get share() { const s = this.state; return s === 'ready' ? 1 : s && s !== 'clearing' ? s.at / s.to : 0; }

  private become(state: State) {
    if (state === null) this.db.run("DELETE FROM kv WHERE key='conversations'");
    else this.db.run("INSERT INTO kv VALUES('conversations',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(state));
    return state;
  }
  add(id: number, thread: number) { this.db.run(`INSERT INTO grouped SELECT ?, id, ${COLUMNS} FROM messages WHERE id=?`, thread, id); }
  /** Goes on with what there is to do, for about as long as given. place: puts one message where it belongs. Returns whether there is more. */
  step(wanted: boolean, ms: number, place: (id: number) => void): boolean {
    const end = performance.now() + ms;
    if (wanted ? this.ready : this.state === null) return false;
    this.state = this.db.tx(() => {
      const s = this.state;
      if (s === 'clearing') return this.clear(end) ? this.become(null) : s;
      if (!wanted) { for (const t of Object.keys(TRIGGERS)) this.db.exec(`DROP TRIGGER IF EXISTS ${t}`); return this.become('clearing'); }
      if (s === null) {
        for (const [t, what] of Object.entries(TRIGGERS)) this.db.exec(`CREATE TRIGGER ${t} ${what}`);
        const to = this.db.get<{ n: number | null }>('SELECT MAX(id) n FROM messages')!.n; return this.become(to === null ? 'ready' : { at: 0, to });
      }
      if (s === 'ready') return s;
      const { to } = s; let { at } = s;
      // At least one each time: on a slow computer the time may be up before the first, and then it would never end.
      do {
        const next = this.db.get<{ id: number }>('SELECT id FROM messages WHERE id>? AND id<=? ORDER BY id LIMIT 1', at, to);
        if (next) place(next.id); at = next?.id ?? to;
      } while (at < to && performance.now() < end);
      return this.become(at < to ? { at, to } : 'ready');
    });
    return wanted ? !this.ready : this.state !== null;
  }
  /** What is deleted is overwritten too, so all of a big mailbox at once would keep everyone waiting. */
  private clear(end: number): boolean {
    for (const [table, by] of Object.entries(FILLED)) for (let more = true; more;) {
      more = this.db.run(`DELETE FROM ${table} WHERE (${by}) <= (SELECT ${by} FROM ${table} ORDER BY ${by} LIMIT 1 OFFSET 299)`).changes > 0;
      if (!more) this.db.run(`DELETE FROM ${table}`);
      if (more && performance.now() > end) return false;
    }
    return true;
  }
}
