import type * as T from '../../shared/types.ts';
import { beginning, countBefore, dateId, dateOn, dates, dayOf, ending, fromDateId, OTHER, repeatOf, ruleText } from '../repeat.ts';
import type { ReminderSource } from '../reminders.ts';
import { localZone, wallOf, zoneName } from '../timezones.ts';
import { OWN, type Db, type Param, type Row } from './db.ts';
import type { MailStore } from './mailstore.ts';

export type EventKind = 'single' | 'occurrence' | 'exception' | 'master';
export type Values = Record<string, Param>;
type Span = { start: number; end: number };
const DAY = 86_400_000, MIN = 60_000, EVER = 1e15;
/** Reminders older than this are left alone. */
const LOOK_BACK = 30 * DAY;
const INHERITED = ['subject', 'location', 'notes', 'all_day', 'show_as', 'category', 'reminder', 'attendees', 'organizer', 'is_meeting', 'response', 'cancelled'] as const;
export const TIMES = ['start', 'end', 'all_day', 'rule'];
const FROM = 'SELECT e.* FROM events e JOIN accounts a ON a.id=e.account_id WHERE a.removed=0';

export const eventRow = (e: Pick<T.CalendarEvent, 'location' | 'notes' | 'start' | 'end' | 'allDay' | 'showAs' | 'category' | 'reminderMinutes' | 'attendees'> & { subject: string | null }) => ({ subject: e.subject, location: e.location, notes: e.notes, start: e.start, end: e.end, all_day: Number(e.allDay), show_as: e.showAs, category: e.category, reminder: e.reminderMinutes, attendees: JSON.stringify(e.attendees) });
export const insertEvent = (db: Db, set: Values): number => Number(db.run(`INSERT INTO events(${Object.keys(set).join(',')}) VALUES(${Object.keys(set).map(() => '?').join(',')})`, ...Object.values(set)).lastInsertRowid);
export const updateEvent = (db: Db, id: number, set: Values) => { if (Object.keys(set).length) db.run(`UPDATE events SET ${Object.keys(set).map(k => `${k}=?`).join(',')} WHERE id=?`, ...Object.values(set), id); };
const toEvent = (r: Row, m: Row | null): T.CalendarEvent => ({
  id: r.series && r.day !== null ? dateId(r.series, r.day) : r.id, accountId: r.account_id, subject: r.subject ?? '', location: r.location, notes: r.notes, start: r.start, end: r.end, allDay: !!r.all_day, showAs: r.show_as, category: r.category,
  reminderMinutes: r.reminder, attendees: JSON.parse(r.attendees), organizer: r.organizer, recurring: r.kind !== 'single', isMeeting: !!r.is_meeting,
  seriesId: m?.id ?? null, repeat: r.kind === 'single' ? null : m ? repeatOf(m) : OTHER, response: r.response, cancelled: !!r.cancelled,
});
/** Too late to be reminded of. */
export const over = (r: Span, now = Date.now()) => Math.max(r.end, r.start + 15 * MIN) <= now;
/** A rule without where it ends. */
const pattern = (rule: string | null) => (rule ?? '').split(';').filter(p => !/^(UNTIL|COUNT|WKST)=/.test(p)).join(';');
/** One date of a series that is worked out here, as if it had a row. */
const onDate = (m: Row, d: Span & { day: number }): Row => ({ ...m, id: dateId(m.id, d.day), remote_id: null, kind: 'occurrence', series: m.id, ...d });
const dayIn = (m: Row, r: Row): number => r.day ?? dayOf(m, r.start);
const skipped = (m: Row) => JSON.parse(m.skip) as number[];
const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const people = (r: Row) => (JSON.parse(r.attendees) as T.Attendee[]).map(a => `${a.name} ${a.address}`).join('\n');
const gone = () => new Error('That event no longer exists.');
const unread = () => new Error('Outlookout is still reading this series. Try again in a few minutes.');

/** Events and series of events. How series are kept is told in docs/ARCHITECTURE.md. */
export class Calendar {
  readonly store: MailStore;
  /** What was deleted last, to put it back. */
  private lost: { id: number; rows: Row[]; series: Row | null } | null = null;
  constructor(store: MailStore) { this.store = store; }
  row(kind: 'event' | 'contact' | 'task', id: number): Row | null { return this.store.db.get<Row>(`SELECT * FROM ${kind}s WHERE id=?`, id) ?? null; }

