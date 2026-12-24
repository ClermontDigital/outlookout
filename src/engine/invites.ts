import type { Address, Answer, InviteInfo, InviteState } from '../shared/types.ts';
import { buildReply, escapeText, expand, readEvents, readInvite, type IcsEvent } from './ics.ts';
import { buildMail, esc, newMessageId, summarize, type Parsed } from './mime.ts';
import { dateId, dateOn, dayOf } from './repeat.ts';
import { eventRow, insertEvent, over, updateEvent, type Values } from './store/calendar.ts';
import type { Param, Row } from './store/db.ts';
import type { MailStore, MessageRec } from './store/mailstore.ts';
import type { Pim } from './store/pim.ts';
import { localZone } from './timezones.ts';

const DAY = 86_400_000, YEARS_AHEAD = 2, WORD = { accepted: 'Accepted', tentative: 'Tentative', declined: 'Declined' };
/** One edition of a meeting, or of one date of it: date is then its original start, and otherwise 0. */
interface Edition { date: number; sequence: number; stamp: number; cancelled: boolean; event: IcsEvent }
export interface Invitation { info: InviteInfo; uid: string; organizer: string; ics: string; main: Edition; all: Edition[]; /** Written by the one who called the meeting. */ sound: boolean }

/** Exchange wraps the ids of other systems, and writes the date of a single occurrence into its own. */
export function meetingId(uid: string): string {
  if (!/^040000008200E00074C5B7101A82E008/i.test(uid)) return uid;
  const b = Buffer.from(uid, 'hex'), at = b.indexOf('vCal-Uid'); if (at > 0) return b.toString('utf8', at + 12).replace(/\0.*$/s, '');
  return `${uid.slice(0, 32)}00000000${uid.slice(40)}`.toUpperCase();
}
const newer = (a: { sequence: number; stamp: number }, b: { sequence: number; stamp: number }) => a.sequence > b.sequence || (a.sequence === b.sequence && a.stamp > b.stamp);

/** Meeting invitations: which edition is the latest, what was answered, and the one entry in the calendar for each meeting. */
export class Invites {
  private store: MailStore;
  private pim: Pim;
  constructor(store: MailStore, pim: Pim) { this.store = store; this.pim = pim; }

  /** What a message says about a meeting. null if it isn't about one, or only answers it. */
  read(p: Parsed): Invitation | null {
    const info = p.calendar ? readInvite(p.calendar) : null; if (!info || !p.calendar || info.method === 'REPLY') return null;
    const { events } = readEvents(p.calendar), first = events.find(e => e.replaces === null) ?? events[0]!, organizer = info.organizer.toLowerCase();
    const all = events.filter(e => e.uid === first.uid).map(event => ({ date: event.replaces ?? 0, sequence: event.sequence, stamp: event.stamp || p.date || 0, cancelled: event.cancelled || info.method === 'CANCEL', event }));
    return { info, uid: meetingId(first.uid) || `no-id ${first.start} ${first.subject}`.slice(0, 200), organizer, ics: p.calendar, all, main: all.find(e => e.event === first)!, sound: [p.from, ...p.replyTo].some(a => a.address.toLowerCase() === organizer) };
  }
  private seen(account: string, i: { uid: string; organizer: string }, date: number): Row | undefined { return this.store.db.get<Row>('SELECT * FROM invites WHERE account_id=? AND uid=? AND organizer=? AND date=?', account, i.uid, i.organizer, date); }
  private note(account: string, i: { uid: string; organizer: string }, e: Omit<Edition, 'event'>, answer: Answer | null) {
    this.store.db.run('INSERT INTO invites(account_id,uid,organizer,date,sequence,stamp,cancelled,answer) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET sequence=excluded.sequence, stamp=excluded.stamp, cancelled=excluded.cancelled, answer=excluded.answer', account, i.uid, i.organizer, e.date, e.sequence, e.stamp, Number(e.cancelled), answer);
  }
  /** The meeting in the calendar: a single event or a series. */
  private entry(account: string, i: { uid: string; organizer: string }): Row | null {
    const own = (r: Row) => !r.organizer || !i.organizer || r.organizer.toLowerCase() === i.organizer || this.store.account(account).kind === 'graph', kinds = "kind IN ('single','master') AND day IS NULL";
    return this.store.db.all<Row>(`SELECT * FROM events WHERE account_id=? AND uid=? AND ${kinds}`, account, i.uid).find(own)
      ?? this.store.db.all<Row>(`SELECT * FROM events WHERE account_id=? AND uid LIKE '040000008200E0%' AND ${kinds}`, account).find(r => meetingId(r.uid) === i.uid && own(r)) ?? null;
  }
  /** The id of what a message is about in the calendar. */
  private find(account: string, i: Invitation): number | null {
    const { db } = this.store, m = this.entry(account, i), { date, event } = i.main, one = (where: string, ...p: Param[]) => db.get<Row>(`SELECT id FROM events WHERE account_id=? AND ${where} LIMIT 1`, account, ...p)?.id as number | undefined ?? null;
    if (date && m?.kind === 'master') { const id = dateId(m.id, dayOf(m, date)); return this.pim.event(id) ? id : null; }
    if (date) return one("uid=? AND (day=? OR (kind='occurrence' AND start=?))", i.uid, Math.floor(date / DAY), date);
    return m?.id ?? one("master_id=? AND kind='occurrence' ORDER BY start", i.uid)
      // Earlier versions didn't write down which meeting it was.
      ?? one("uid IS NULL AND remote_id IS NULL AND kind='single' AND subject=? AND start=? AND end=?", event.subject, event.start, event.end);
  }

