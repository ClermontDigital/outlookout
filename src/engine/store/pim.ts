import type * as T from '../../shared/types.ts';
import type { Param, Row } from './db.ts';
import type { MailStore } from './mailstore.ts';

export type EventKind = 'single' | 'occurrence' | 'exception' | 'master';
/** An event as a server describes it. subject null on an occurrence: everything but its times comes from the series. */
export interface RemoteEvent {
  remoteId: string; uid: string | null; masterId: string | null; kind: EventKind; subject: string | null; location: string; notes: string; start: number; end: number; allDay: boolean;
  showAs: T.CalendarEvent['showAs']; category: string; reminderMinutes: number | null; attendees: T.Attendee[]; organizer: string; isMeeting: boolean;
}
export type RemoteContact = Omit<T.Contact, 'id' | 'accountId'> & { remoteId: string };
export type RemoteTask = Omit<T.Task, 'id' | 'accountId' | 'messageId'> & { remoteId: string; listId: string };
type Kind = 'event' | 'contact' | 'task';
const TABLE = { event: 'events', contact: 'contacts', task: 'tasks' } as const;
const CHANGE = { event: { calendar: true }, contact: { contacts: true }, task: { tasks: true } } as const;
const DAY = 86_400_000;
const INHERITED = ['subject', 'location', 'notes', 'all_day', 'show_as', 'category', 'reminder', 'attendees', 'organizer', 'is_meeting'] as const;

const eventRow = (e: Omit<RemoteEvent, 'remoteId' | 'uid' | 'masterId' | 'kind' | 'organizer' | 'isMeeting'>) => ({ subject: e.subject, location: e.location, notes: e.notes, start: e.start, end: e.end, all_day: Number(e.allDay), show_as: e.showAs, category: e.category, reminder: e.reminderMinutes, attendees: JSON.stringify(e.attendees) });
const contactRow = (c: Omit<RemoteContact, 'remoteId'>) => ({ name: c.name, company: c.company, title: c.title, emails: JSON.stringify(c.emails), phones: JSON.stringify(c.phones), address: c.address, notes: c.notes });
const taskRow = (t: Omit<RemoteTask, 'remoteId' | 'listId'>) => ({ subject: t.subject, notes: t.notes, due: t.due, done: Number(t.done), importance: t.importance });
const toContact = (r: Row): T.Contact => ({ id: r.id, accountId: r.account_id, name: r.name, company: r.company, title: r.title, emails: JSON.parse(r.emails), phones: JSON.parse(r.phones), address: r.address, notes: r.notes });
const toTask = (r: Row): T.Task => ({ id: r.id, accountId: r.account_id, subject: r.subject, notes: r.notes, due: r.due, done: !!r.done, importance: r.importance, messageId: null });
const toEvent = (r: Row): T.CalendarEvent => ({
  id: r.id, accountId: r.account_id, subject: r.subject ?? '', location: r.location, notes: r.notes, start: r.start, end: r.end, allDay: !!r.all_day, showAs: r.show_as, category: r.category,
  reminderMinutes: r.reminder, attendees: JSON.parse(r.attendees), organizer: r.organizer, recurring: r.kind === 'occurrence' || r.kind === 'exception', isMeeting: !!r.is_meeting,
});
const like = (s: string) => s.toLowerCase().replace(/[\\%_]/g, '\\$&');
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Calendar, contacts and tasks, for every kind of account. */
export class Pim {
  readonly store: MailStore;
  constructor(store: MailStore) { this.store = store; this.followTimeZone(); }

