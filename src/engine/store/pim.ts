import { isShared } from '../../shared/accounts.ts';
import { dayStart } from '../../shared/days.ts';
import type * as T from '../../shared/types.ts';
import { dayOf } from '../repeat.ts';
import { localZone } from '../timezones.ts';
import { Calendar, eventRow, over, TIMES, type EventKind } from './calendar.ts';
import { OWN, type Param, type Row } from './db.ts';
import type { MailStore } from './mailstore.ts';

/** An event as a server describes it. subject null on an occurrence: everything but its times comes from the series. */
export interface RemoteEvent {
  remoteId: string; uid: string | null; masterId: string | null; kind: EventKind; subject: string | null; location: string; notes: string; start: number; end: number; allDay: boolean;
  showAs: T.CalendarEvent['showAs']; category: string; reminderMinutes: number | null; attendees: T.Attendee[]; organizer: string; isMeeting: boolean;
  response?: T.CalendarEvent['response']; cancelled?: boolean;
  /** A series: how it repeats, as iCalendar writes it, and whose clock it goes by. */
  rule?: string | null; zone?: string | null;
  /** One date of a series: which one, on the series' own clock, also when it was moved. */
  day?: number | null;
}
export type RemoteContact = Omit<T.Contact, 'id' | 'accountId'> & { remoteId: string };
export type RemoteTask = Omit<T.Task, 'id' | 'accountId' | 'messageId'> & { remoteId: string; listId: string };
type Kind = 'event' | 'contact' | 'task';
const TABLE = { event: 'events', contact: 'contacts', task: 'tasks' } as const;
const CHANGE = { event: { calendar: true }, contact: { contacts: true }, task: { tasks: true } } as const;
const DAY = 86_400_000;

const contactRow = (c: Omit<RemoteContact, 'remoteId'>) => ({ name: c.name, company: c.company, title: c.title, emails: JSON.stringify(c.emails), phones: JSON.stringify(c.phones), address: c.address, notes: c.notes });
const taskRow = (t: Omit<RemoteTask, 'remoteId' | 'listId'>) => ({ subject: t.subject, notes: t.notes, due: t.due, done: Number(t.done), importance: t.importance });
const toContact = (r: Row): T.Contact => ({ id: r.id, accountId: r.account_id, name: r.name, company: r.company, title: r.title, emails: JSON.parse(r.emails), phones: JSON.parse(r.phones), address: r.address, notes: r.notes });
const toTask = (r: Row): T.Task => ({ id: r.id, accountId: r.account_id, subject: r.subject, notes: r.notes, due: r.due, done: !!r.done, importance: r.importance, messageId: null });
const like = (s: string) => s.toLowerCase().replace(/[\\%_]/g, '\\$&');

/** Calendar, contacts and tasks, for every kind of account. */
export class Pim extends Calendar {
  constructor(store: MailStore) { super(store); this.followTimeZone(); }

  /** All-day events and due dates are days, not moments: after a trip they should still fall on the same date. */
  private followTimeZone() {
    const { db } = this.store, was = this.store.kv('pim:zone'), now = localZone();
    if (was === now) return;
    if (was) {
      const date = new Intl.DateTimeFormat('en-CA', { timeZone: was, year: 'numeric', month: '2-digit', day: '2-digit' });
      const move = (t: number) => { const [y, m, d] = date.format(t).split('-').map(Number); return new Date(y!, m! - 1, d).getTime(); };
      db.tx(() => {
        for (const e of db.all<Row>('SELECT id, start, end FROM events WHERE all_day=1')) db.run('UPDATE events SET start=?, end=? WHERE id=?', move(e.start), move(e.end), e.id);
        for (const t of db.all<Row>('SELECT id, due FROM tasks WHERE due IS NOT NULL')) db.run('UPDATE tasks SET due=? WHERE id=?', move(t.due), t.id);
      });
    }
    this.store.setKv('pim:zone', now);
  }

  private need(kind: 'contact' | 'task', id: number): Row { const r = this.row(kind, id); if (!r) throw new Error({ contact: 'That contact no longer exists.', task: 'That task no longer exists.' }[kind]); return r; }