  /** Mail about a meeting has come. If it's the latest word on something in the calendar, the entry follows. */
  arrived(m: MessageRec, i: Invitation) {
    const { db } = this.store, a = this.store.account(m.accountId), role = this.store.folder(m.folderId).role; if (!i.sound || /^(junk|sent|drafts|outbox)$/.test(role ?? '')) return;
    let changed = false;
    db.tx(() => {
      const fresh = i.all.filter(e => { const had = this.seen(a.id, i, e.date), whole = e.date ? this.seen(a.id, i, 0) : null; return (!had || newer(e, had as Edition) || (e.cancelled && !had.cancelled && e.sequence >= had.sequence)) && !(whole && whole.sequence > e.sequence); });
      if (!fresh.length) return;
      const id = a.kind === 'graph' ? null : this.find(a.id, i), was = id === null ? null : this.pim.event(id), upToDate = fresh.includes(i.main);
      let asks = false; // a new time has to be answered again
      if (was && id !== null && upToDate) {
        changed = true; const e = i.main.event;
        if (i.main.cancelled) this.pim.callOff(id);
        else { asks = was.start !== e.start || was.end !== e.end || (!i.main.date && (was.rule ?? null) !== (e.recurring ? e.ruleText : null)); this.save(a.id, i, asks ? null : was.response as Answer | null, id); }
      }
      for (const e of fresh) this.note(a.id, i, e, asks && e === i.main ? null : this.seen(a.id, i, e.date)?.answer as Answer ?? null);
    });
    if (changed) this.store.onChange({ calendar: true });
  }

  state(m: MessageRec, i: Invitation): InviteState {
    const account = m.accountId, own = this.seen(account, i, i.main.date), whole = i.main.date ? this.seen(account, i, 0) : undefined, eventId = this.find(account, i), entry = eventId === null ? null : this.pim.event(eventId);
    const later = [own, whole].filter(r => r && (r.sequence > i.main.sequence || (r.cancelled && !i.main.cancelled && r.sequence >= i.main.sequence)));
    const said = entry?.response as InviteState['answer'] | 'none' | undefined;
    return { answer: said && said !== 'none' ? said : said === 'none' ? null : own?.answer ?? whole?.answer ?? null, eventId, since: later.some(r => r!.cancelled) ? 'cancelled' : later.length ? 'changed' : null };
  }