  // ---- looking ------------------------------------------------------------------------------------
  /** The series one of its dates belongs to, or the series itself. */
  private series(r: Row, known?: Map<string, Row | null>): Row | null {
    if (r.kind === 'master') return r;
    if (!r.series && !r.master_id) return null;
    const key = r.series ? `${r.series}` : `${r.account_id} ${r.master_id}`; let m = known?.get(key);
    if (m === undefined) { m = (r.series ? this.row('event', r.series) : this.store.db.get<Row>('SELECT * FROM events WHERE account_id=? AND remote_id=?', r.account_id, r.master_id)) ?? null; known?.set(key, m); }
    return m;
  }
  private inherit(r: Row, m: Row | null): Row { return m && r.kind === 'occurrence' && r.subject === null ? { ...r, ...Object.fromEntries(INHERITED.map(k => [k, m[k]])) } : r; }
  private show(rows: Row[]): T.CalendarEvent[] { const known = new Map<string, Row | null>(); return rows.map(r => { const m = this.series(r, known); return toEvent(this.inherit(r, m), m); }); }
  /** The dates of a series that have rows of their own. */
  private kept(m: Row): Row[] {
    const { db } = this.store, own = db.all<Row>('SELECT * FROM events WHERE series=?', m.id);
    return m.remote_id ? [...own, ...db.all<Row>('SELECT * FROM events WHERE account_id=? AND master_id=? AND series IS NULL', m.account_id, m.remote_id)] : own;
  }
  /** Those that haven't, while they are worked out here. */
  private dates(m: Row, from: number, to: number, limit?: number): Row[] { return m.here ? dates(m, from, to, new Set(this.kept(m).map(r => dayIn(m, r))), limit).map(d => onDate(m, d)) : []; }
  /** What an id stands for, which may be a date that has no row. */
  event(id: number): Row | null {
    if (id > 0) { const r = this.row('event', id); return r && this.inherit(r, this.series(r)); }
    const { series, day } = fromDateId(id), m = this.row('event', series); if (!m) return null;
    const own = this.kept(m).find(r => dayIn(m, r) === day); if (own) return this.inherit(own, m);
    const d = m.here && !skipped(m).includes(day) ? dateOn(m, day) : null;
    return d && onDate(m, d);
  }

  events(start: number, end: number): T.CalendarEvent[] {
    const { db } = this.store, rows = db.all<Row>(`${FROM} AND e.kind<>'master' AND e.start<? AND (e.end>? OR (e.end=e.start AND e.start>=?))`, end, start, start);
    for (const m of db.all<Row>(`${FROM} AND e.here=1 AND e.start<?`, end)) rows.push(...this.dates(m, start, end));
    return this.show(rows.sort((a, b) => a.start - b.start || b.end - a.end || Math.abs(a.id) - Math.abs(b.id)));
  }
  getEvent(id: number): T.CalendarEvent | null { const r = this.event(id); return r && this.show([r])[0]!; }
  /** The series an event is part of. following: what it would be as a series of its own from this date on. */
  eventSeries(id: number, following = false): T.EventSeries {
    const r = this.event(id), m = r && this.series(r); if (!r) throw gone();
    if (!m) throw new Error('Outlookout knows only this date, not the series it came from.');
    const day = following && m.rule && r.kind !== 'master' ? dayIn(m, r) : -Infinity, before = day > -Infinity ? countBefore(m, day) : 0, first = before ? onDate(m, dateOn(m, day) ?? { start: r.start, end: r.end, day }) : m;
    const repeat = repeatOf(m), place = m.all_day || !m.zone ? null : zoneName(m.zone), after = (d: number) => !before || d >= day;
    return {
      ...toEvent(first, m), ...before ? {} : { id: m.id }, repeat: { ...repeat, count: repeat.count && Math.max(1, repeat.count - before) },
      changed: this.kept(m).filter(k => k.kind === 'exception' && after(dayIn(m, k))).length + skipped(m).filter(after).length,
      zone: place && [0, 91, 182, 273].some(d => wallOf(place, first.start + d * DAY) !== wallOf(null, first.start + d * DAY)) ? place : null,
    };
  }

