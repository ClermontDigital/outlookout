import type { Db } from './db.ts';

/**
 * For migration 6, and as fixed as that is. A message counts in a list of conversations for every filter it fits. When something
 * about it changes it leaves the lists it was in and arrives in the ones it belongs in now, whatever the order of the two.
 */
const FITS = [(_: string) => '1', (m: string) => `${m}is_read=0`, (m: string) => `${m}flag=1`, (m: string) => `${m}has_attachments=1`, (m: string) => `${m}importance=2`];
const arrive = (unless = (_f: string) => '') => FITS.map((fits, i) => `
  INSERT INTO conversations SELECT NEW.folder_id, ${i}, ifnull(NEW.thread, NEW.id), NEW.received, NEW.id, 1 WHERE ${fits('NEW.')}${unless(fits('OLD.'))}
    ON CONFLICT DO UPDATE SET n = n + 1, id = iif((excluded.received, excluded.id) > (received, id), excluded.id, id), received = max(received, excluded.received);`).join('');
const leave = (unless = (_f: string) => '') => FITS.map((fits, i) => {
  const row = `folder_id = OLD.folder_id AND filter = ${i} AND thread = ifnull(OLD.thread, OLD.id) AND ${fits('OLD.')}${unless(fits('NEW.'))}`;
  return `
  DELETE FROM conversations WHERE ${row} AND n = 1;
  UPDATE conversations SET n = n - 1 WHERE ${row};
  UPDATE conversations SET (received, id) = (SELECT received, id FROM messages WHERE ifnull(thread, id) = ifnull(OLD.thread, OLD.id) AND folder_id = OLD.folder_id AND ${fits('')} ORDER BY received DESC, id DESC LIMIT 1) WHERE ${row} AND id = OLD.id;`;
}).join('');
const ELSEWHERE = 'OLD.folder_id <> NEW.folder_id OR ifnull(OLD.thread, OLD.id) <> ifnull(NEW.thread, NEW.id) OR OLD.received <> NEW.received';