  /** Create or change something here, and queue only what changed for the server. */
  private save(kind: 'contact' | 'task', accountId: string, id: number | undefined, values: Record<string, Param>): number {
    const { db } = this.store, table = TABLE[kind], account = this.store.account(accountId), graph = account.kind === 'graph';
    if (isShared(account)) throw new Error(`${kind === 'contact' ? 'Contacts' : 'Tasks'} can’t be kept in a shared mailbox. Choose your own account.`);
    const old = id === undefined ? null : this.need(kind, id);
    const out = db.tx(() => {
      if (old && old.account_id === accountId) {
        const fields = Object.keys(values).filter(k => old[k] !== values[k]);
        if (!fields.length) return old.id as number;
        db.run(`UPDATE ${table} SET ${Object.keys(values).map(k => `${k}=?`).join(',')} WHERE id=?`, ...Object.values(values), old.id);
        if (graph) this.store.queue(accountId, `${kind}-save`, null, old.remote_id, { id: old.id, fields });
        return old.id as number;
      }
      const set: Record<string, Param> = { account_id: accountId, ...values };
      const made = Number(db.run(`INSERT INTO ${table}(${Object.keys(set).join(',')}) VALUES(${Object.keys(set).map(() => '?').join(',')})`, ...Object.values(set)).lastInsertRowid);
      if (graph) this.store.queue(accountId, `${kind}-save`, null, null, { id: made });
      if (old) this.erase(kind, old); // moved to another account
      return made;
    });
    this.store.onChange(CHANGE[kind]);
    return out;
  }
  private erase(kind: 'contact' | 'task', r: Row) {
    this.store.db.tx(() => {
      this.store.db.run(`DELETE FROM ${TABLE[kind]} WHERE id=?`, r.id);
      if (r.remote_id && this.store.account(r.account_id).kind === 'graph') this.store.queue(r.account_id, `${kind}-delete`, null, r.remote_id, { id: r.id, listId: r.list_id ?? null });
    });
    this.store.onChange(CHANGE[kind]);
  }