  /** The date of a series to show for all of it: the next one, or the last when it's over. */
  private nearest(m: Row, now: number): Row | undefined {
    const rows = [...this.kept(m).filter(k => k.subject === null || k.subject === m.subject), ...this.dates(m, now, EVER, 1), ...this.dates(m, now - 400 * DAY, now).slice(-1)];
    return this.next(rows, now) ?? this.dates(m, -EVER, now, 1e5).at(-1);
  }
  private next(rows: Row[], now: number): Row | undefined { return rows.filter(r => !over(r as Span, now)).sort((a, b) => a.start - b.start)[0] ?? rows.sort((a, b) => b.start - a.start)[0]; }
  /** Every event that has all the words, those to come first. A series counts once. */
  searchEvents(text: string, now = Date.now(), limit = 200): T.CalendarEvent[] {
    const words = plain(text).split(/\s+/).filter(Boolean); if (!words.length) return [];
    const hits = this.store.db.all<Row>(`${FROM} AND e.subject IS NOT NULL`).filter(r => { const all = plain(`${r.subject}\n${r.location}\n${r.organizer}\n${people(r)}\n${String(r.notes).slice(0, 50_000)}`); return words.every(w => all.includes(w)); });
    const whole = new Map(hits.filter(r => r.kind === 'master').map(m => [m.id as number, m])), known = new Map<string, Row | null>(), loose = new Map<string, Row[]>();
    const out = [...whole.values()].flatMap(m => this.nearest(m, now) ?? []);
    for (const r of hits) if (r.kind !== 'master') {
      const m = this.series(r, known); if (m && whole.has(m.id) && r.subject === m.subject) continue; // says the same as its series
      if (m || !r.master_id) out.push(r); else { const key = `${r.account_id} ${r.master_id}`, rows = loose.get(key); if (rows) rows.push(r); else loose.set(key, [r]); }
    }
    for (const rows of loose.values()) out.push(this.next(rows, now)!);
    return this.show([...out.filter(r => !over(r as Span, now)).sort((a, b) => a.start - b.start), ...out.filter(r => over(r as Span, now)).sort((a, b) => b.start - a.start)].slice(0, limit));
  }

  // ---- changing -----------------------------------------------------------------------------------
  private insert(set: Values): number { return insertEvent(this.store.db, set); }
  private update(id: number, set: Values) { updateEvent(this.store.db, id, set); }
  private remove(rows: Row[]): Row[] { for (const r of rows) this.store.db.run('DELETE FROM events WHERE id=?', r.id); return rows; }
  /** Throws if this calendar isn't ours to change. */
  writable(accountId: string) {
    const a = this.store.account(accountId), can = this.store.calendarOf(a); if (!can) return;
    throw new Error(can === 'read' ? `You can look at the calendar of ${a.name}, but not change it. Ask your IT admin if you should be able to.` : `You don’t have access to the calendar of ${a.name}. Ask your IT admin if you should have.`);
  }
  private graph(r: Row) { return this.store.account(r.account_id).kind === 'graph'; }
  /** Queue what changed for the server, if this calendar has one. */
  private tell(r: Row, kind: 'event-save' | 'event-delete', payload: Row = {}) { if (this.graph(r)) this.store.queue(r.account_id, kind, null, r.remote_id ?? null, { id: r.id, ...payload }); }
  /** What makes a series of an event. It begins on the first date that fits. */
  private repeating(v: Values, repeat: T.Repeat, zone = localZone()): Values {
    return { ...beginning(repeat, v.start as number, v.end as number, v.all_day ? null : zoneName(zone)), kind: 'master', here: 1, rule: ruleText(repeat, this.store.settings().weekStart), zone, reminded: Date.now(), snooze: null };
  }
  private unreminded = (v: Values): Values => ({ reminded: Number(over(v as Span)), snooze: null });
  private add(accountId: string, values: Values, repeat: T.Repeat | null | undefined, extra: Values = {}): number {
    const id = this.insert({ account_id: accountId, organizer: this.store.account(accountId).email, is_meeting: Number(values.attendees !== '[]'), ...values, ...this.unreminded(values), ...repeat && repeat.every !== 'other' ? this.repeating(values, repeat) : {}, ...extra });
    this.tell({ id, account_id: accountId }, 'event-save');
    return id;
  }
  /** An event itself, or the first date of a series. */
  private first(id: number): T.CalendarEvent { const r = this.row('event', id)!; return this.getEvent(r.kind === 'master' ? dateId(id, dayOf(r, r.start)) : id)!; }
  private invited = (r: Row, values: Values) => Number(values.attendees !== '[]' || !!r.is_meeting);

