import type * as T from '../../shared/types.ts';
import { htmlToText, esc } from '../mime.ts';
import { MailError, type Context } from '../provider.ts';
import type { Row } from '../store/db.ts';
import type { Op } from '../store/mailstore.ts';
import { dayOf as dayIn } from '../repeat.ts';
import { Pim, type RemoteContact, type RemoteEvent, type RemoteTask } from '../store/pim.ts';
import { GraphError, toError, type GraphHttp } from './graph-http.ts';
import { importanceName } from './graph-mime.ts';
import { dayMeant, onClock, recurrenceOf, ruleFrom, zoneOf } from './graph-repeat.ts';

const DAY = 86_400_000, PAGE = 'odata.maxpagesize=100';
const UTC = 'outlook.timezone="UTC"', TEXT = 'outlook.body-content-type="text"', EVENT = `${UTC}, ${TEXT}`;
const CONTACT_FIELDS = '$select=displayName,companyName,jobTitle,emailAddresses,businessPhones,homePhones,mobilePhone,businessAddress,homeAddress,otherAddress,personalNotes';
/** Marks what we create, so an interrupted try can be found again. */
const TAG = 'String {5d2c6d0e-0c0b-4f55-9d0c-6c1f0b8f4a11} Name OutlookoutId';
/** What we may do with the calendar of a shared mailbox. */
export const CAN = 'calendar-can';
const enc = encodeURIComponent;
const missing = (e: unknown) => e instanceof MailError && e.kind === 'gone';
const lostPlace = (e: unknown) => e instanceof GraphError && (e.status === 410 || /syncState|resync/i.test(e.code));

const moment = (d: any) => Date.parse(`${String(d?.dateTime ?? '').slice(0, 23).replace(/Z$/, '')}Z`) || 0;
const midnight = (y: number, m: number, d: number) => new Date(y, m, d).getTime();
/**
 * All-day events and due dates are days. Servers give them as midnight somewhere; find the day meant and return its start here.
 * Midnight comes up to 14 hours early in the east and 10 hours late in Hawaii, so what is later than ten in the morning, UTC, is the next day.
 */
