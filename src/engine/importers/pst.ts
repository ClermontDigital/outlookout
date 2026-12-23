import path from 'node:path';
import { eventRow, insertEvent, over, type Values } from '../store/calendar.ts';
import type { Row } from '../store/db.ts';
import { localZone } from '../timezones.ts';
import { count, guard, Intake, list, type Run } from './intake.ts';
import type { MailStore } from '../store/mailstore.ts';
import { DAMAGED, type PstEvent, type PstItem } from './pst-items.ts';
import { streamPst, type StreamItem } from './worker-client.ts';

/** What came of importing one file. */
export interface Tally { messages: number; events: number; contacts: number; tasks: number; known: number; damaged: number; unreadable: number; /** Files whose own index was damaged, so that nobody can say what else was in them. */ broken: string[] }
export const none = (): Tally => ({ messages: 0, events: 0, contacts: 0, tasks: 0, known: 0, damaged: 0, unreadable: 0, broken: [] });

export async function importPst(store: MailStore, file: string, run: Run, tally: Tally, source: (file: string, signal: AbortSignal) => AsyncIterable<StreamItem> = streamPst): Promise<void> {
  const { db } = store, account = store.localId(), J = JSON.stringify, changed = { calendar: false, contacts: false, tasks: false };
  let intake: Intake | null = null, done = 0, total: number | null = null;
  const settle = () => { if (!intake) return; tally.messages += intake.added; tally.known += intake.known; intake.added = intake.known = 0; };
  const keep = (i: PstItem) => {
    if (i.type === 'events') {
      const [e] = i.events; if (!e) return;
      // Entries without an id of their own are the same if they say the same. Earlier versions kept every date of a series.
      const uid = e.uid || null, now = Date.now(), had = uid ? db.get('SELECT 1 FROM events WHERE account_id=? AND uid=? AND (start=? OR kind=\'occurrence\')', account, uid, e.start) : db.get('SELECT 1 FROM events WHERE account_id=? AND uid IS NULL AND start=? AND end=? AND subject=? AND notes=?', account, e.start, e.end, e.subject, e.notes);
      if (had) { tally.known++; return; }
      const add = (x: PstEvent, set: Values) => insertEvent(db, { account_id: account, uid, ...eventRow(x), organizer: x.organizer, is_meeting: Number(x.isMeeting), reminded: Number(over(x, now)), ...set });
      const id = add(e, i.series ? { kind: 'master', here: 1, rule: i.series.rule, zone: i.series.zone ?? localZone(), skip: J(i.series.skip), reminded: now } : {});
      for (const x of i.events.slice(1)) add(x, { kind: 'exception', series: id, day: x.day!, zone: i.series!.zone ?? localZone() });
      tally.events++; changed.calendar = true;
    } else if (i.type === 'contact') {
      const c = i.contact, emails = J(c.emails);
      if (db.get<Row>('SELECT 1 FROM contacts WHERE account_id=? AND name=? AND emails=? AND phones=? AND company=?', account, c.name, emails, J(c.phones), c.company)) { tally.known++; return; }
      db.run('INSERT INTO contacts(account_id,name,company,title,emails,phones,address,notes) VALUES(?,?,?,?,?,?,?,?)', account, c.name, c.company, c.title, emails, J(c.phones), c.address, c.notes);
      tally.contacts++; changed.contacts = true;
    } else if (i.type === 'task') {
      const t = i.task, subject = t.subject.trim() || '(no subject)';
      if (db.get('SELECT 1 FROM tasks WHERE account_id=? AND subject=? AND due IS ? AND notes=?', account, subject, t.due, t.notes)) { tally.known++; return; }
      db.run('INSERT INTO tasks(account_id,subject,notes,due,done,importance) VALUES(?,?,?,?,?,?)', account, subject, t.notes, t.due, Number(t.done), t.importance);
      tally.tasks++; changed.tasks = true;
    }
  };
  let others: PstItem[] = []; const flushOthers = () => { if (others.length) guard(() => db.tx(() => others.forEach(keep))); others = []; };
  try {
    for await (const i of source(file, run.signal)) {
      if (i.type === 'scan') { run.progress(0, null, 'Looking through the file'); continue; }
      if (i.type === 'plan') { total = i.total; if (i.damaged) tally.broken.push(path.basename(file)); run.progress(0, total); continue; }
      intake ??= new Intake(store, run, path.resolve(file));
      if (i.type === 'folder') { intake.folder(i.path); continue; }
      if (i.type === 'bad') tally.unreadable++;
      else if (i.type !== 'skipped' && i.damaged) tally.damaged++;
      if (i.type === 'message') await intake.add(i.path, i.raw, i.meta, i.gz);
      else { others.push(i); if (others.length >= 100) { flushOthers(); await intake.flush(); } }
      run.progress(++done, total);
    }
    flushOthers(); await intake?.flush();
  } finally { settle(); intake?.tell(); if (changed.calendar || changed.contacts || changed.tasks) store.onChange(changed); }
}

/** "Imported 48,211 messages and 12 contacts. 9 items could not be read." */
export function describe(t: Tally): string {
  const got = [t.messages && count(t.messages, 'message'), t.events && count(t.events, 'calendar entry', 'calendar entries'), t.contacts && count(t.contacts, 'contact'), t.tasks && count(t.tasks, 'task')].filter(Boolean) as string[];
  return [got.length ? `Imported ${list(got)}.` : t.known ? 'Nothing new was found.' : 'No messages were found.', t.known && `${count(t.known, 'duplicate')} ${t.known === 1 ? 'was' : 'were'} left out.`,
    t.unreadable && `${count(t.unreadable, 'item')} could not be read.`, t.damaged && `${count(t.damaged, 'item')} came back with parts missing or in doubt${t.messages ? `. Messages like that have the category “${DAMAGED}”` : ''}.`, t.broken.length && `${list(t.broken)} ${t.broken.length === 1 ? 'is' : 'are'} damaged and may have held more than Outlookout could find.`].filter(Boolean).join(' ');
}