  /** Puts an invitation in the calendar, or brings its entry up to date. What the person set for themselves stays. */
  private save(account: string, i: Invitation, answer: Answer | null, had: number | null): number {
    const { db } = this.store, e = i.main.event, old = had === null ? null : this.pim.event(had), now = Date.now();
    const said = (x: IcsEvent): Values => ({
      ...eventRow({ ...x, category: old?.category ?? '', reminderMinutes: old ? old.reminder : x.allDay ? 1080 : 15, showAs: answer === 'accepted' ? x.showAs === 'tentative' ? 'busy' : x.showAs : 'tentative' }), uid: i.uid, organizer: x.organizer?.address ?? '', is_meeting: 1, response: answer ?? 'none', cancelled: 0,
    });
    const set = said(e), fresh = (v: Row | null, x: IcsEvent): Values => v && v.start === x.start && v.reminder === set.reminder ? {} : { reminded: Number(over(x, now)), snooze: null };
    if (i.main.date) { // one date of a series
      const m = this.entry(account, i);
      if (m?.kind === 'master') return this.saveDate(m, i.main, said);
      const values = { ...set, ...fresh(old, e), day: Math.floor(i.main.date / DAY) };
      if (old) { updateEvent(db, old.id, values); return old.id; }
      return insertEvent(db, { account_id: account, ...values });
    }
    const zone = e.allDay ? localZone() : e.clock(), rule = e.recurring && zone ? e.ruleText : null, listed = e.recurring && !rule ? expand(e, -1e15, now + YEARS_AHEAD * 365 * DAY, 1000) : [];
    if (listed.length > 1) { // in a way that can't be kept as a rule
      db.run('DELETE FROM events WHERE account_id=? AND (uid=? OR id=?)', account, i.uid, old?.id ?? 0);
      return Math.min(...listed.map(({ start, end }) => insertEvent(db, { account_id: account, ...set, start, end, kind: 'occurrence', master_id: i.uid, reminded: Number(over({ start, end }, now)) })));
    }
    const same = !!old && old.start === e.start && old.end === e.end && old.rule === rule && old.zone === zone, series: Values = rule ? { kind: 'master', here: 1, rule, zone } : { kind: 'single', here: 0, rule: null, zone: null, skip: '[]' };
    if (old?.kind === 'occurrence') db.run('DELETE FROM events WHERE account_id=? AND uid=? AND id<>?', account, i.uid, old.id);
    const values = { ...set, ...series, master_id: null, ...same ? {} : { ...rule ? { reminded: now, snooze: null } : fresh(old, e) } }, id = old ? old.id as number : insertEvent(db, { account_id: account, ...values });
    if (old) updateEvent(db, id, values);
    if (!rule) { db.run('DELETE FROM events WHERE series=?', id); return id; }
    const m = this.pim.row('event', id)!, days = [...e.skipDays ?? [], ...[...e.skip ?? []].map(t => dayOf(m, t))];
    if (!same) db.run('DELETE FROM events WHERE series=?', id);
    else db.run("UPDATE events SET response=?1, show_as=CASE WHEN ?1='accepted' THEN CASE show_as WHEN 'tentative' THEN 'busy' ELSE show_as END ELSE 'tentative' END WHERE series=?2", answer ?? 'none', id);
    updateEvent(db, id, { skip: JSON.stringify([...new Set([...same ? JSON.parse(m.skip) as number[] : [], ...days])]) });
    for (const wall of e.extra ?? []) { const start = e.zone(wall), day = Math.floor(wall / DAY); if (!dateOn(m, day) && !db.get('SELECT 1 FROM events WHERE series=? AND day=?', id, day)) insertEvent(db, { account_id: account, ...set, start, end: e.zone(wall + e.length), kind: 'exception', series: id, day, zone, reminded: Number(over({ start, end: start + e.length }, now)) }); }
    for (const x of i.all) if (x.date) this.saveDate(this.pim.row('event', id)!, x, said);
    return id;
  }
  private saveDate(m: Row, x: Edition, said: (e: IcsEvent) => Values): number {
    const { db } = this.store, day = dayOf(m, x.date), row = db.get<Row>('SELECT * FROM events WHERE series=? AND day=?', m.id, day);
    if (x.cancelled) { if (row) db.run('DELETE FROM events WHERE id=?', row.id); updateEvent(db, m.id, { skip: JSON.stringify([...new Set([...JSON.parse(m.skip) as number[], day])]) }); return m.id; }
    const set: Values = { ...said(x.event), kind: 'exception', series: m.id, day, zone: m.zone, reminded: Number(over(x.event)) };
    if (row) updateEvent(db, row.id, set); else insertEvent(db, { account_id: m.account_id, ...set });
    return dateId(m.id, day);
  }