export function dayOf(d: any): number {
  const t = moment(d), l = new Date(t), u = new Date(t);
  if (!t || (l.getHours() === 0 && l.getMinutes() === 0)) return t;
  if (t % DAY === 0) return midnight(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate());
  const n = new Date(t + 14 * 3_600_000 - 1);
  return midnight(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate());
}
const two = (n: number) => String(n).padStart(2, '0');
const dateOf = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T00:00:00`; };
const textOf = (b: any) => !b?.content ? '' : /html/i.test(b.contentType) ? htmlToText(b.content) : String(b.content).replace(/\r\n/g, '\n').trim();
const SHOW: Record<string, T.CalendarEvent['showAs']> = { free: 'free', tentative: 'tentative', busy: 'busy', oof: 'oof', workingElsewhere: 'elsewhere' };
const SAID: Record<string, T.Attendee['response']> = { accepted: 'accepted', tentativelyAccepted: 'tentative', declined: 'declined', organizer: 'organizer' };
const ANSWERS: Record<string, T.Answer> = { accepted: 'accepted', tentativelyAccepted: 'tentative', declined: 'declined' };
const KIND: Record<string, RemoteEvent['kind']> = { singleInstance: 'single', occurrence: 'occurrence', exception: 'exception', seriesMaster: 'master' };

export function toEvent(e: any): RemoteEvent {
  const attendees: T.Attendee[] = (e.attendees ?? []).map((a: any) => ({ name: a.emailAddress?.name ?? '', address: a.emailAddress?.address ?? '', response: SAID[a.status?.response] ?? 'none' }));
  return {
    remoteId: e.id, uid: e.iCalUId ?? null, masterId: e.seriesMasterId ?? null, kind: KIND[e.type] ?? 'single', subject: 'subject' in e ? e.subject ?? '' : null, location: e.location?.displayName ?? '',
    notes: textOf(e.body) || (e.bodyPreview ?? ''), start: e.isAllDay ? dayOf(e.start) : moment(e.start), end: e.isAllDay ? dayOf(e.end) : moment(e.end), allDay: e.isAllDay === true, showAs: SHOW[e.showAs] ?? 'busy',
    category: e.categories?.[0] ?? '', reminderMinutes: e.isReminderOn ? e.reminderMinutesBeforeStart ?? 15 : null, attendees, organizer: e.organizer?.emailAddress?.address || e.organizer?.emailAddress?.name || '', isMeeting: attendees.length > 0 || e.isOrganizer === false,
    response: e.isOrganizer === false ? ANSWERS[e.responseStatus?.response] ?? 'none' : null, cancelled: e.isCancelled === true, rule: e.recurrence ? ruleFrom(e.recurrence) : null, zone: zoneOf(e), day: e.type === 'occurrence' || e.type === 'exception' ? dayMeant(e) : null,
  };
}
const addressOf = (a: any) => a ? [a.street, [a.city, a.state, a.postalCode].filter(Boolean).join(' '), a.countryOrRegion].filter(Boolean).join('\n') : '';
export function toContact(c: any): RemoteContact {
  const phones = (list: any, label: string) => (list ?? []).filter(Boolean).map((number: string) => ({ label, number }));
  return {
    remoteId: c.id, name: c.displayName ?? c.emailAddresses?.[0]?.address ?? '', company: c.companyName ?? '', title: c.jobTitle ?? '', emails: (c.emailAddresses ?? []).map((e: any) => e.address).filter(Boolean),
    phones: [...phones(c.businessPhones, 'Business'), ...phones([c.mobilePhone], 'Mobile'), ...phones(c.homePhones, 'Home')], address: addressOf(c.businessAddress) || addressOf(c.homeAddress) || addressOf(c.otherAddress), notes: c.personalNotes ?? '',
  };
}
export const toTask = (t: any, listId: string): RemoteTask => ({ remoteId: t.id, listId, subject: t.title ?? '', notes: textOf(t.body), due: t.dueDateTime ? dayOf(t.dueDateTime) : null, done: t.status === 'completed', importance: t.importance === 'high' ? 2 : t.importance === 'low' ? 0 : 1 });

/** Calendar, contacts and To Do for one Microsoft 365 account. */
export class GraphPim {
  private ctx: Context;
  private http: GraphHttp;
  private pim: Pim;
  private zone: string | null = null;
  private series = new Map<string, string>();
  private turnedAway = false;
  constructor(ctx: Context, http: GraphHttp) { this.ctx = ctx; this.http = http; this.pim = new Pim(ctx.store); }
  private get id() { return this.ctx.accountId; }
  private read<T>(key: string, none: T): T { const v = this.ctx.store.kv(`graph:${this.id}:${key}`); return v ? JSON.parse(v) as T : none; }
  private write(key: string, v: unknown) { this.ctx.store.setKv(`graph:${this.id}:${key}`, v === null ? null : JSON.stringify(v)); }

  /** Each part stands alone: an account without To Do, say, still has a calendar. */
  async sync() {
    if (this.http.mailbox) return this.shared();
    for (const part of [() => this.calendar(), () => this.contacts(), () => this.tasks()]) {
      try { await part(); }
      catch (e) { if (!(e instanceof MailError) || !['rejected', 'gone'].includes(e.kind)) throw e; console.error('calendar, contacts or tasks not available', e.message, e.cause ?? ''); }
    }
  }
  /** Of a shared mailbox there is at most a calendar. Not everybody may see it, or write in it, and that is nothing to worry anyone about. */
  private async shared() {
    let can: 'write' | 'read' | null = null;
    try { can = (await this.http.get('/me/calendar?$select=canEdit')).canEdit === false ? 'read' : 'write'; await this.calendar(); }
    catch (e) {
      if (!(e instanceof MailError) || !['rejected', 'gone'].includes(e.kind)) throw e;
      // One bad moment at Microsoft's end is no reason to take away a calendar that people are looking at. Refused in the next round too, it's true.
      if (!this.turnedAway && this.read(CAN, null)) { this.turnedAway = true; return; }
      can = null; this.write('calendar', null); this.pim.keepOnly('event', this.id, new Set());
    }
    if (can) this.turnedAway = false;
    if (can === this.read(CAN, null)) return;
    this.write(CAN, can); this.ctx.store.onChange({ accounts: true, calendar: true });
  }
  /** One round of changes. Returns where to start next time. seen: this is a full read, so collect every id. */
  private async round(url: string, prefer: string, page: (items: any[], gone: string[]) => unknown, seen?: Set<string>): Promise<string> {
    const here = new Set<string>(); // what one list no longer has may be in another
    for (let next = url; ;) {
      await this.ctx.breathe();
      const r = await this.http.get(next, { prefer }), gone: string[] = [], items: any[] = [];
      for (const x of r.value) { if (x['@removed']) { gone.push(x.id); here.delete(x.id); } else { items.push(x); here.add(x.id); } }
      await page(items, gone);
      if (r['@odata.deltaLink']) { for (const i of here) seen?.add(i); return r['@odata.deltaLink']; }
      if (!r['@odata.nextLink']) throw new GraphError('retry', 'Microsoft 365 is busy. Trying again shortly.', { code: 'noDeltaLink' });
      next = r['@odata.nextLink'];
    }
  }

  // ---- calendar -------------------------------------------------------------------------------------
  private async calendar() {
    let at = this.read<{ link: string; made: number; since?: number } | null>('calendar', null);
    // Microsoft doesn't say whether changes in somebody else's calendar can be asked for, and some have been turned away at the second time of asking. Then all of it is read each time.
    const refused = (e: unknown) => this.http.mailbox !== null && e instanceof GraphError && e.kind === 'rejected' && e.status === 403;
    let since = at?.link === '' && Date.now() - (at.since ?? 0) < 30 * DAY ? at.since! : 0;
    // The window is fixed when we first ask, so move it along every month.
    if (at && Date.now() - at.made > 30 * DAY) at = null;
    const page = async (items: any[], gone: string[]) => {
      const events = items.filter(e => e.start && e.end).map(toEvent);
      await this.knowSeries(events);
      if (events.length) this.pim.putEvents(this.id, events);
      if (gone.length) await this.lost(gone);
    };
    if (at?.link) {
      try { this.write('calendar', { ...at, link: await this.round(at.link, `${EVENT}, ${PAGE}`, page) }); return; }
      catch (e) { if (refused(e)) since = Date.now(); else if (!lostPlace(e)) throw e; }
    }
    const now = Date.now(), seen = new Set<string>(), [from, to] = this.window(now).map(t => enc(new Date(t).toISOString()));
    const span = `startDateTime=${from}&endDateTime=${to}`;
    let link = ''; this.series.clear();
    if (!since) try { link = await this.round(`/me/calendarView/delta?${span}`, `${EVENT}, ${PAGE}`, page, seen); } catch (e) { if (!refused(e)) throw e; since = now; }
    if (since) { const all = await this.whole(span); await page(all, []); for (const e of all) seen.add(e.id); }
    for (const canonical of this.series.values()) seen.add(canonical);
    this.pim.keepOnly('event', this.id, seen);
    this.write('calendar', { link, made: now, ...(since ? { since } : {}) });
  }
  /** Everything between two moments, told as the list of changes tells it: a series first, and of its ordinary dates only when they are. */
  private async whole(span: string): Promise<any[]> {
    const all = await this.http.all(`/me/calendarView?${span}&$top=100`, EVENT), ids = [...new Set(all.map(e => e.seriesMasterId as string | null).filter(i => i !== null && i !== undefined))];
    const series = (await this.http.batch(ids.map(i => ({ method: 'GET', url: `/me/events/${enc(i)}`, prefer: EVENT })))).flatMap(r => { if (r.status === 200) return [r.body]; if (r.status === 404) return []; throw toError(r); });
    return [...series, ...all.map(e => { if (e.type !== 'occurrence') return e; const { subject: _, ...bare } = e; return bare; })];
  }
  /** Bare occurrences need their series, which the calendar view may not include, or may know by another id. */
  private async knowSeries(events: RemoteEvent[]) {
    const here = new Set(events.filter(e => e.kind === 'master').map(e => e.remoteId)), { db } = this.ctx.store;
    for (const e of events) {
      if (!e.masterId || here.has(e.masterId) || e.subject !== null) continue;
      const known = this.series.get(e.masterId) ?? (db.get('SELECT 1 FROM events WHERE account_id=? AND remote_id=?', this.id, e.masterId) ? e.masterId : null);
      if (known) { this.series.set(e.masterId, known); e.masterId = known; continue; }
      try { const m = toEvent(await this.http.get(`/me/events/${enc(e.masterId)}`, { prefer: EVENT })); this.pim.putEvents(this.id, [{ ...m, kind: 'master' }]); this.series.set(e.masterId, m.remoteId); e.masterId = m.remoteId; }
      catch (x) { if (!missing(x)) throw x; }
    }
    // Only the series says whether they are whole days.
    const days = new Map<string, boolean>(events.filter(e => e.kind === 'master').map(e => [e.remoteId, e.allDay])), start = (t: number) => dayOf({ dateTime: new Date(t).toISOString() });
    for (const e of events) if (e.masterId && e.subject === null) {
      if (!days.has(e.masterId)) days.set(e.masterId, !!db.get<Row>('SELECT all_day d FROM events WHERE account_id=? AND remote_id=?', this.id, e.masterId)?.d);
      if (days.get(e.masterId)) { e.start = start(e.start); e.end = start(e.end); }
    }
  }
  /** Removed can mean deleted, or merely changed outside our window. For a series that difference matters. */
  private async lost(ids: string[]) {
    const { db } = this.ctx.store, gone: string[] = [];
    for (const id of ids) {
      if (db.get("SELECT 1 FROM events WHERE account_id=? AND remote_id=? AND kind='master'", this.id, id)) {
        try { this.pim.putEvents(this.id, [toEvent(await this.http.get(`/me/events/${enc(id)}`, { prefer: EVENT }))]); continue; } catch (e) { if (!missing(e)) throw e; }
      }
      gone.push(id);
    }
    this.pim.drop('event', this.id, gone);
  }

  // ---- contacts and tasks ---------------------------------------------------------------------------
  /** Several lists, each with its own place. Losing one means reading them all again, so that what's gone can be told from what moved. */
  private async lists(key: string, ids: string[], round: (id: string, link: string | undefined, seen?: Set<string>) => Promise<string>, done: (seen: Set<string>) => void) {
    const links = this.read<Record<string, string>>(key, {});
    if (ids.every(i => links[i]) && Object.keys(links).length === ids.length) {
      try { for (const i of ids) { links[i] = await round(i, links[i]); this.write(key, links); } return; } catch (e) { if (!lostPlace(e) && !missing(e)) throw e; }
    }
    const seen = new Set<string>(), fresh: Record<string, string> = {};
    for (const i of ids) try { fresh[i] = await round(i, undefined, seen); } catch (e) { if (!missing(e)) throw e; }
    done(seen); this.write(key, fresh);
  }
  /** Each of these as it is now. null: it isn't there any more. undefined: it can't be had. */
  private async each(urls: string[]): Promise<any[]> {
    return (await this.http.batch(urls.map(url => ({ method: 'GET', url })))).map(r => { if (r.status === 200) return r.body; if (r.status === 404) return null; const e = toError(r); if (e.kind !== 'rejected') throw e; return undefined; });
  }
  private async contacts() {
    // The main folder isn't in the list of folders, so ask for it by name, or failing that by what's in it.
    let main = this.read<string | null>('contact-folder', null);
    if (!main) {
      main = await this.http.get('/me/contactFolders/contacts?$select=id').then(r => r.id as string, e => { if ((e as MailError).kind === 'gone' || (e as MailError).kind === 'rejected') return null; throw e; })
        ?? (await this.http.get('/me/contacts?$top=1&$select=parentFolderId')).value[0]?.parentFolderId ?? null;
      if (main) this.write('contact-folder', main);
    }
    const ids = [...new Set([...(main ? [main] : []), ...(await this.http.all('/me/contactFolders?$top=100&$select=id')).map(f => f.id as string)])];
    await this.lists('contacts', ids, (id, link, seen) => this.round(link ?? `/me/contactFolders/${enc(id)}/contacts/delta?${CONTACT_FIELDS}`, PAGE, async (items, gone) => {
      // A change may mention only the fields that changed.
      const whole = items.filter(c => 'displayName' in c && 'emailAddresses' in c), part = items.filter(c => !whole.includes(c));
      // Removed from this folder can also mean moved to another one, which may have told us so before.
      const now = await this.each([...part.map(c => c.id), ...gone].map(i => `/me/contacts/${enc(i)}?${CONTACT_FIELDS}`));
      this.pim.putContacts(this.id, [...whole, ...now.filter(Boolean)].map(toContact)); this.pim.drop('contact', this.id, gone.filter((_, i) => now[part.length + i] === null));
    }, seen), seen => this.pim.keepOnly('contact', this.id, seen));
  }
  private async tasks() {
    // Flagged mail is shown from the messages themselves.
    const lists = (await this.http.all('/me/todo/lists')).filter(l => l.wellknownListName !== 'flaggedEmails');
    const main = lists.find(l => l.wellknownListName === 'defaultList') ?? lists[0];
    if (main) this.write('task-list', main.id);
    await this.lists('tasks', lists.map(l => l.id), (id, link, seen) => this.round(link ?? `/me/todo/lists/${enc(id)}/tasks/delta`, `${UTC}, ${PAGE}`, async (items, gone) => {
      const whole = items.filter(t => 'title' in t && 'status' in t), part = items.filter(t => !whole.includes(t));
      const now = await this.each(part.map(t => `/me/todo/lists/${enc(id)}/tasks/${enc(t.id)}`)), { db } = this.ctx.store;
      this.pim.putTasks(this.id, [...whole, ...now.filter(Boolean)].map(t => toTask(t, id)));
      this.pim.drop('task', this.id, gone.filter(g => db.get('SELECT 1 FROM tasks WHERE account_id=? AND remote_id=? AND list_id=?', this.id, g, id))); // not if it is in another list by now
    }, seen), seen => this.pim.keepOnly('task', this.id, seen));
  }

  // ---- changes made here ------------------------------------------------------------------------------
  /** Whole days are sent in the mailbox's own time zone, or Outlook shows them running from mid-morning to mid-morning. Nobody but its owner may ask for that, so for a shared one it is the person's. */
  async mailboxZone(): Promise<string> {
    return this.zone ??= await this.http.get('/me/mailboxSettings/timeZone', { own: true }).then(r => r.value as string || 'UTC', e => { if (e instanceof MailError && ['rejected', 'gone'].includes(e.kind)) return 'UTC'; throw e; });
  }
  async execute(op: Op) {
    try { await this.perform(op); }
    catch (e) {
      // It won't be sent, so read everything again and show what the server has.
      if (e instanceof MailError && e.kind === 'rejected' && op.kind === 'event-save') this.pim.giveUp(op.payload.id);
      if (e instanceof GraphError && this.http.mailbox && e.kind === 'rejected' && e.status === 403 && /AccessDenied/i.test(e.code)) { this.write('calendar', null); throw new GraphError('rejected', `You can look at the calendar of ${this.http.mailbox}, but not change it. Ask your IT admin if you should be able to.`, { status: 403, code: e.code }); }
      if (e instanceof MailError && e.kind === 'rejected') this.write(op.kind.startsWith('event') ? 'calendar' : op.kind.startsWith('contact') ? 'contacts' : 'tasks', null);
      throw e;
    }
  }
  private async perform(op: Op) {
    const kind = op.kind.split('-')[0] as 'event' | 'contact' | 'task', p = op.payload;
    if (op.kind === 'event-respond') return this.respond(op);
    if (op.kind.endsWith('-delete')) {
      const key = op.remoteKey ?? (p.series ? this.ctx.store.db.get<Row>('SELECT remote_key k FROM ops WHERE id=?', op.id)?.k ?? await this.date(p.series, p.day) : null);
      if (!key) return;
      const url = kind === 'event' ? `/me/events/${enc(key)}` : kind === 'contact' ? `/me/contacts/${enc(key)}` : `/me/todo/lists/${enc(p.listId)}/tasks/${enc(key)}`;
      try { await this.http.call('DELETE', url); } catch (e) { if (!missing(e)) throw e; }
      return;
    }
    if (!op.kind.endsWith('-save')) throw new GraphError('rejected', 'That change can\'t be sent to Microsoft 365.');
    const r = this.pim.row(kind, p.id); let remote = r && (r.remote_id as string | null);
    if (!r) return; // deleted here since
    if (!remote && p.series) { // one date of a series the server didn't have yet
      remote = await this.date(p.series, p.day);
      if (!remote || !this.pim.link('event', r.id, remote)) { this.pim.giveUp(r.id); return; }
    }
    const fields: string[] | null = remote ? p.fields ?? Object.keys(r) : null, has = (...f: string[]) => !fields || f.some(x => fields.includes(x));
    if (kind === 'event') return this.saveEvent(op, r, remote, has);
    if (kind === 'contact') return this.saveContact(op, r, remote, has);
    return this.saveTask(op, r, remote, has);
  }
  /** What the server calls the date of a series that falls on a day. */
  private async date(series: number, day: number): Promise<string | null> {
    const m = this.pim.row('event', series); if (!m?.remote_id) return null;
    const near = (await this.dates(m.remote_id, (day - 2) * DAY, (day + 3) * DAY)).find(d => (d.day ?? dayIn(m, d.start)) === day); return near?.remoteId ?? null;
  }
  private async dates(id: string, from: number, to: number): Promise<RemoteEvent[]> {
    const iso = (t: number) => enc(new Date(t).toISOString()), all = await this.http.all(`/me/events/${enc(id)}/instances?startDateTime=${iso(from)}&endDateTime=${iso(to)}&$top=100`, EVENT);
    return all.map(toEvent).map(e => e.kind === 'occurrence' ? { ...e, subject: null } : e);
  }
  private window(made: number) { const d = new Date(made), months = (n: number) => new Date(d.getFullYear(), d.getMonth() + n, d.getDate()).getTime(); return [months(-6), months(18)] as const; }
  private async saveEvent(op: Op, r: Row, remote: string | null, has: (...f: string[]) => boolean) {
    const series = r.kind === 'master', times = has('start', 'end', 'all_day', 'rule'), whole = has('start', 'end', 'all_day');
    const zone = r.all_day ? await this.mailboxZone() : 'UTC', when = (t: number) => r.all_day ? { dateTime: dateOf(t), timeZone: zone } : series ? onClock(r, t) : { dateTime: new Date(t).toISOString().slice(0, 19), timeZone: zone };
    const url = `/me/events/${enc(remote ?? '')}`, attendees = JSON.parse(r.attendees) as T.Attendee[];
    const now = remote && has('attendees', 'notes') ? await this.http.get(`${url}?$select=attendees,body,isOnlineMeeting`) : null;
    const body = {
      ...(has('subject') ? { subject: r.subject ?? '' } : {}), ...(has('location') ? { location: { displayName: r.location } } : {}),
      ...(has('notes') && (remote || r.notes) ? { body: this.notes(r.notes, now) } : {}),
      ...(series && times ? { recurrence: recurrenceOf(r) ?? recurrenceOf(r, (await this.http.get(`${url}?$select=recurrence`)).recurrence) } : r.kind === 'single' && remote && op.payload.fields?.includes('rule') ? { recurrence: null } : {}),
      ...(whole ? { start: when(r.start), end: when(r.all_day ? Math.max(r.end, new Date(r.start).setDate(new Date(r.start).getDate() + 1)) : r.end), isAllDay: !!r.all_day } : {}),
      ...(has('show_as') ? { showAs: Object.entries(SHOW).find(s => s[1] === r.show_as)?.[0] ?? 'busy' } : {}), ...(has('category') ? { categories: r.category ? [r.category] : [] } : {}),
      ...(has('reminder') ? { isReminderOn: r.reminder !== null, ...(r.reminder !== null ? { reminderMinutesBeforeStart: r.reminder } : {}) } : {}),
      // Keep who is optional and which are rooms: Outlookout doesn't show that, but Outlook does.
      ...(has('attendees') && (remote || attendees.length) ? { attendees: attendees.map(a => ({ type: now?.attendees?.find((x: any) => x.emailAddress?.address?.toLowerCase() === a.address.toLowerCase())?.type ?? 'required', emailAddress: { address: a.address, name: a.name || a.address } })) } : {}),
    };
    /** The server works out the dates of a series, so ask it for them. */
    const listed = async (e: any) => {
      if (!series || !times) return this.pim.putEvents(this.id, [toEvent(e)], op.id);
      const [from, to] = this.window(this.read<{ made: number } | null>('calendar', null)?.made ?? Date.now());
      this.pim.putSeries(this.id, r.id, toEvent(e), await this.dates(e.id, from, to), from, to, op.id);
    };
    if (remote) return listed((await this.http.call('PATCH', url, { body, prefer: EVENT })).body);
    // The server recognises this id if the same request arrives twice.
    const transactionId = `outlookout-${this.id}-${op.id}`;
    const made = await this.http.post('/me/events', { ...body, transactionId }, { prefer: EVENT }).catch(async e => {
      if (!(e instanceof GraphError) || e.status !== 409) throw e;
      const day = (t: number) => enc(new Date(t).toISOString());
      const same = (await this.http.all(`/me/calendarView?startDateTime=${day(r.start - DAY)}&endDateTime=${day(r.end + DAY)}&$top=100`, EVENT)).find(x => x.transactionId === transactionId);
      if (!same) throw e;
      return same;
    });
    if (!this.pim.link('event', r.id, made.id)) { await this.http.call('DELETE', `/me/events/${enc(made.id)}`); return; }
    await listed(made);
  }
  /** The joining details of an online meeting live in its notes. Losing them would break the meeting. */
  private notes(text: string, now: any) {
    if (!now?.isOnlineMeeting || !/html/i.test(now.body?.contentType)) return { contentType: 'text', content: text };
    const html = String(now.body.content), cut = /_{20,}/, at = cut.exec(html), mine = text.split(cut)[0]!.trim();
    return { contentType: 'html', content: `<p>${esc(mine).replace(/\n/g, '<br>')}</p>${at ? html.slice(html.lastIndexOf('<', at.index)) : html}` };
  }
  private async respond(op: Op) {
    const p = op.payload, { store } = this.ctx, rid = p.messageId ? store.message(p.messageId)?.remoteId : null; let id = op.remoteKey as string | null | undefined;
    // One date of a series has the id of the whole of it, so only its message says which one is meant.
    if (!id && !p.one) id = store.db.get<Row>("SELECT remote_id r FROM events WHERE account_id=? AND uid=? AND kind<>'occurrence' AND remote_id IS NOT NULL", this.id, p.uid)?.r
      ?? (await this.http.get(`/me/events?$filter=iCalUId%20eq%20${enc(`'${String(p.uid).replace(/'/g, "''")}'`)}&$select=id`)).value[0]?.id;
    if (!id && rid) id = (await this.http.get(`/me/messages/${enc(rid)}?$expand=microsoft.graph.eventMessage/event($select=id)&$select=id`).catch(e => { if (e instanceof MailError && ['rejected', 'gone'].includes(e.kind)) return null; throw e; }))?.event?.id;
    if (!id) throw new GraphError('gone', 'That meeting is no longer in your calendar.');
    const how = { accepted: 'accept', tentative: 'tentativelyAccept', declined: 'decline' }[p.response as 'accepted'];
    // An answer goes out as mail, so it is given once. If the connection dropped the last time, the meeting itself says whether it arrived.
    const is = (await this.http.get(`/me/events/${enc(id)}?$select=responseStatus`).catch(() => null))?.responseStatus;
    if (!(ANSWERS[is?.response] === p.response && Date.parse(is?.time) >= op.created - 120_000)) await this.http.post(`/me/events/${enc(id)}/${how}`, { sendResponse: true }, { once: true });
    try { this.pim.putEvents(this.id, [toEvent(await this.http.get(`/me/events/${enc(id)}`, { prefer: EVENT }))], op.id); } catch (e) { if (!missing(e)) throw e; this.pim.drop('event', this.id, [id], op.id); }
  }
  /** Look for something we may already have made in an interrupted try, by the mark we put on it. */
  private async made(op: Op, at: string): Promise<any | null> {
    const key = `graph:${this.id}:making`, before = this.ctx.store.kv(key) === String(op.id);
    this.ctx.store.setKv(key, String(op.id));
    return before ? (await this.http.get(`${at}?$filter=${enc(`singleValueExtendedProperties/Any(ep: ep/id eq '${TAG}' and ep/value eq '${this.id}-${op.id}')`)}`)).value[0] ?? null : null;
  }
  private async saveContact(op: Op, r: Row, remote: string | null, has: (...f: string[]) => boolean) {
    const phones = JSON.parse(r.phones) as { label: string; number: string }[], mobile = phones.find(p => /mob|cell/i.test(p.label)), home = phones.filter(p => /home/i.test(p.label)), work = phones.filter(p => p !== mobile && !home.includes(p));
    const body = {
      displayName: r.name, // always, or the server makes one up from the other fields
      ...(has('company') ? { companyName: r.company } : {}), ...(has('title') ? { jobTitle: r.title } : {}), ...(has('emails') ? { emailAddresses: (JSON.parse(r.emails) as string[]).map(address => ({ address, name: r.name })) } : {}),
      ...(has('phones') ? { businessPhones: work.map(p => p.number).slice(0, 2), homePhones: home.map(p => p.number).slice(0, 2), mobilePhone: mobile?.number ?? null } : {}),
      ...(has('address') && (remote || r.address) ? { businessAddress: { street: r.address, city: '', state: '', postalCode: '', countryOrRegion: '' } } : {}), ...(has('notes') ? { personalNotes: r.notes } : {}),
    };
    if (remote) { this.pim.putContacts(this.id, [toContact((await this.http.call('PATCH', `/me/contacts/${enc(remote)}`, { body })).body)], op.id); return; }
    const made = await this.made(op, '/me/contacts') ?? await this.http.post('/me/contacts', { ...body, singleValueExtendedProperties: [{ id: TAG, value: `${this.id}-${op.id}` }] }, { once: true });
    if (!this.pim.link('contact', r.id, made.id)) await this.http.call('DELETE', `/me/contacts/${enc(made.id)}`);
  }
  private async saveTask(op: Op, r: Row, remote: string | null, has: (...f: string[]) => boolean) {
    const body = {
      ...(has('subject') ? { title: r.subject } : {}), ...(has('notes') && (remote || r.notes) ? { body: { contentType: 'html', content: esc(r.notes).replace(/\n/g, '<br>') } } : {}), ...(has('importance') ? { importance: importanceName(r.importance) } : {}),
      ...(has('due') && (remote || r.due !== null) ? { dueDateTime: r.due === null ? null : { dateTime: dateOf(r.due), timeZone: await this.mailboxZone() } } : {}), ...(has('done') ? { status: r.done ? 'completed' : 'notStarted' } : {}),
    };
    if (remote) { this.pim.putTasks(this.id, [toTask((await this.http.call('PATCH', `/me/todo/lists/${enc(r.list_id)}/tasks/${enc(remote)}`, { body, prefer: UTC })).body, r.list_id)], op.id); return; }
    const list = this.read<string | null>('task-list', null) ?? (await this.http.all('/me/todo/lists')).find(l => l.wellknownListName === 'defaultList')?.id;
    if (!list) throw new GraphError('rejected', 'This account has no task list.');
    const at = `/me/todo/lists/${enc(list)}/tasks`;
    const made = await this.made(op, at) ?? await this.http.post(at, { ...body, singleValueExtendedProperties: [{ id: TAG, value: `${this.id}-${op.id}` }] }, { once: true });
    this.ctx.store.db.run('UPDATE tasks SET list_id=? WHERE id=?', list, r.id);
    if (!this.pim.link('task', r.id, made.id)) await this.http.call('DELETE', `${at}/${enc(made.id)}`);
  }
}