  /** All-day events and due dates are days, not moments: after a trip they should still fall on the same date. */
  private followTimeZone() {
    const { db } = this.store, was = this.store.kv('pim:zone'), now = zone();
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

  row(kind: Kind, id: number): Row | null { return this.store.db.get<Row>(`SELECT * FROM ${TABLE[kind]} WHERE id=?`, id) ?? null; }
  private need(kind: Kind, id: number): Row { const r = this.row(kind, id); if (!r) throw new Error({ event: 'That event no longer exists.', contact: 'That contact no longer exists.', task: 'That task no longer exists.' }[kind]); return r; }

  /** Create or change something here, and queue only what changed for the server. */
  private save(kind: Kind, accountId: string, id: number | undefined, values: Record<string, Param>, extra: Record<string, Param> = {}): number {
    const { db } = this.store, table = TABLE[kind], graph = this.store.account(accountId).kind === 'graph';
    const old = id === undefined ? null : this.need(kind, id);
    const out = db.tx(() => {
      if (old && old.account_id === accountId) {
        const before = kind === 'event' ? this.inherit([old])[0]! : old, fields = Object.keys(values).filter(k => before[k] !== values[k]);
        if (!fields.length) return old.id as number;
        const set = { ...values, ...extra };
        db.run(`UPDATE ${table} SET ${Object.keys(set).map(k => `${k}=?`).join(',')} WHERE id=?`, ...Object.values(set), old.id);
        if (graph) this.store.queue(accountId, `${kind}-save`, null, old.remote_id, { id: old.id, fields });
        return old.id as number;
      }
      const set: Record<string, Param> = { account_id: accountId, ...values, ...extra };
      const made = Number(db.run(`INSERT INTO ${table}(${Object.keys(set).join(',')}) VALUES(${Object.keys(set).map(() => '?').join(',')})`, ...Object.values(set)).lastInsertRowid);
      if (graph) this.store.queue(accountId, `${kind}-save`, null, null, { id: made });
      if (old) this.erase(kind, old); // moved to another account
      return made;
    });
    this.store.onChange(CHANGE[kind]);
    return out;
  }
  private erase(kind: Kind, r: Row) {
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

  // ---- calendar -----------------------------------------------------------------------------------
  private inherit(rows: Row[]): Row[] {
    const series = new Map<string, Row | undefined>();
    return rows.map(r => {
      if (r.kind !== 'occurrence' || r.subject !== null) return r;
      const key = `${r.account_id} ${r.master_id}`;
      if (!series.has(key)) series.set(key, this.store.db.get<Row>('SELECT * FROM events WHERE account_id=? AND remote_id=?', r.account_id, r.master_id));
      const m = series.get(key);
      return m ? { ...r, ...Object.fromEntries(INHERITED.map(k => [k, m[k]])) } : r;
    });
  }
  events(start: number, end: number): T.CalendarEvent[] {
    return this.inherit(this.store.db.all("SELECT e.* FROM events e JOIN accounts a ON a.id=e.account_id WHERE a.removed=0 AND e.kind<>'master' AND e.start<? AND (e.end>? OR (e.end=e.start AND e.start>=?)) ORDER BY e.start, e.end DESC, e.id", end, start, start)).map(toEvent);
  }
  saveEvent(e: T.EventInput): T.CalendarEvent {
    if (!(e.end >= e.start)) throw new Error('The end of an event can\'t be before it starts.');
    const old = e.id === undefined ? null : this.need('event', e.id), a = this.store.account(e.accountId);
    const again = !old || old.start !== e.start || this.inherit([old])[0]!.reminder !== e.reminderMinutes;
    const id = this.save('event', e.accountId, e.id, eventRow({ ...e, subject: e.subject.trim() }), {
      ...(old && old.account_id === e.accountId ? { kind: old.kind === 'occurrence' ? 'exception' : old.kind, organizer: this.inherit([old])[0]!.organizer, is_meeting: Number(e.attendees.length > 0 || !!this.inherit([old])[0]!.is_meeting) } : { organizer: a.email, is_meeting: Number(e.attendees.length > 0) }),
      ...(again ? { reminded: 0 } : {}),
    });
    return toEvent(this.inherit([this.need('event', id)])[0]!);
  }
  deleteEvent(id: number) { const r = this.row('event', id); if (r) this.erase('event', r); }
  /** Events whose reminder time has come. Each is returned once. */
  dueReminders(now: number): T.CalendarEvent[] {
    const { db } = this.store;
    const rows = this.inherit(db.all<Row>("SELECT e.* FROM events e JOIN accounts a ON a.id=e.account_id WHERE a.removed=0 AND e.kind<>'master' AND e.reminded=0 AND e.start>? AND e.start<?", now - 7 * DAY, now + 29 * DAY))
      .filter(r => r.reminder !== null && r.start - r.reminder * 60_000 <= now && Math.max(r.end, r.start + 15 * 60_000) > now);
    if (rows.length) db.tx(() => { for (const r of rows) db.run('UPDATE events SET reminded=1 WHERE id=?', r.id); });
    return rows.map(toEvent);
  }

  // ---- tasks --------------------------------------------------------------------------------------
  /** Tasks, then flagged mail. A flagged message's id here is its message id made negative. */
  tasks(): T.Task[] {
    const { db } = this.store;
    return [
      ...db.all('SELECT t.* FROM tasks t JOIN accounts a ON a.id=t.account_id WHERE a.removed=0 ORDER BY t.done, t.due IS NULL, t.due, t.id').map(toTask),
      ...db.all<Row>('SELECT m.id, m.account_id, m.subject, m.from_name, m.from_addr, m.importance FROM messages m JOIN accounts a ON a.id=m.account_id WHERE a.removed=0 AND m.flag=1 ORDER BY m.received DESC LIMIT 1000').map(m => this.flagged(m, false)),
    ];
  }
  private flagged(m: Row, done: boolean): T.Task { return { id: -m.id, accountId: m.account_id, subject: m.subject || '(no subject)', notes: m.from_name || m.from_addr, due: null, done, importance: m.importance, messageId: m.id }; }
  saveTask(t: T.TaskInput): T.Task {
    if (t.id !== undefined && t.id < 0) {
      this.store.setFlag([-t.id], t.done ? 2 : 1);
      const m = this.store.db.get<Row>('SELECT id, account_id, subject, from_name, from_addr, importance, flag FROM messages WHERE id=?', -t.id);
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
  /** Things with changes still on their way to the server. Those win over what the server says. */
  private pending(kind: Kind, accountId: string, except = 0): { ids: Set<number>; gone: Set<string> } {
    const rows = this.store.db.all<Row>("SELECT kind, remote_key k, json_extract(payload,'$.id') id FROM ops WHERE account_id=? AND kind IN (?,?) AND id<>?", accountId, `${kind}-save`, `${kind}-delete`, except);
    return { ids: new Set(rows.map(r => r.id)), gone: new Set(rows.filter(r => r.kind.endsWith('delete') && r.k).map(r => r.k)) };
  }
  /** op: the queued change this answers, which no longer counts as waiting. */
  private put(kind: Kind, accountId: string, items: (Record<string, Param> & { remote_id: string })[], op?: number) {
    const { db } = this.store, table = TABLE[kind], busy = this.pending(kind, accountId, op); let changed = false;
    db.tx(() => {
      for (const r of items) {
        if (busy.gone.has(r.remote_id)) continue;
        const old = db.get<Row>(`SELECT * FROM ${table} WHERE account_id=? AND remote_id=?`, accountId, r.remote_id), keys = Object.keys(r);
        if (!old) db.run(`INSERT INTO ${table}(account_id,${keys.join(',')}) VALUES(?${',?'.repeat(keys.length)})`, accountId, ...Object.values(r));
        else {
          if (busy.ids.has(old.id)) continue;
          const diff = keys.filter(k => old[k] !== r[k]);
          if (!diff.length) continue;
          if (kind === 'event' && (diff.includes('start') || (diff.includes('reminder') && r.subject !== null))) { diff.push('reminded'); r.reminded = 0; }
          db.run(`UPDATE ${table} SET ${diff.map(k => `${k}=?`).join(',')} WHERE id=?`, ...diff.map(k => r[k]!), old.id);
        }
        changed = true;
      }
    });
    if (changed) this.store.onChange(CHANGE[kind]);
  }
  putEvents(accountId: string, items: RemoteEvent[], op?: number) { this.put('event', accountId, items.map(e => ({ remote_id: e.remoteId, uid: e.uid, master_id: e.masterId, kind: e.kind, ...eventRow(e), organizer: e.organizer, is_meeting: Number(e.isMeeting) })), op); }
  putContacts(accountId: string, items: RemoteContact[], op?: number) { this.put('contact', accountId, items.map(c => ({ remote_id: c.remoteId, ...contactRow(c) })), op); }
  putTasks(accountId: string, items: RemoteTask[], op?: number) { this.put('task', accountId, items.map(t => ({ remote_id: t.remoteId, list_id: t.listId, ...taskRow(t) })), op); }
  /** Gone from the server. Removing a series removes its occurrences. */
  drop(kind: Kind, accountId: string, remoteIds: string[]) {
    const { db } = this.store, busy = this.pending(kind, accountId); let n = 0;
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