  /** part: for a date of a series, whether it's just that one or all from there on. Saving the series by its own id changes all of it. */
  saveEvent(e: T.EventInput, part: T.SeriesPart = 'one'): T.CalendarEvent {
    if (!(e.end >= e.start)) throw new Error('The end of an event can\'t be before it starts.');
    const values = eventRow({ ...e, subject: e.subject.trim() }), old = e.id === undefined ? null : this.event(e.id), m = old && this.series(old); if (e.id !== undefined && !old) throw gone();
    for (const a of new Set([e.accountId, old?.account_id ?? e.accountId])) this.writable(a);
    const saved = this.store.db.tx(() => {
      if (!old) return this.first(this.add(e.accountId, values, e.repeat));
      const all = old.kind === 'master' || part === 'following' && !!m;
      if (old.account_id !== e.accountId) {
        if (all) throw new Error('A series stays in the account it was made in. To have it in another one, make it there.');
        const made = this.add(e.accountId, values, old.kind === 'single' ? e.repeat : null); this.take(old, m, 'one'); return this.first(made);
      }
      if (all) return this.saveSeries(m!, old, e, values);
      return this.getEvent(m?.here && old.id < 0 ? this.saveDate(m, old, values) : this.saveOne(old, values, e.repeat))!;
    });
    this.lost = null;
    this.store.onChange({ calendar: true });
    return saved;
  }
  private saveOne(old: Row, values: Values, repeat: T.Repeat | null | undefined): number {
    const again = old.kind === 'single' && !!repeat && repeat.every !== 'other', fields = Object.keys(values).filter(k => old[k] !== values[k]);
    if (!fields.length && !again) return old.id;
    this.inTurn(old, values);
    this.update(old.id, {
      ...values, kind: old.kind === 'occurrence' ? 'exception' : old.kind, organizer: old.organizer, response: old.response, cancelled: old.cancelled, is_meeting: this.invited(old, values),
      ...again ? this.repeating(values, repeat) : fields.includes('start') || fields.includes('reminder') ? this.unreminded(values) : {},
    });
    this.tell(old, 'event-save', { fields: again ? [...new Set([...fields, ...TIMES])] : fields });
    return again ? this.first(old.id).id : old.id;
  }
  /** Microsoft 365 turns down a date that would share a day with the one before or after it, or pass it. */
  private inTurn(old: Row, values: Values) {
    const m = old.kind === 'single' || !this.graph(old) ? null : this.series(old); if (!m?.rule || old.start === values.start) return;
    const day = dayIn(m, old), to = dayOf(m, values.start as number), around = dates(m, Math.min(old.start, values.start as number) - 5 * DAY, Math.max(old.start, values.start as number) + 5 * DAY);
    if (around.some(d => d.day !== day && (d.day - day) * (d.day - to) <= 0)) throw new Error('In Microsoft 365, one date of a series has to stay between the one before it and the one after it. Delete this date and make a new event instead.');
  }
  /** One date of a series that is worked out here gets a row when something about it changes. */
  private saveDate(m: Row, old: Row, values: Values): number {
    const fields = Object.keys(values).filter(k => old[k] !== values[k]); if (!fields.length) return old.id;
    this.inTurn(old, values);
    const id = this.keep(m, old, { ...values, is_meeting: this.invited(m, values), ...fields.includes('start') || fields.includes('reminder') ? this.unreminded(values) : {} });
    this.tell({ ...m, id, remote_id: null }, 'event-save', { series: m.id, day: old.day, fields });
    return id;
  }
  /** Gives a date a row of its own, with what's different about it. */
  private keep(m: Row, old: Row, set: Values): number {
    return this.insert({
      account_id: m.account_id, uid: m.uid, master_id: m.remote_id, kind: 'exception', series: m.id, day: old.day, zone: m.zone, ...this.values(old), reminded: Number(old.start <= m.reminded), snooze: m.snooze_of === old.start ? m.snooze : null, ...set,
    });
  }
  private values = (r: Row): Values => Object.fromEntries(['start', 'end', ...INHERITED].map(k => [k, r[k]]));
  /** Dates that were changed by themselves keep what they changed, and follow the series in everything else. */
  private follow(m: Row, kept: Row[], values: Values) { for (const k of kept) if (k.subject !== null) this.update(k.id, Object.fromEntries(INHERITED.filter(f => f in values && k[f] === m[f] && k[f] !== values[f]).map(f => [f, values[f]!]))); }

