import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEngine } from '../../src/engine/engine.ts';
import { meetingId } from '../../src/engine/invites.ts';
import { buildMail, parseMail, summarize } from '../../src/engine/mime.ts';
import type { CalendarEvent, OutlookoutEvent, MessageDetail, Reminder } from '../../src/shared/types.ts';

process.env.TZ = 'Australia/Sydney';
// An engine that was started has work planned for hours ahead, which would keep this process waiting.
after(() => { setTimeout(() => process.exit(), 200).unref(); });
type T = { after(fn: () => void | Promise<void>): void };
const at = (m: number, d: number, h = 0, min = 0) => new Date(2027, m - 1, d, h, min).getTime(), utc = (t: number) => new Date(t).toISOString().replace(/[-:]|\.\d+/g, '');
const ORGANIZER = 'jo@example.com', ME = 'me@example.org';
interface Ics { uid?: string; method?: string; seq?: number; stamp?: number; start?: number; end?: number; subject?: string; place?: string; notes?: string; extra?: string[]; more?: string[][] }
function ics(o: Ics = {}) {
  const start = o.start ?? at(3, 9, 10), event = (lines: string[]) => ['BEGIN:VEVENT', `UID:${o.uid ?? 'meeting-1'}`, `SEQUENCE:${o.seq ?? 0}`, `DTSTAMP:${utc(o.stamp ?? at(2, 1))}`, `ORGANIZER;CN=Jo:mailto:${ORGANIZER}`, `ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION:mailto:${ME}`, ...lines, 'END:VEVENT'];
  const times = o.extra?.some(l => l.startsWith('DTSTART')) ? [] : [`DTSTART:${utc(start)}`, `DTEND:${utc(o.end ?? start + 3_600_000)}`];
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', `METHOD:${o.method ?? 'REQUEST'}`, ...event([...times, `SUMMARY:${o.subject ?? 'Budget'}`, `LOCATION:${o.place ?? 'Room 4'}`, `DESCRIPTION:${o.notes ?? 'Bring numbers'}`, ...o.extra ?? []]), ...(o.more ?? []).flatMap(event), 'END:VCALENDAR', ''].join('\r\n');
}
async function open(t: T, kind: 'imap' | 'graph' = 'imap') {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-invites-')), said: OutlookoutEvent[] = [], e = createEngine({ dataDir: dir, emit: x => said.push(x), encrypt: async x => x, decrypt: async x => x, openUrl: async () => {}, onFatal: x => { throw x; } }), s = e.store;
  t.after(async () => { await e.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const id = s.addAccount({ kind, email: ME, name: 'Me', config: { auth: 'password', imap: { host: '127.0.0.1', port: 1, security: 'tls', username: 'me' }, smtp: { host: '127.0.0.1', port: 1, security: 'tls', username: 'me' } } }); let n = 0;
  const call = <R>(m: string, ...a: unknown[]) => e.call(m, a) as Promise<R>;
  /** A message with this invitation, from its organizer unless told otherwise. */
  const mail = async (text: string, o: { from?: string; folder?: 'inbox' | 'junk' } = {}) => {
    const raw = await buildMail({ from: { name: 'Jo', address: o.from ?? ORGANIZER }, to: [{ name: 'Me', address: ME }], cc: [], bcc: [], subject: 'Meeting', html: '<p>Hi</p>', importance: 1, readReceipt: false, messageId: `<m${++n}@example.com>`, files: [{ name: 'invite.ics', mime: 'text/calendar; method=REQUEST; charset=utf-8', data: Buffer.from(text) }] });
    const m = s.insert(id, s.role(id, o.folder ?? 'inbox').id, { ...await summarize(raw), isRead: false, flag: 0, received: at(2, 1) + n }); s.saveBodies([{ id: m, raw }]); return m;
  };
  const invite = async (m: number) => { const { answer, eventId, since } = (await call<MessageDetail>('messages.get', m)).invite!; return { answer, eventId, since }; };
  const events = (from = at(-1, 1), to = at(12, 31)) => call<CalendarEvent[]>('events.range', from, to), show = async () => (await events()).map(x => `${utc(x.start).slice(4, 13)} ${x.subject} ${x.location} ${x.response} ${x.showAs}${x.cancelled ? ' off' : ''}`);
  const sent = async () => Promise.all(s.db.all<{ id: number }>('SELECT message_id id FROM outbox ORDER BY message_id').map(async r => (await parseMail(s.raw(r.id)!)).calendar!)), answers = async () => (await sent()).map(x => /PARTSTAT=(\w+)/.exec(x)![1]);
  return { e, s, id, call, mail, invite, events, show, sent, answers, said, ops: () => s.db.all('SELECT kind, remote_key k, payload p FROM ops WHERE kind LIKE \'event%\' ORDER BY id').map(o => [o.kind, o.k, JSON.parse(o.p).response]) };
}

test('answering an invitation makes one entry with everything in it, and the answer is remembered and can be changed', async t => {
  const c = await open(t), m = await c.mail(ics()); assert.deepEqual(await c.invite(m), { answer: null, eventId: null, since: null });
  assert.equal(await c.call('invites.respond', m, 'tentative'), true); assert.equal(await c.call('invites.respond', m, 'accepted'), true); assert.equal(await c.call('invites.respond', m, 'accepted'), false, 'nobody hears the same twice');
  const [e, ...more] = await c.events(); assert.equal(more.length, 0);
  assert.deepEqual([e!.subject, e!.location, e!.notes, e!.start, e!.organizer, e!.isMeeting, e!.response, e!.showAs, e!.attendees.map(a => a.address), e!.reminderMinutes], ['Budget', 'Room 4', 'Bring numbers', at(3, 9, 10), ORGANIZER, true, 'accepted', 'busy', [ME], 15]);
  assert.deepEqual(await c.invite(m), { answer: 'accepted', eventId: e!.id, since: null }); assert.deepEqual(await c.answers(), ['TENTATIVE', 'ACCEPTED']);
  await c.call('invites.respond', m, 'declined'); assert.deepEqual([await c.events(), await c.invite(m)], [[], { answer: 'declined', eventId: null, since: null }]);
  await c.call('invites.respond', m, 'accepted'); assert.equal((await c.events()).length, 1); await c.call('events.delete', (await c.events())[0]!.id); assert.equal(await c.call('invites.respond', m, 'accepted'), false); assert.equal((await c.events()).length, 1, 'accepting again brings it back');
});

test('an update changes the entry and keeps what is yours; an older one never does', async t => {
  const c = await open(t), m = await c.mail(ics({ seq: 1, stamp: at(2, 2) })); await c.call('invites.respond', m, 'accepted');
  const [e] = await c.events(); await c.call('events.save', { ...e!, category: 'Red category', reminderMinutes: 60 });
  const room = await c.mail(ics({ seq: 1, stamp: at(2, 3), place: 'Room 9' })); assert.deepEqual(await c.invite(room), { answer: 'accepted', eventId: e!.id, since: null }, 'a new room is no new question');
  const moved = await c.mail(ics({ seq: 2, stamp: at(2, 4), start: at(3, 10, 14), place: 'Room 9' })), late = await c.mail(ics({ seq: 0, stamp: at(2, 1), place: 'Room 1' }));
  assert.deepEqual(await c.invite(late), { answer: 'accepted', eventId: e!.id, since: 'changed' }); assert.deepEqual(await c.show(), ['0308T2300 Budget Room 9 accepted busy']);
  assert.deepEqual(await c.invite(moved), { answer: null, eventId: e!.id, since: null }, 'a new time has to be answered again'); assert.deepEqual(await c.show(), ['0310T0300 Budget Room 9 none tentative']);
  const now = (await c.events())[0]!; assert.deepEqual([now.id, now.category, now.reminderMinutes], [e!.id, 'Red category', 60]);
  assert.equal((await c.invite(m)).since, 'changed'); await assert.rejects(c.call('invites.respond', m, 'accepted'), /later message changed/); await c.call('invites.respond', moved, 'accepted'); assert.deepEqual(await c.show(), ['0310T0300 Budget Room 9 accepted busy']);
});

test('a cancelled meeting stays until it is taken out, reminds nobody, and can\'t be answered', async t => {
  const c = await open(t), m = await c.mail(ics()); await c.call('invites.respond', m, 'accepted'); const off = await c.mail(ics({ method: 'CANCEL', seq: 1, extra: ['STATUS:CANCELLED'] })), { eventId, since } = await c.invite(off);
  assert.equal(since, null); assert.deepEqual(await c.show(), ['0309T2300'.replace('0309', '0308') + ' Budget Room 4 accepted free off']); assert.equal((await c.invite(m)).since, 'cancelled'); await assert.rejects(c.call('invites.respond', m, 'accepted'), /called off/);
  await c.call('events.delete', eventId); assert.deepEqual([await c.show(), (await c.invite(off)).eventId], [[], null]);
});

test('only the organizer can change a meeting by mail, and junk never does', async t => {
  const c = await open(t), m = await c.mail(ics()); await c.call('invites.respond', m, 'accepted'); const was = await c.show();
  for (const o of [{ from: 'mallory@example.net' }, { folder: 'junk' as const }]) { const x = await c.mail(ics({ method: 'CANCEL', seq: 9 }), o); await c.invite(x); assert.deepEqual(await c.show(), was); }
  assert.equal((await c.invite(m)).since, null);
});

const series = (o: Ics = {}) => ics({ ...o, extra: ['DTSTART;TZID=America/New_York:20270302T180000', 'DTEND;TZID=America/New_York:20270302T190000', 'RRULE:FREQ=WEEKLY;BYDAY=TU', ...o.extra ?? []] });
test('a repeating invitation repeats, with its left out and moved dates, by the organizer\'s clock', async t => {
  const c = await open(t), m = await c.mail(series({ extra: ['EXDATE;TZID=America/New_York:20270309T180000'], more: [['RECURRENCE-ID;TZID=America/New_York:20270316T180000', `DTSTART:${utc(at(3, 18, 8))}`, `DTEND:${utc(at(3, 18, 9))}`, 'SUMMARY:Budget (moved)']] })); await c.call('invites.respond', m, 'accepted');
  const all = await c.events(at(3, 1), at(4, 8)), when = all.map(e => new Date(e.start).toString().slice(4, 21)); assert.deepEqual(when, ['Mar 03 2027 10:00', 'Mar 18 2027 08:00', 'Mar 24 2027 09:00', 'Mar 31 2027 09:00', 'Apr 07 2027 08:00'], 'New York changes its clocks on 14 March, Sydney on 4 April');
  assert.ok(all.every(e => e.response === 'accepted' && e.recurring)); assert.equal((await c.events(at(6, 1), at(7, 1))).length, 5); assert.equal(c.s.db.get('SELECT COUNT(*) n FROM events')!.n, 2);
  const one = await c.mail(ics({ seq: 1, extra: ['RECURRENCE-ID;TZID=America/New_York:20270323T180000', `DTSTART:${utc(at(3, 25, 12))}`, `DTEND:${utc(at(3, 25, 13))}`] })); assert.deepEqual([(await c.invite(one)).answer, new Date((await c.events(at(3, 20), at(3, 28)))[0]!.start).getDate()], [null, 25]);
  await c.call('invites.respond', one, 'declined'); assert.equal((await c.events(at(3, 20), at(3, 28))).length, 0); assert.equal((await c.events(at(3, 28), at(4, 2))).length, 1); assert.match((await c.sent()).at(-1)!, /RECURRENCE-ID/);
  const off = await c.mail(ics({ seq: 1, method: 'CANCEL', extra: ['RECURRENCE-ID;TZID=America/New_York:20270330T180000', `DTSTART:${utc(at(3, 31, 9))}`, `DTEND:${utc(at(3, 31, 10))}`] })), { eventId } = await c.invite(off); assert.deepEqual((await c.events(at(3, 28), at(4, 12))).map(e => e.cancelled), [true, false]);
  await c.call('events.delete', eventId); assert.equal((await c.events(at(3, 28), at(4, 2))).length, 0); await c.call('invites.respond', m, 'tentative').catch(() => {}); assert.ok((await c.events(at(5, 1), at(6, 1))).length > 3);
});

test('a way of repeating that can\'t be kept as a rule becomes separate dates, once', async t => {
  const c = await open(t), m = await c.mail(ics({ extra: ['DTSTART:20270302T000000Z', 'DTEND:20270302T010000Z', 'RDATE:20270305T000000Z,20270311T000000Z'] })); await c.call('invites.respond', m, 'accepted'); await c.call('invites.respond', m, 'tentative');
  assert.deepEqual((await c.events()).map(e => [new Date(e.start).getDate(), e.response, e.recurring]), [[2, 'tentative', true], [5, 'tentative', true], [11, 'tentative', true]]);
});

test('answers can be given in the calendar, for all of it or one date', async t => {
  const c = await open(t), m = await c.mail(series()); await c.call('invites.respond', m, 'tentative'); const [a, b] = await c.events();
  await c.call('events.respond', b!.id, 'declined'); await c.call('events.respond', a!.seriesId, 'accepted'); const after = await c.events(at(3, 1), at(3, 25)); assert.deepEqual(after.map(e => e.response), ['accepted', 'accepted', 'accepted']);
  const [, one, all] = await c.sent(); assert.match(one!, /RECURRENCE-ID:20270309T230000Z/); assert.match(one!, /PARTSTAT=DECLINED/); assert.doesNotMatch(all!, /RECURRENCE-ID/); assert.match(all!, /UID:meeting-1/); assert.equal((await c.invite(m)).answer, 'accepted');
  const own = await c.call<CalendarEvent>('events.save', { accountId: c.id, subject: 'Mine', location: '', notes: '', start: at(3, 1), end: at(3, 1, 1), allDay: false, showAs: 'busy', category: '', reminderMinutes: null, attendees: [] }); await assert.rejects(c.call('events.respond', own.id, 'accepted'), /yourself/);
});

test('an entry an earlier version made is taken over, not doubled', async t => {
  const c = await open(t), m = await c.mail(ics()); c.s.db.run("INSERT INTO events(account_id,subject,location,start,end,organizer) VALUES(?,'Budget','Room 4',?,?,?)", c.id, at(3, 9, 10), at(3, 9, 11), ME);
  assert.ok((await c.invite(m)).eventId); await c.call('invites.respond', m, 'accepted'); assert.equal((await c.events()).length, 1); assert.equal((await c.events())[0]!.organizer, ORGANIZER);
});

test('Microsoft 365: the answer shows at once and is sent once; the server keeps the calendar', async t => {
  const c = await open(t, 'graph'), blob = `040000008200E00074C5B7101A82E00800000000${'00'.repeat(8)}00000000000000000B0000007643616C2D55696401000000${Buffer.from('meeting-1').toString('hex')}00`.toUpperCase(); assert.equal(meetingId(blob), 'meeting-1');
  c.s.db.run("INSERT INTO events(account_id,remote_id,uid,subject,start,end,organizer,response,show_as) VALUES(?,'srv',?,'Budget',?,?,?,'none','tentative')", c.id, blob, at(3, 9, 10), at(3, 9, 11), ORGANIZER);
  const m = await c.mail(ics()), { eventId } = await c.invite(m); assert.ok(eventId); await c.call('invites.respond', m, 'accepted'); assert.equal(await c.call('invites.respond', m, 'accepted'), false);
  assert.deepEqual([await c.show(), c.ops(), await c.answers()], [['0308T2300 Budget  accepted busy'], [['event-respond', 'srv', 'accepted']], []]);
  await c.call('events.respond', eventId, 'declined'); assert.deepEqual([await c.show(), (await c.invite(m)).answer, c.ops().length], [[], 'declined', 2]);
});

test('an update is noticed as its message is read in, without anyone opening it; reminders say what is due and what is new', async t => {
  const c = await open(t), soon = Date.now() + 5 * 60_000, m = await c.mail(ics({ start: soon })); await c.call('invites.respond', m, 'accepted'); const u = await c.mail(ics({ seq: 0, stamp: at(2, 5), start: soon, place: 'Room 9' })); await c.e.start();
  for (let i = 0; i < 80 && !(await c.show())[0]!.includes('Room 9'); i++) await new Promise(r => setTimeout(r, 100)); assert.match((await c.show())[0]!, /Room 9/); assert.ok(u);
  const heard = () => c.said.filter(x => x.type === 'reminders'); for (let i = 0; i < 80 && !heard().length; i++) await new Promise(r => setTimeout(r, 100));
  const { due, fresh } = heard()[0]!; assert.deepEqual([due.map(d => [d.kind, d.subject, d.start]), fresh.length], [[['event', 'Budget', Math.floor(soon / 1000) * 1000]], 1]);
  await c.call('reminders.snooze', fresh, Date.now() + 1500); assert.deepEqual([await c.call('reminders.list'), heard().at(-1)!.due], [[], []]); await new Promise(r => setTimeout(r, 1600)); assert.equal((await c.call<Reminder[]>('reminders.list')).length, 1); await c.call('reminders.dismiss', fresh); assert.deepEqual(await c.call('reminders.list'), []);
});