/** Append only. Each entry runs once, inside a transaction with the version bump. */
const MIGRATIONS = [`
CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE accounts(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}', secret TEXT, position INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0);

CREATE TABLE folders(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE, name TEXT NOT NULL, role TEXT, remote_id TEXT,
  position INTEGER NOT NULL DEFAULT 0, favorite INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0,
  uidvalidity TEXT, modseq TEXT, cursor TEXT, complete INTEGER NOT NULL DEFAULT 0, synced_at INTEGER);
CREATE UNIQUE INDEX folders_remote ON folders(account_id, remote_id) WHERE remote_id IS NOT NULL;
CREATE INDEX folders_parent ON folders(parent_id);

CREATE TABLE messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  remote_id TEXT, uid INTEGER, message_id TEXT, thread_key TEXT,
  subject TEXT NOT NULL DEFAULT '', from_name TEXT NOT NULL DEFAULT '', from_addr TEXT NOT NULL DEFAULT '',
  to_text TEXT NOT NULL DEFAULT '', recipients TEXT NOT NULL DEFAULT '{}',
  received INTEGER NOT NULL, size INTEGER NOT NULL DEFAULT 0, preview TEXT NOT NULL DEFAULT '',
  is_read INTEGER NOT NULL DEFAULT 0, flag INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0,
  is_forwarded INTEGER NOT NULL DEFAULT 0, is_draft INTEGER NOT NULL DEFAULT 0, importance INTEGER NOT NULL DEFAULT 1,
  has_attachments INTEGER NOT NULL DEFAULT 0, categories TEXT NOT NULL DEFAULT '[]',
  content_hash TEXT, content_shard INTEGER,
  body_state INTEGER NOT NULL DEFAULT 0, -- 0 wanted, 1 stored, 2 cannot be fetched
  body_error TEXT, body_retry INTEGER NOT NULL DEFAULT 0,
  index_state INTEGER NOT NULL DEFAULT 0); -- 0 waiting, 1 indexed without body, 2 indexed in full
CREATE INDEX messages_list ON messages(folder_id, received DESC, id DESC);
CREATE INDEX messages_unread ON messages(folder_id, received DESC, id DESC) WHERE is_read = 0;
CREATE INDEX messages_all ON messages(received DESC, id DESC);
CREATE UNIQUE INDEX messages_remote ON messages(account_id, remote_id) WHERE remote_id IS NOT NULL;
CREATE INDEX messages_uid ON messages(folder_id, uid) WHERE uid IS NOT NULL;
CREATE INDEX messages_msgid ON messages(message_id) WHERE message_id IS NOT NULL;
CREATE INDEX messages_hash ON messages(content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX messages_thread ON messages(account_id, thread_key) WHERE thread_key IS NOT NULL;
CREATE INDEX messages_flagged ON messages(received DESC) WHERE flag = 1;
CREATE INDEX messages_wanted ON messages(account_id, received DESC) WHERE body_state = 0;
CREATE INDEX messages_unindexed ON messages(received DESC) WHERE index_state = 0;

-- Folder counts are kept by the database itself, in the same transaction as the change, so they can't drift.
CREATE TRIGGER messages_added AFTER INSERT ON messages BEGIN
  UPDATE folders SET total = total + 1, unread = unread + (NEW.is_read = 0) WHERE id = NEW.folder_id;
END;
CREATE TRIGGER messages_removed AFTER DELETE ON messages BEGIN
  UPDATE folders SET total = total - 1, unread = unread - (OLD.is_read = 0) WHERE id = OLD.folder_id;
  INSERT INTO search_gc(id) VALUES (OLD.id);
END;
CREATE TRIGGER messages_changed AFTER UPDATE OF folder_id, is_read ON messages
WHEN OLD.folder_id <> NEW.folder_id OR OLD.is_read <> NEW.is_read BEGIN
  UPDATE folders SET total = total - 1, unread = unread - (OLD.is_read = 0) WHERE id = OLD.folder_id;
  UPDATE folders SET total = total + 1, unread = unread + (NEW.is_read = 0) WHERE id = NEW.folder_id;
END;
CREATE TABLE search_gc(id INTEGER PRIMARY KEY);

-- Changes made here that the server hasn't been told about yet, in order.
CREATE TABLE ops(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, message_id INTEGER, remote_key TEXT, payload TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, error TEXT, created INTEGER NOT NULL);
CREATE INDEX ops_account ON ops(account_id, id);
CREATE INDEX ops_message ON ops(message_id) WHERE message_id IS NOT NULL;
CREATE INDEX ops_remote ON ops(account_id, remote_key) WHERE remote_key IS NOT NULL;

-- A message that left one folder may turn up in another moments later; keep its content findable.
CREATE TABLE departed(account_id TEXT NOT NULL, remote_id TEXT NOT NULL, content_hash TEXT, content_shard INTEGER, at INTEGER NOT NULL,
  PRIMARY KEY(account_id, remote_id)) WITHOUT ROWID;

CREATE TABLE outbox(
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, account_id TEXT NOT NULL,
  state TEXT NOT NULL, send_after INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, envelope TEXT NOT NULL);
CREATE TABLE drafts(message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, data TEXT NOT NULL);
CREATE TABLE draft_files(
  id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, cid TEXT, content_hash TEXT NOT NULL, content_shard INTEGER NOT NULL);
CREATE INDEX draft_files_message ON draft_files(message_id);

CREATE TABLE contacts(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  remote_id TEXT, name TEXT NOT NULL, company TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', emails TEXT NOT NULL DEFAULT '[]',
  phones TEXT NOT NULL DEFAULT '[]', address TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '');
CREATE UNIQUE INDEX contacts_remote ON contacts(account_id, remote_id) WHERE remote_id IS NOT NULL;
CREATE TABLE recents(address TEXT PRIMARY KEY, name TEXT NOT NULL, uses INTEGER NOT NULL, last INTEGER NOT NULL) WITHOUT ROWID;

CREATE TABLE events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  remote_id TEXT, uid TEXT, master_id TEXT, kind TEXT NOT NULL DEFAULT 'single', -- single, occurrence, exception, master
  subject TEXT, location TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', start INTEGER NOT NULL, end INTEGER NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0, show_as TEXT NOT NULL DEFAULT 'busy', category TEXT NOT NULL DEFAULT '', reminder INTEGER,
  attendees TEXT NOT NULL DEFAULT '[]', organizer TEXT NOT NULL DEFAULT '', is_meeting INTEGER NOT NULL DEFAULT 0, reminded INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX events_remote ON events(account_id, remote_id) WHERE remote_id IS NOT NULL;
CREATE INDEX events_time ON events(start, end);
CREATE INDEX events_uid ON events(uid) WHERE uid IS NOT NULL;

CREATE TABLE tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  remote_id TEXT, list_id TEXT, subject TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', due INTEGER, done INTEGER NOT NULL DEFAULT 0,
  importance INTEGER NOT NULL DEFAULT 1);
CREATE UNIQUE INDEX tasks_remote ON tasks(account_id, remote_id) WHERE remote_id IS NOT NULL;

CREATE TABLE rules(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, enabled INTEGER NOT NULL, position INTEGER NOT NULL,
  stop INTEGER NOT NULL, conditions TEXT NOT NULL, actions TEXT NOT NULL);
`, `
CREATE INDEX departed_hash ON departed(content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX messages_shard ON messages(content_shard, content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX draft_files_hash ON draft_files(content_hash);
`, `
-- A series is its 'master' row: the first date, a rule as iCalendar writes them, and the zone whose clock it goes by.
-- here=1: its dates are worked out from that as they are looked at, so only the ones changed by themselves have rows,
-- and those that were deleted are listed in skip. here=0: a server listed the dates, and every one has a row.
ALTER TABLE events ADD COLUMN rule TEXT;
ALTER TABLE events ADD COLUMN zone TEXT;
ALTER TABLE events ADD COLUMN here INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN skip TEXT NOT NULL DEFAULT '[]';
-- For one date of a series: the series, unless the server's master_id says it, and which day of it this is or was.
ALTER TABLE events ADD COLUMN series INTEGER REFERENCES events(id) ON DELETE CASCADE;
ALTER TABLE events ADD COLUMN day INTEGER;
ALTER TABLE events ADD COLUMN response TEXT; -- to someone else's meeting: none, accepted, tentative, declined
ALTER TABLE events ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0;
-- reminded is 1 when dealt with, and for a series with here=1 the start of the last date that was. snooze_of: which date waits.
ALTER TABLE events ADD COLUMN snooze INTEGER;
ALTER TABLE events ADD COLUMN snooze_of INTEGER;
CREATE UNIQUE INDEX events_series ON events(series, day);
CREATE INDEX events_master ON events(account_id, master_id) WHERE master_id IS NOT NULL;
CREATE INDEX events_here ON events(start) WHERE here = 1;
UPDATE events SET reminded=1 WHERE end < CAST(strftime('%s','now') AS INTEGER) * 1000;
-- Series read from a server before this lack their rule. Reading the calendar again brings it.
DELETE FROM kv WHERE key LIKE 'graph:%:calendar';

-- The newest edition of every meeting that came by mail, and what was answered, also when it isn't in the calendar.
CREATE TABLE invites(
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, uid TEXT NOT NULL, organizer TEXT NOT NULL,
  date INTEGER NOT NULL, -- one date of a series: its original start. 0: all of it
  sequence INTEGER NOT NULL, stamp INTEGER NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0, answer TEXT,
  PRIMARY KEY(account_id, uid, organizer, date)) WITHOUT ROWID;
`, `
ALTER TABLE messages ADD COLUMN flag_start TEXT; -- a day: 2027-03-09
ALTER TABLE messages ADD COLUMN flag_due TEXT;
ALTER TABLE messages ADD COLUMN remind_at INTEGER;
CREATE INDEX messages_remind ON messages(remind_at) WHERE remind_at IS NOT NULL;
`, `
ALTER TABLE messages ADD COLUMN was_there INTEGER NOT NULL DEFAULT 0; -- 1: remote_id is empty, but the server has had this one: it is being moved, or the folder was renumbered
-- Given up on after one refusal, which may have passed since. body_state 2 is now only for what no server has.
UPDATE messages SET body_state = 0 WHERE body_state = 2 AND remote_id IS NOT NULL;
UPDATE messages SET was_there = 1 WHERE remote_id IS NULL AND id IN (SELECT message_id FROM ops WHERE kind = 'move') AND id NOT IN (SELECT message_id FROM ops WHERE kind IN ('append', 'draft') AND message_id IS NOT NULL);
`, `
-- The conversation a message is in: the number of the message it began with, or one below zero. NULL: its own number. See threads.ts.
-- thread_key is only for what Microsoft calls the conversation now. In older mail it can be the first of its references.
ALTER TABLE messages ADD COLUMN thread INTEGER;
DROP INDEX messages_thread;
CREATE INDEX messages_conversation ON messages(ifnull(thread, id), folder_id, received DESC, id DESC, is_read, flag, importance, has_attachments, categories);
-- The conversations a Message-ID leads to, whether that message is here or was only mentioned. key: see threads.ts.
CREATE TABLE names(key INTEGER PRIMARY KEY, thread INTEGER NOT NULL);

-- What a list of conversations shows, kept by the database itself like the folder counts: for every folder and filter (0 all, 1 unread,
-- 2 flagged, 3 with attachments, 4 important) each conversation with its newest message there that fits, and how many do.
CREATE TABLE conversations(
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE, filter INTEGER NOT NULL, thread INTEGER NOT NULL,
  received INTEGER NOT NULL, id INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(folder_id, filter, thread)) WITHOUT ROWID;
CREATE TABLE conversation_counts(
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE, filter INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(folder_id, filter)) WITHOUT ROWID;
-- Everything stored so far is by itself at first. What belongs together is worked out bit by bit afterwards.
${FITS.map((fits, i) => `INSERT INTO conversations SELECT folder_id, ${i}, id, received, id, 1 FROM messages WHERE ${fits('')} ORDER BY folder_id, id;`).join('\n')}
INSERT INTO conversation_counts SELECT folder_id, filter, COUNT(*) FROM conversations GROUP BY folder_id, filter;
INSERT INTO kv SELECT 'threads', json_object('at', 0, 'to', MAX(id)) FROM messages HAVING COUNT(*);
CREATE INDEX conversations_list ON conversations(folder_id, filter, received DESC, id DESC);

CREATE TRIGGER conversations_added AFTER INSERT ON conversations BEGIN
  INSERT INTO conversation_counts VALUES (NEW.folder_id, NEW.filter, 1) ON CONFLICT DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER conversations_removed AFTER DELETE ON conversations BEGIN
  UPDATE conversation_counts SET n = n - 1 WHERE folder_id = OLD.folder_id AND filter = OLD.filter;
END;
CREATE TRIGGER messages_joined AFTER INSERT ON messages BEGIN ${arrive()}
END;
CREATE TRIGGER messages_left AFTER DELETE ON messages BEGIN ${leave()}
  DELETE FROM names WHERE thread = ifnull(OLD.thread, OLD.id) AND NOT EXISTS (SELECT 1 FROM messages WHERE ifnull(thread, id) = ifnull(OLD.thread, OLD.id));
END;
CREATE TRIGGER messages_rejoined AFTER UPDATE OF folder_id, thread, received ON messages WHEN ${ELSEWHERE} BEGIN ${leave()}${arrive()}
END;
CREATE TRIGGER messages_marked AFTER UPDATE OF is_read, flag, has_attachments, importance ON messages
WHEN NOT (${ELSEWHERE}) AND (OLD.is_read <> NEW.is_read OR OLD.flag <> NEW.flag OR OLD.has_attachments <> NEW.has_attachments OR OLD.importance <> NEW.importance) BEGIN
  ${leave(f => ` AND NOT (${f})`)}${arrive(f => ` AND NOT (${f})`)}
END;
CREATE INDEX names_thread ON names(thread);
-- Finding what a server has just numbered, among mail that has no number yet. Many messages can have the same Message-ID.
CREATE INDEX messages_unnumbered ON messages(folder_id, message_id) WHERE remote_id IS NULL AND message_id IS NOT NULL;
`];

export function migrate(db: Db, to = MIGRATIONS.length) {
  const from = Number(db.get('PRAGMA user_version')!.user_version);
  if (from > MIGRATIONS.length) throw new Error('This mailbox was last used by a newer version of Outlookout. Please update Outlookout.');
  for (let v = from; v < to; v++) db.tx(() => { db.exec(MIGRATIONS[v]!); db.exec(`PRAGMA user_version=${v + 1}`); });
}