  private saveSeries(m: Row, old: Row, e: T.EventInput, values: Values): T.CalendarEvent {
    const day = old.kind === 'master' ? null : dayIn(m, old), before = day === null || !m.rule ? 0 : countBefore(m, day);
    const own = repeatOf(m), rest: T.Repeat = { ...own, count: own.count && Math.max(1, own.count - before) }, write = (r: T.Repeat) => ruleText(r, this.store.settings().weekStart);
    const repeat = e.repeat === undefined || e.repeat?.every === 'other' ? rest : e.repeat;
    // Written anew only when it's another one: a rule from elsewhere may say more than can be described here.
    const same = !!repeat && (repeat.every === 'other' || write(repeat) === write(rest)), rule: string | null = !repeat ? null : !same ? write(repeat) : before && own.count ? ending(m.rule, { count: rest.count! }) : m.rule;
    const at = before ? dateOn(m, day!) : m, afresh = !repeat || !at || values.start !== at.start || values.end !== at.end || values.all_day !== m.all_day || pattern(rule) !== pattern(m.rule);
    if (!m.rule && (afresh || day !== null)) throw unread();
    const zone: string = m.zone ?? localZone(), set: Values = { ...values, is_meeting: this.invited(m, values), ...repeat && repeat.every !== 'other' && afresh ? beginning(repeat, values.start as number, values.end as number, values.all_day ? null : zoneName(zone)) : {} };
    return before ? this.split(m, day!, set, rule, afresh) : this.change(m, set, rule, zone, afresh);
  }
  /** From this day on it becomes a series of its own, or a single event if it has no rule. */
  private split(m: Row, day: number, set: Values, rule: string | null, afresh: boolean): T.CalendarEvent {
    const skip = skipped(m), later = this.kept(m).filter(k => dayIn(m, k) >= day), stay = afresh || this.graph(m) ? [] : later.filter(k => k.day !== day);
    const made = this.add(m.account_id, set, null, { organizer: m.organizer, response: m.response, ...rule ? { kind: 'master', here: 1, rule, zone: m.zone ?? localZone(), skip: JSON.stringify(afresh || this.graph(m) ? [] : skip.filter(d => d > day)), reminded: Math.max(afresh || !m.here ? 0 : m.reminded, Date.now()) } : {} });
    this.follow(m, stay, set);
    for (const k of stay) this.update(k.id, { series: made });
    this.remove(later.filter(k => !stay.includes(k)));
    this.stop(m, day);
    return this.first(made);
  }
  private stop(m: Row, day: number) { this.update(m.id, { rule: ending(m.rule, { before: day }), skip: JSON.stringify(skipped(m).filter(d => d < day)) }); this.tell(m, 'event-save', { fields: ['rule'] }); }
  private change(m: Row, set: Values, rule: string | null, zone: string, afresh: boolean): T.CalendarEvent {
    const kept = this.kept(m), fields = [...Object.keys(set).filter(k => k !== 'is_meeting' && m[k] !== set[k]), ...rule !== m.rule ? ['rule'] : []], times = fields.some(f => TIMES.includes(f));
    if (fields.length) {
      this.update(m.id, {
        ...set, rule, zone, ...!rule && m.rule ? { kind: 'single', here: 0 } : times ? { here: 1 } : {}, // until a server has listed the new dates
        ...afresh ? { skip: '[]' } : {}, ...afresh || fields.includes('reminder') ? !rule && m.rule ? this.unreminded(set) : { reminded: Date.now(), snooze: null } : {},
      });
      const now = this.row('event', m.id)!, stays = kept.filter(k => !afresh && (k.kind === 'exception' ? !times || !!dateOn(now, dayIn(m, k)) : !times));
      this.remove(kept.filter(k => !stays.includes(k))); this.follow(m, stays, set);
      this.tell(m, 'event-save', { fields });
    }
    return this.getEvent(m.id)!;
  }