  /** False if this was the answer already, so that nobody hears it twice. */
  async answer(m: MessageRec, i: Invitation, answer: Answer): Promise<boolean> {
    const { store, pim } = this, a = store.account(m.accountId), { db } = store, now = this.state(m, i);
    if (now.since === 'cancelled' || i.main.cancelled) throw new Error('This meeting has been called off, so there is nothing to answer.');
    if (now.since === 'changed') throw new Error('A later message changed this meeting. Answer that one instead.');
    pim.writable(a.id);
    const again = now.answer === answer, had = this.seen(a.id, i, i.main.date), latest = had && !newer(i.main, had as Edition) ? had as Edition : i.main, row = now.eventId === null ? null : pim.event(now.eventId);
    db.tx(() => {
      if (a.kind === 'graph') { if (now.eventId !== null && !again) pim.setAnswer(now.eventId, answer); }
      else if (answer === 'declined') { if (now.eventId !== null) pim.setAnswer(now.eventId, answer); }
      // With a later edition of it in the calendar already, only the answer is new.
      else if (row && had && newer(had as Edition, i.main)) pim.setAnswer(now.eventId!, answer);
      else if (!again || !row) this.save(a.id, i, answer, now.eventId);
      this.note(a.id, i, { date: i.main.date, sequence: latest.sequence, stamp: latest.stamp, cancelled: false }, answer);
      if (a.kind === 'graph' && !again) store.queue(a.id, 'event-respond', null, i.main.date ? null : row?.remote_id ?? null, { id: row?.id ?? null, uid: i.uid, response: answer, messageId: m.id, one: !!i.main.date });
    });
    store.onChange({ calendar: true });
    if (again) return false;
    if (a.kind === 'imap' && i.organizer) await this.send(a, i.info.organizer, answer, i.info.subject, buildReply(i.ics, { name: a.name, address: a.email }, answer));
    store.setAnswered(m.id, 'answered');
    return true;
  }
  /** An answer given in the calendar. */
  async answerEvent(id: number, answer: Answer) {
    const { store, pim } = this, r = pim.event(id); if (!r) throw new Error('That event no longer exists.');
    if (r.response === null) throw new Error('You called this meeting yourself, so there is nobody to answer.');
    if (r.cancelled) throw new Error('This meeting has been called off, so there is nothing to answer.');
    pim.writable(r.account_id);
    const a = store.account(r.account_id), series = pim.getEvent(id)!.seriesId, m = series && r.kind !== 'master' ? pim.row('event', series) : null, i = { uid: meetingId(r.uid ?? m?.uid ?? ''), organizer: String(r.organizer).toLowerCase() };
    const date = m ? (m.rule ? dateOn(m, r.day ?? dayOf(m, r.start))?.start : null) ?? r.start as number : 0, had = i.uid ? this.seen(a.id, i, date) ?? this.seen(a.id, i, 0) : undefined;
    if (a.kind === 'graph' && !r.remote_id) throw new Error('This meeting is still on its way to Microsoft 365. Try again in a moment.');
    store.db.tx(() => {
      pim.setAnswer(id, answer);
      if (i.uid) this.note(a.id, i, { date, sequence: had?.sequence ?? 0, stamp: had?.stamp ?? 0, cancelled: false }, answer);
      if (a.kind === 'graph') store.queue(a.id, 'event-respond', null, r.remote_id, { id: r.id, uid: r.uid, response: answer });
    });
    if (a.kind !== 'imap' || !r.organizer || !i.uid) return;
    const at = (t: number) => new Date(t).toISOString().replace(/[-:]|\.\d+/g, ''), day = (t: number) => { const d = new Date(t); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; }, when = (name: string, t: number) => r.all_day ? `${name};VALUE=DATE:${day(t)}` : `${name}:${at(t)}`;
    const ics = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', `UID:${i.uid}`, `SEQUENCE:${had?.sequence ?? 0}`, ...date ? [when('RECURRENCE-ID', date)] : [], when('DTSTART', r.start), when('DTEND', r.end), `ORGANIZER:mailto:${r.organizer}`, `SUMMARY:${escapeText(r.subject)}`, ...r.location ? [`LOCATION:${escapeText(r.location)}`] : [], 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    await this.send(a, r.organizer, answer, r.subject, buildReply(ics, { name: a.name, address: a.email }, answer));
  }
  private async send(a: { id: string; name: string; email: string }, organizer: string, answer: Answer, subject: string, ics: string) {
    const { store } = this, me: Address = { name: a.name, address: a.email }, said = `${WORD[answer]}: ${subject}`;
    const raw = await buildMail({ from: me, to: [{ name: '', address: organizer }], cc: [], bcc: [], subject: said, html: `<p>${esc(said)}</p>`, importance: 1, readReceipt: false, messageId: newMessageId(a.email), files: [{ name: 'invite.ics', mime: 'text/calendar; method=REPLY; charset=utf-8', data: Buffer.from(ics) }] });
    const out = store.role(a.id, 'outbox'), s = await summarize(raw), id = store.insert(a.id, out.id, { ...s, isRead: true, flag: 0, received: Date.now() });
    store.saveBodies([{ id, raw }]);
    store.db.run('INSERT INTO outbox(message_id,account_id,state,send_after,envelope) VALUES(?,?,?,?,?)', id, a.id, 'queued', Date.now(), JSON.stringify({ from: a.email, to: [organizer], mode: 'new', sourceId: null }));
    store.onChange({ messages: [out.id], folders: true });
  }
}