  // ---- contacts -----------------------------------------------------------------------------------
  contacts(search?: string): T.Contact[] {
    const words = like(search?.trim() ?? '').split(/\s+/).filter(Boolean);
    return this.store.db.all(`SELECT c.* FROM contacts c JOIN accounts a ON a.id=c.account_id WHERE a.removed=0 ${words.map(() => "AND lower(c.name||' '||c.company||' '||c.title||' '||c.emails||' '||c.phones) LIKE ? ESCAPE '\\'").join(' ')} ORDER BY c.name COLLATE NOCASE, c.id`, ...words.map(w => `%${w}%`)).map(toContact);
  }
  saveContact(c: T.ContactInput): T.Contact {
    const emails = c.emails.map(e => e.trim()).filter(Boolean), name = c.name.trim() || emails[0] || c.company.trim();
    if (!name) throw new Error('Give the contact a name or an email address.');
    return toContact(this.need('contact', this.save('contact', c.accountId, c.id, contactRow({ ...c, name, emails, phones: c.phones.map(p => ({ label: p.label, number: p.number.trim() })).filter(p => p.number) }))));
  }
  deleteContact(id: number) { const r = this.row('contact', id); if (r) this.erase('contact', r); }
  groups() { return this.store.groups(); }
  saveGroup(g: Omit<T.ContactGroup, 'id'> & { id?: number }): T.ContactGroup {
    const all = this.groups(), name = g.name.trim().replace(/\s+/g, ' '), members = [...new Map(g.members.map(m => [m.address.trim().toLowerCase(), { name: m.name.trim(), address: m.address.trim() }])).values()].filter(m => m.address);
    if (!name) throw new Error('Give the group a name.');
    if (!members.length) throw new Error('Add at least one person to the group.');
    if (all.some(x => x.id !== g.id && x.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already a group called “${name}”. Choose another name.`);
    // Never a number that was used before, so that undoing a delete can't replace a newer group.
    const saved = { id: g.id ?? Math.max(Date.now(), ...all.map(x => x.id + 1)), name, members };
    this.store.setGroups([...all.filter(x => x.id !== saved.id), saved]);
    return saved;
  }
  deleteGroup(id: number) { this.store.setGroups(this.groups().filter(g => g.id !== id)); }
  /** People for the To box: whoever is written to most, and most recently, first. */
  suggest(prefix: string): T.Address[] {
    const p = like(prefix.trim());
    if (!p) return [];
    const { db } = this.store, found = new Map<string, T.Address & { score: number }>(), now = Date.now();
    const recent = (r: Row) => Math.log2(1 + r.uses) + 4 / (1 + (now - r.last) / (30 * DAY));
    for (const r of db.all<Row>("SELECT * FROM recents WHERE address LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' ORDER BY last DESC LIMIT 400", `${p}%`, `${p}%`, `% ${p}%`)) found.set(r.address, { name: r.name, address: r.address, score: recent(r) });
    for (const c of db.all<Row>("SELECT c.name, c.emails FROM contacts c JOIN accounts a ON a.id=c.account_id WHERE a.removed=0 AND c.emails<>'[]' AND (c.name LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR c.company LIKE ? ESCAPE '\\' OR lower(c.emails) LIKE ? ESCAPE '\\') LIMIT 400", `${p}%`, `% ${p}%`, `${p}%`, `%"${p}%`))
      for (const address of JSON.parse(c.emails) as string[]) {
        const key = address.toLowerCase(), have = found.get(key) ?? (() => { const r = db.get<Row>('SELECT * FROM recents WHERE address=?', key); return r && { score: recent(r) }; })();
        found.set(key, { name: c.name === address ? '' : c.name, address, score: (have?.score ?? 0) + 1 });
      }
    return [...found.values()].sort((a, b) => b.score - a.score || (a.name || a.address).localeCompare(b.name || b.address)).slice(0, 12).map(({ name, address }) => ({ name, address }));
  }

  // ---- tasks --------------------------------------------------------------------------------------
  /** Tasks, then flagged mail. A flagged message's id here is its message id made negative. */
  tasks(): T.Task[] {
    const { db } = this.store;
    return [
      ...db.all('SELECT t.* FROM tasks t JOIN accounts a ON a.id=t.account_id WHERE a.removed=0 ORDER BY t.done, t.due IS NULL, t.due, t.id').map(toTask),
      ...db.all<Row>(`SELECT m.id, m.account_id, m.subject, m.from_name, m.from_addr, m.importance, m.flag_due FROM messages m JOIN accounts a ON a.id=m.account_id WHERE a.removed=0 AND m.flag=1 AND ${OWN} ORDER BY m.flag_due IS NULL, m.flag_due, m.received DESC LIMIT 1000`).map(m => this.flagged(m, false)),
    ];
  }
  private flagged(m: Row, done: boolean): T.Task { return { id: -m.id, accountId: m.account_id, subject: m.subject || '(no subject)', notes: m.from_name || m.from_addr, due: m.flag_due ? dayStart(m.flag_due) : null, done, importance: m.importance, messageId: m.id }; }
  saveTask(t: T.TaskInput): T.Task {
    if (t.id !== undefined && t.id < 0) {
      this.store.setFlag([-t.id], t.done ? 2 : 1);
      const m = this.store.db.get<Row>('SELECT id, account_id, subject, from_name, from_addr, importance, flag, flag_due FROM messages WHERE id=?', -t.id);
      if (!m) throw new Error('That message no longer exists.');
      return this.flagged(m, m.flag === 2);
    }
    if (!t.subject.trim()) throw new Error('Give the task a name.');
    return toTask(this.need('task', this.save('task', t.accountId, t.id, taskRow({ ...t, subject: t.subject.trim() }))));
  }
  deleteTask(id: number) {
    if (id < 0) { this.store.setFlag([-id], 0); return; }
    const r = this.row('task', id); if (r) this.erase('task', r);
  }

  // ---- what a server told us ----------------------------------------------------------------------
  /** Things with changes still on their way to the server. Those win over what the server says. moved: series whose dates are changing. */
  private pending(kind: Kind, accountId: string, except = 0): { ids: Set<number>; gone: Set<string>; moved: Set<number> } {
    const rows = this.store.db.all<Row>("SELECT kind, remote_key k, json_extract(payload,'$.id') id, json_extract(payload,'$.fields') f FROM ops WHERE account_id=? AND kind IN (?,?,?) AND id<>?", accountId, `${kind}-save`, `${kind}-delete`, `${kind}-respond`, except);
    return { ids: new Set(rows.map(r => r.id)), gone: new Set(rows.filter(r => r.kind.endsWith('delete') && r.k).map(r => r.k)), moved: new Set(kind === 'event' ? rows.filter(r => r.f && (JSON.parse(r.f) as string[]).some(f => TIMES.includes(f))).map(r => r.id) : []) };
  }
  /** op: the queued change this answers, which no longer counts as waiting. */
  private put(kind: Kind, accountId: string, items: (Record<string, Param> & { remote_id: string })[], op?: number) {
    const { db } = this.store, table = TABLE[kind], busy = this.pending(kind, accountId, op), waits = new Map<string, boolean>(); let changed = false;
    /** The dates of a series that was changed here are listed once the server knows. */
    const waiting = (master: string) => { let w = waits.get(master); if (w === undefined) { const m = db.get<Row>('SELECT id, here FROM events WHERE account_id=? AND remote_id=?', accountId, master); waits.set(master, w = busy.gone.has(master) || !!m && (!!m.here || busy.moved.has(m.id))); } return w; };
    db.tx(() => {
      for (const r of items) {
        if (busy.gone.has(r.remote_id) || (kind === 'event' && r.master_id && waiting(r.master_id as string))) continue;
        const old = db.get<Row>(`SELECT * FROM ${table} WHERE account_id=? AND remote_id=?`, accountId, r.remote_id), late = kind === 'event' && over(r as unknown as { start: number; end: number });
        if (!old) { const set = late ? { ...r, reminded: 1 } : r; db.run(`INSERT INTO ${table}(account_id,${Object.keys(set).join(',')}) VALUES(?${',?'.repeat(Object.keys(set).length)})`, accountId, ...Object.values(set)); }
        else {
          if (busy.ids.has(old.id)) continue;
          const diff = Object.keys(r).filter(k => old[k] !== r[k]);
          if (!diff.length) continue;
          if (kind === 'event' && (diff.includes('start') || (diff.includes('reminder') && r.subject !== null))) { diff.push('reminded', 'snooze'); r.reminded = Number(late); r.snooze = null; }
          db.run(`UPDATE ${table} SET ${diff.map(k => `${k}=?`).join(',')} WHERE id=?`, ...diff.map(k => r[k]!), old.id);
        }
        changed = true;
      }
    });
    if (changed) this.store.onChange(CHANGE[kind]);
  }
  putEvents(accountId: string, items: RemoteEvent[], op?: number) {
    this.put('event', accountId, items.map(e => ({
      remote_id: e.remoteId, uid: e.uid, master_id: e.masterId, kind: e.kind, ...eventRow(e), organizer: e.organizer, is_meeting: Number(e.isMeeting), response: e.response ?? null, cancelled: Number(e.cancelled ?? false),
      ...e.kind === 'master' ? { rule: e.rule ?? null, zone: e.zone ?? null } : { day: e.day ?? null },
    })), op);
  }
  /** A series changed here is on the server now, which listed its dates between two moments. From here on it's the server that says what they are. */
  putSeries(accountId: string, id: number, m: RemoteEvent, dates: RemoteEvent[], from: number, to: number, op: number) {
    const { db } = this.store, r = this.row('event', id); if (!r) return;
    const day = (e: { day?: number | null; start: number }) => e.day ?? dayOf(r, e.start), on = new Map(dates.map(d => [day(d), d]));
    db.tx(() => {
      // Single dates changed or deleted in the meantime come next. Now it's known which ones those are.
      for (const k of db.all<Row>('SELECT id, day FROM events WHERE series=? AND remote_id IS NULL', id)) { const d = on.get(k.day); if (d) db.run('UPDATE events SET remote_id=?, master_id=? WHERE id=?', d.remoteId, m.remoteId, k.id); }
      for (const o of db.all<Row>("SELECT id, json_extract(payload,'$.day') day FROM ops WHERE account_id=? AND kind='event-delete' AND remote_key IS NULL AND json_extract(payload,'$.series')=?", accountId, id)) { const d = on.get(o.day); if (d) db.run('UPDATE ops SET remote_key=? WHERE id=?', d.remoteId, o.id); }
      db.run("UPDATE events SET here=0, skip='[]' WHERE id=?", id);
      this.putEvents(accountId, [{ ...m, kind: 'master' }, ...dates.map(d => ({ ...d, masterId: m.remoteId }))], op);
      const listed = new Set(dates.map(d => d.remoteId));
      this.drop('event', accountId, db.all<Row>('SELECT remote_id r FROM events WHERE account_id=? AND master_id=? AND start>=? AND start<?', accountId, m.remoteId, from, to).map(x => x.r as string).filter(x => x && !listed.has(x)));
      if (r.here) db.run('UPDATE events SET reminded=1 WHERE account_id=? AND master_id=? AND start<=?', accountId, m.remoteId, r.reminded);
    });
    this.store.onChange(CHANGE.event);
  }
  /** The server won't have a change to a series, or to one date of it. Reading the calendar again shows what it has. */
  giveUp(id: number) {
    this.store.db.run('DELETE FROM events WHERE id=? AND series IS NOT NULL AND remote_id IS NULL', id);
    this.store.db.run("UPDATE events SET here=0, skip='[]' WHERE id=? AND here=1 AND remote_id IS NOT NULL", id);
    this.store.onChange(CHANGE.event);
  }
  putContacts(accountId: string, items: RemoteContact[], op?: number) { this.put('contact', accountId, items.map(c => ({ remote_id: c.remoteId, ...contactRow(c) })), op); }
  putTasks(accountId: string, items: RemoteTask[], op?: number) { this.put('task', accountId, items.map(t => ({ remote_id: t.remoteId, list_id: t.listId, ...taskRow(t) })), op); }
  /** Gone from the server. Removing a series removes its occurrences. */
  drop(kind: Kind, accountId: string, remoteIds: string[], op?: number) {
    const { db } = this.store, busy = this.pending(kind, accountId, op); let n = 0;
    db.tx(() => {
      for (const rid of remoteIds) {
        const r = db.get<Row>(`SELECT * FROM ${TABLE[kind]} WHERE account_id=? AND remote_id=?`, accountId, rid);
        if (r && !busy.ids.has(r.id)) { db.run(`DELETE FROM ${TABLE[kind]} WHERE id=?`, r.id); n++; }
        if (kind === 'event' && (!r || r.kind === 'master')) n += Number(db.run('DELETE FROM events WHERE account_id=? AND master_id=?', accountId, rid).changes);
      }
    });
    if (n) this.store.onChange(CHANGE[kind]);
  }
  /** After reading a full list: whatever it didn't mention is gone. Things the server hasn't been given yet stay. */
  keepOnly(kind: Kind, accountId: string, seen: Set<string>, listId?: string) {
    this.drop(kind, accountId, this.store.db.all<Row>(`SELECT remote_id r FROM ${TABLE[kind]} WHERE account_id=? AND remote_id IS NOT NULL ${listId ? 'AND list_id=?' : ''}`, accountId, ...(listId ? [listId] : [])).map(r => r.r as string).filter(r => !seen.has(r)));
  }
  /** The server gave something made here its id. False if it has been deleted here since. */
  link(kind: Kind, id: number, remoteId: string): boolean {
    const { db } = this.store, table = TABLE[kind];
    return db.tx(() => {
      const r = this.row(kind, id);
      if (!r) return false;
      db.run(`DELETE FROM ${table} WHERE account_id=? AND remote_id=? AND id<>?`, r.account_id, remoteId, id);
      db.run(`UPDATE ${table} SET remote_id=? WHERE id=?`, remoteId, id);
      return true;
    });
  }
}