  /** The answer to someone else's meeting, or to one date of it. Declining takes it out. The organizer, or the server, is told elsewhere. */
  setAnswer(id: number, answer: T.Answer) {
    const r = this.event(id), m = r && this.series(r); if (!r) return;
    this.store.db.tx(() => {
      if (answer === 'declined') return void (this.graph(r) ? this.remove(r.kind === 'master' ? [...this.kept(r), r] : [r]) : this.take(r, m, 'one'));
      const set = { response: answer, show_as: answer === 'tentative' ? 'tentative' : r.show_as === 'tentative' ? 'busy' : r.show_as as string };
      if (r.id < 0) this.keep(m!, r, set); else this.update(r.id, r.kind === 'occurrence' ? { ...this.values(r), kind: 'exception', ...set } : set);
      if (r.kind === 'master') this.follow(r, this.kept(r), set);
    });
    this.store.onChange({ calendar: true });
  }

  /** The organizer called a meeting off, or one date of it. It stays to be seen until somebody takes it out. */
  callOff(id: number) {
    const r = this.event(id), m = r && this.series(r), set = { cancelled: 1, show_as: 'free' }; if (!r) return;
    if (r.id < 0) this.keep(m!, r, set); else for (const x of r.kind === 'master' ? [r, ...this.kept(r)] : [r]) this.update(x.id, set);
    if (!m && r.master_id) this.store.db.run("UPDATE events SET cancelled=1, show_as='free' WHERE account_id=? AND master_id=?", r.account_id, r.master_id);
    this.store.onChange({ calendar: true });
  }

  deleteEvent(id: number, part: T.SeriesPart = 'one') {
    const r = this.event(id), m = r && this.series(r); if (!r) return;
    this.writable(r.account_id);
    this.store.db.tx(() => { this.lost = { id, series: m, rows: this.take(r, m, part) }; });
    this.store.onChange({ calendar: true });
  }
  /** Takes out an event, one date of a series, all from there on, or a whole series. Gives the rows that are gone. */
  private take(r: Row, m: Row | null, part: T.SeriesPart): Row[] {
    if (!m && part === 'following' && r.master_id) return this.remove(this.store.db.all<Row>('SELECT * FROM events WHERE account_id=? AND master_id=? AND start>=?', r.account_id, r.master_id, r.start)); // a file listed them, without what they have in common
    const day = m && r.kind !== 'master' ? dayIn(m, r) : null; if (m && !m.rule && part === 'following') throw unread();
    if (m && (day === null || part === 'following' && !countBefore(m, day))) return this.whole(m);
    if (m && part === 'following') { this.stop(m, day!); return this.remove(this.kept(m).filter(k => dayIn(m, k) >= day!)); }
    if (r.remote_id) this.tell(r, 'event-delete', { listId: null }); else if (m) this.tell({ ...m, id: r.id, remote_id: null }, 'event-delete', { series: m.id, day });
    const rows = r.id > 0 ? this.remove([this.row('event', r.id)!]) : [];
    if (!m?.here) return rows;
    this.update(m.id, { skip: JSON.stringify([...skipped(m), day]) });
    const now = this.row('event', m.id)!;
    return this.kept(now).length || this.dates(now, -EVER, EVER, 1).length ? rows : [m, ...rows, ...this.whole(now).slice(1)]; // that was the last one
  }
  private whole(m: Row): Row[] { if (m.remote_id) this.tell(m, 'event-delete', { listId: null }); const kept = this.kept(m); this.remove([...kept, m]); return [m, ...kept]; }
  /** Puts back what was deleted last, if it was this. A server has let go of it, and is given it as something new. */
  restoreEvent(id: number): T.CalendarEvent | null {
    const was = this.lost, m = was?.series ?? null; if (!was || was.id !== id) return null;
    this.lost = null;
    const back = this.store.db.tx(() => {
      const whole = was.rows[0]?.kind === 'master', r = whole ? m! : was.rows[0] ? this.inherit(was.rows[0], m) : onDate(m!, dateOn(m!, fromDateId(id).day)!);
      if (!this.graph(r)) {
        for (const x of was.rows) this.insert(x as Values);
        if (m && !whole) this.update(m.id, { rule: m.rule, skip: m.skip });
        return id;
      }
      if (m && !whole && this.row('event', m.id)?.rule !== m.rule) { this.update(m.id, { rule: m.rule, here: 1 }); this.remove(this.kept(m).filter(k => k.kind === 'occurrence')); this.tell(m, 'event-save', { fields: ['rule'] }); return id; }
      const { id: _i, remote_id: _r, uid: _u, master_id: _m, series: _s, day: _d, ...rest } = r, made = this.insert({ ...rest, kind: whole ? 'master' : 'single', here: Number(whole), rule: whole ? r.rule : null, skip: '[]' } as Values);
      this.tell({ ...rest, id: made }, 'event-save');
      return whole ? this.first(made).id : made;
    });
    this.store.onChange({ calendar: true });
    return this.getEvent(back);
  }

  // ---- reminders ----------------------------------------------------------------------------------
  /** Events whose reminder time has come and that nobody has dealt with. Of a series, only the latest date. */
  dueReminders(now: number): T.CalendarEvent[] {
    const { db } = this.store, since = now - LOOK_BACK, known = new Map<string, Row | null>(), latest = new Map<string, Row>();
    const rows = db.all<Row>(`${FROM} AND ${OWN} AND e.kind<>'master' AND e.reminded=0 AND e.start>? AND e.start<?`, since, now + 29 * DAY).map(r => this.inherit(r, this.series(r, known)));
    for (const m of db.all<Row>(`${FROM} AND ${OWN} AND e.here=1 AND e.reminder IS NOT NULL AND e.start<?`, now + 29 * DAY)) { const d = this.dates(m, since, now + m.reminder * MIN + 1).at(-1); if (d && d.start > m.reminded) rows.push({ ...d, snooze: m.snooze_of === d.start ? m.snooze : null }); }
    for (const r of rows) if (r.reminder !== null && !r.cancelled && r.response !== 'declined' && r.start - r.reminder * MIN <= now) {
      const m = this.series(r, known), key = m ? `${m.id}` : r.master_id ? `${r.account_id} ${r.master_id}` : `one ${r.id}`, have = latest.get(key); if (!have || have.start < r.start) latest.set(key, r);
    }
    return this.show([...latest.values()].filter(r => !r.snooze || r.snooze <= now).sort((a, b) => a.start - b.start));
  }
  /** For the list of everything there is to be reminded of. */
  readonly reminders: ReminderSource = {
    kind: 'event', set: (id, until) => this.remind(id, until),
    due: now => this.dueReminders(now).map(({ id, subject, location, start, end, allDay }) => ({ id, subject, location, start, end, allDay })),
  };
  /** Come back to a reminder later, or with null, never. Never goes for earlier dates of a series as well. */
  remind(id: number, until: number | null) {
    const r = this.event(id), m = r && this.series(r); if (!r) return;
    this.store.db.tx(() => {
      if (until !== null) return r.id > 0 ? this.update(r.id, { snooze: until }) : this.update(m!.id, { snooze: until, snooze_of: r.start });
      if (r.id > 0) this.update(r.id, { reminded: 1, snooze: null });
      if (m?.here) this.update(m.id, { reminded: Math.max(m.reminded, r.start), snooze: null });
      const others = m ? this.kept(m) : r.master_id ? this.store.db.all<Row>('SELECT * FROM events WHERE account_id=? AND master_id=? AND reminded=0', r.account_id, r.master_id) : [];
      for (const k of others) if (!k.reminded && k.start <= r.start) this.update(k.id, { reminded: 1, snooze: null });
    });
  }
}
