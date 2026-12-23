import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { firstDay, repeatOf, ruleText } from '../../src/engine/repeat.ts';
import { Db } from '../../src/engine/store/db.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { Pim } from '../../src/engine/store/pim.ts';
import type { CalendarEvent, EventInput, Repeat } from '../../src/shared/types.ts';

process.env.TZ = 'Australia/Sydney'; // clocks change on 4 October 2026 and 4 April 2027
const open: (() => void)[] = [];
after(() => { for (const f of open) f(); });
function fresh(kind: 'graph' | 'imap' = 'imap') {
  const dir = mkdtempSync(path.join(tmpdir(), 'lookout-series-')), store = new MailStore(dir);
  open.push(() => { try { store.close(); } catch { /* closed by the test */ } rmSync(dir, { recursive: true, force: true }); });
  const account = store.addAccount({ kind, email: 'me@contoso.com', name: 'Me', config: {} });
  return { dir, store, account, pim: new Pim(store), rows: () => store.db.get('SELECT COUNT(*) n FROM events')!.n as number, ops: () => store.db.all('SELECT kind, remote_key k, payload p FROM ops ORDER BY id').map(o => [o.kind, o.k, JSON.parse(o.p)]) };
}
const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime(), DAY = 86_400_000;
const every = (p: Partial<Repeat>): Repeat => ({ every: 'week', interval: 1, days: [], nth: null, date: 1, month: 1, until: null, count: null, ...p });
const input = (accountId: string, p: Partial<EventInput> = {}): EventInput => ({ accountId, subject: 'Crew', location: 'Depot', notes: '', start: at(2027, 3, 2, 9), end: at(2027, 3, 2, 10), allDay: false, showAs: 'busy', category: '', reminderMinutes: 15, attendees: [], repeat: every({ days: [2] }), ...p });
const two = (n: number) => String(n).padStart(2, '0');
const say = (e: CalendarEvent) => { const d = new Date(e.start); return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };
const march = [at(2027, 3, 1), at(2027, 4, 1)] as const, list = (pim: Pim, from: number, to: number) => pim.events(from, to).map(say);

test('a series without an end is one row, and keeps its time when the clocks change', () => {
  const { pim, account, rows } = fresh(), first = pim.saveEvent(input(account));
  assert.deepEqual([first.recurring, first.repeat, first.start, rows()], [true, every({ days: [2], date: 2, month: 3 }), at(2027, 3, 2, 9), 1]);
  assert.deepEqual(list(pim, at(2027, 3, 20), at(2027, 4, 15)), ['03-23 09:00', '03-30 09:00', '04-06 09:00', '04-13 09:00']);
  const far = pim.events(at(2060, 1, 1), at(2060, 2, 1)); assert.equal(far.length, 4); assert.ok(far.every(e => new Date(e.start).getDay() === 2 && new Date(e.start).getHours() === 9));
  const ids = pim.events(...march).map(e => e.id); assert.equal(new Set(ids).size, 5); assert.deepEqual(pim.events(...march).map(e => e.id), ids);
  assert.deepEqual(ids.map(i => pim.getEvent(i)!.start), pim.events(...march).map(e => e.start)); assert.equal(rows(), 1);
});

test('a series made elsewhere goes by the clock there', () => {
  const { pim, store, account } = fresh(), e = pim.saveEvent(input(account));
  store.db.run("UPDATE events SET zone='America/New_York', start=?, end=? WHERE id=?", Date.UTC(2027, 1, 23, 14), Date.UTC(2027, 1, 23, 15), e.seriesId); // 9 am in New York, where clocks change on 14 March
  assert.deepEqual(list(pim, ...march), ['03-03 01:00', '03-10 01:00', '03-17 00:00', '03-24 00:00', '03-31 00:00']);
  assert.equal(pim.eventSeries(e.seriesId!).zone, 'America/New_York');
  const one = pim.events(...march)[2]!; pim.saveEvent({ ...one, start: one.start + 3_600_000, end: one.end + 3_600_000 });
  assert.deepEqual(list(pim, ...march), ['03-03 01:00', '03-10 01:00', '03-17 01:00', '03-24 00:00', '03-31 00:00']);
});

test('every way of repeating, starting on the first date that fits', () => {
  const { pim, account } = fresh(), from = at(2027, 1, 1), days = (r: Partial<Repeat>, n = 5, start = at(2027, 1, 30, 9)) => { const e = pim.saveEvent(input(account, { start, end: start + 3_600_000, repeat: every(r) })), all = pim.events(from, from + 3000 * DAY).slice(0, n).map(x => say(x).slice(0, 5)); pim.deleteEvent(e.seriesId!); return all.join(' '); };
  assert.equal(days({ every: 'day', interval: 10 }), '01-30 02-09 02-19 03-01 03-11');
  assert.equal(days({ days: [1, 3, 5], interval: 2 }), '02-01 02-03 02-05 02-15 02-17');
  assert.equal(days({ every: 'month', date: 31 }), '01-31 02-28 03-31 04-30 05-31');
  assert.equal(days({ every: 'month', date: 30, count: 3 }), '01-30 02-28 03-30');
  assert.equal(days({ every: 'month', nth: 2, days: [2] }), '02-09 03-09 04-13 05-11 06-08');
  assert.equal(days({ every: 'month', nth: -1, days: [1, 2, 3, 4, 5], interval: 3 }), '02-26 05-31 08-31 11-30 02-29');
  assert.equal(days({ every: 'year', date: 29, month: 2 }), '02-28 02-29 02-28 02-28 02-28');
  assert.equal(days({ every: 'year', nth: 1, days: [2], month: 11 }), '11-02 11-07 11-06 11-05 11-04');
  assert.equal(days({ days: [6], until: '2027-02-13' }), '01-30 02-06 02-13');
});

test('a rule reads back as what was asked for, and Outlook\'s own way of writing it is understood', () => {
  const row = (rule: string, start = at(2027, 3, 9, 9)) => ({ rule, start, end: start + 1, all_day: 0, zone: 'Australia/Sydney', skip: '[]' });
  for (const r of [every({ days: [1, 4], interval: 3, until: '2027-08-01' }), every({ every: 'day', count: 9 }), every({ every: 'month', date: 31 }), every({ every: 'month', nth: -1, days: [0, 6] }), every({ every: 'year', nth: 4, days: [4], month: 11 })]) {
    const { date, month, ...back } = repeatOf(row(ruleText(r))), { date: _d, month: _m, ...asked } = r; assert.deepEqual([back, r.nth === null && r.every === 'month' ? date : 1, r.every === 'year' ? month : 1], [asked, r.date, r.month]);
  }
  const says = (rule: string) => { const r = repeatOf(row(rule)); return [r.every, r.interval, r.nth, r.date, r.month].join(' '); };
  assert.equal(says('FREQ=MONTHLY;INTERVAL=12'), 'year 1  9 3'); assert.equal(says('FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2'), 'month 1 2 9 3'); assert.equal(says('FREQ=YEARLY'), 'year 1  9 3');
  for (const odd of ['FREQ=MONTHLY;BYMONTHDAY=1,15', 'FREQ=MONTHLY;BYDAY=1MO,3MO', 'FREQ=DAILY;BYMONTH=1', 'FREQ=YEARLY;BYDAY=20MO', 'FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13']) assert.equal(repeatOf(row(odd)).every, 'other', odd);
  assert.equal(firstDay(every({ every: 'month', nth: 2, days: [2] }), at(2027, 3, 10) / DAY | 0) > 0, true);
});

test('one date can be changed or deleted, and the rest stays', () => {
  const { pim, account, rows } = fresh(); pim.saveEvent(input(account));
  const [, second, third] = pim.events(...march);
  const moved = pim.saveEvent({ ...second!, subject: 'Crew at the pool', start: at(2027, 3, 11, 14), end: at(2027, 3, 11, 15) });
  assert.equal(moved.id, second!.id, 'it is still the same date to everyone looking at it'); pim.deleteEvent(third!.id);
  assert.deepEqual(pim.events(...march).map(e => `${say(e)} ${e.subject}`), ['03-02 09:00 Crew', '03-11 14:00 Crew at the pool', '03-23 09:00 Crew', '03-30 09:00 Crew']);
  assert.equal(rows(), 2); assert.equal(pim.getEvent(third!.id), null); assert.throws(() => pim.saveEvent({ ...third!, subject: 'x' }), /no longer exists/);
  pim.saveEvent({ ...moved, location: 'Pool' }); assert.equal(rows(), 2); pim.deleteEvent(moved.id); assert.deepEqual(list(pim, ...march), ['03-02 09:00', '03-23 09:00', '03-30 09:00']); assert.equal(rows(), 1);
  assert.equal(pim.eventSeries(moved.seriesId!).changed, 2);
});

test('changes to the whole series reach the dates that were changed by themselves, unless its times change', () => {
  const { pim, account } = fresh(); pim.saveEvent(input(account));
  const [, b, c] = pim.events(...march); pim.saveEvent({ ...b!, location: 'Pool' }); pim.deleteEvent(c!.id);
  const s = pim.eventSeries(b!.id); assert.deepEqual([s.id, s.start, s.changed, s.zone], [b!.seriesId, at(2027, 3, 2, 9), 2, null]);
  pim.saveEvent({ ...s, subject: 'Team', location: 'Yard' });
  assert.deepEqual(pim.events(...march).map(e => `${say(e)} ${e.subject} ${e.location}`), ['03-02 09:00 Team Yard', '03-09 09:00 Team Pool', '03-23 09:00 Team Yard', '03-30 09:00 Team Yard']);
  pim.saveEvent({ ...pim.eventSeries(b!.id), repeat: { ...s.repeat!, until: '2027-03-25' } });
  assert.deepEqual(pim.events(at(2027, 3, 1), at(2028, 1, 1)).map(e => `${say(e)} ${e.location}`), ['03-02 09:00 Yard', '03-09 09:00 Pool', '03-23 09:00 Yard'], 'an earlier end leaves the rest alone');
  pim.saveEvent({ ...pim.eventSeries(b!.id), start: at(2027, 3, 2, 11), end: at(2027, 3, 2, 12), repeat: every({ days: [2, 4], until: '2027-03-12' }) });
  assert.deepEqual(list(pim, ...march), ['03-02 11:00', '03-04 11:00', '03-09 11:00', '03-11 11:00']); assert.equal(pim.eventSeries(b!.seriesId!).changed, 0);
  const single = pim.saveEvent({ ...pim.eventSeries(b!.seriesId!), repeat: null }); assert.deepEqual([single.recurring, single.repeat, single.seriesId, list(pim, ...march)], [false, null, null, ['03-02 11:00']]);
  const again = pim.saveEvent({ ...single, repeat: every({ every: 'day', count: 2 }) }); assert.deepEqual([again.recurring, list(pim, ...march)], [true, ['03-02 11:00', '03-03 11:00']]);
});

test('this and following: the past stays, the count is shared, and changed dates go along', () => {
  const { pim, account } = fresh(); pim.saveEvent(input(account, { repeat: every({ days: [2], count: 6 }) }));
  const [a, b, c, d] = pim.events(at(2027, 3, 1), at(2028, 1, 1)); pim.saveEvent({ ...a!, subject: 'First' }); pim.saveEvent({ ...d!, location: 'Pool' }); pim.deleteEvent(pim.events(at(2027, 3, 1), at(2028, 1, 1))[4]!.id);
  const rest = pim.eventSeries(c!.id, true); assert.deepEqual([rest.id, rest.start, rest.repeat!.count, rest.changed], [c!.id, c!.start, 4, 2]);
  const made = pim.saveEvent({ ...rest, subject: 'Later' }, 'following'); assert.notEqual(made.seriesId, c!.seriesId);
  assert.deepEqual(pim.events(at(2027, 3, 1), at(2028, 1, 1)).map(e => `${say(e)} ${e.subject} ${e.location}`), ['03-02 09:00 First Depot', '03-09 09:00 Crew Depot', '03-16 09:00 Later Depot', '03-23 09:00 Later Pool', '04-06 09:00 Later Depot']);
  pim.saveEvent({ ...pim.eventSeries(made.id, true), start: at(2027, 3, 16, 15), end: at(2027, 3, 16, 16) }, 'following');
  assert.deepEqual(list(pim, at(2027, 3, 1), at(2028, 1, 1)), ['03-02 09:00', '03-09 09:00', '03-16 15:00', '03-23 15:00', '03-30 15:00', '04-06 15:00'], 'new times start afresh');
  assert.equal(pim.events(at(2027, 3, 16), at(2027, 3, 17))[0]!.seriesId, made.seriesId, 'from its first date on is all of it');
  pim.deleteEvent(b!.id, 'following'); assert.deepEqual(list(pim, at(2027, 3, 1), at(2027, 3, 16)), ['03-02 09:00']); pim.deleteEvent(a!.id, 'following'); assert.deepEqual(list(pim, at(2027, 3, 1), at(2027, 3, 16)), []);
});

test('what was deleted can be put back: one date, the rest, or everything with its changed dates', () => {
  const { pim, account, rows } = fresh(); pim.saveEvent(input(account)); const [a, b, c] = pim.events(...march); pim.saveEvent({ ...b!, location: 'Pool' });
  const all = pim.events(...march), same = (why: string) => assert.deepEqual(pim.events(...march), all, why);
  for (const [id, part] of [[a!.id, 'one'], [b!.id, 'one'], [c!.id, 'following'], [b!.id, 'following'], [a!.seriesId!, 'one']] as const) { pim.deleteEvent(id, part); assert.notEqual(pim.events(...march).length, all.length); assert.ok(pim.restoreEvent(id)); same(`${part} ${id}`); assert.equal(pim.restoreEvent(id), null); }
  pim.deleteEvent(a!.seriesId!); assert.equal(rows(), 0);
  const one = pim.saveEvent(input(account, { repeat: every({ days: [2], count: 1 }) })); pim.deleteEvent(one.id); assert.equal(rows(), 0, 'nothing is left of a series without dates'); pim.restoreEvent(one.id); assert.equal(pim.events(...march).length, 1);
});

test('whole days repeat by date, also after the computer moved to another time zone', () => {
  const { pim, store, account } = fresh(); pim.saveEvent(input(account, { allDay: true, start: at(2027, 4, 2), end: at(2027, 4, 3), repeat: every({ days: [5] }) }));
  const show = (p: Pim) => p.events(at(2027, 4, 1), at(2027, 4, 25)).map(e => `${say(e)} ${(e.end - e.start) / 3_600_000}`); pim.deleteEvent(pim.events(at(2027, 4, 9), at(2027, 4, 10))[0]!.id);
  assert.deepEqual(show(pim), ['04-02 00:00 24', '04-16 00:00 24', '04-23 00:00 24']);
  try { process.env.TZ = 'America/New_York'; assert.deepEqual(show(new Pim(store)), ['04-02 00:00 24', '04-16 00:00 24', '04-23 00:00 24']); } finally { process.env.TZ = 'Australia/Sydney'; }
});

test('a series reminds of its latest date only, and remembers which dates were dealt with', () => {
  const { pim, account } = fresh(), e = pim.saveEvent(input(account, { repeat: every({ every: 'day' }) })), due = (now: number) => pim.dueReminders(now).map(say);
  assert.deepEqual([due(at(2027, 3, 2, 8, 44)), due(at(2027, 3, 2, 8, 45)), due(at(2027, 3, 4, 8))], [[], ['03-02 09:00'], ['03-03 09:00']]);
  const third = pim.dueReminders(at(2027, 3, 3, 9))[0]!; pim.remind(third.id, at(2027, 3, 3, 12)); assert.deepEqual([due(at(2027, 3, 3, 11)), due(at(2027, 3, 3, 12)), due(at(2027, 3, 4, 9))], [[], ['03-03 09:00'], ['03-04 09:00']]);
  pim.remind(third.id, null); assert.deepEqual([due(at(2027, 3, 3, 12)), due(at(2027, 3, 4, 9))], [[], ['03-04 09:00']]);
  const fourth = pim.dueReminders(at(2027, 3, 4, 9))[0]!; pim.remind(fourth.id, null); pim.saveEvent({ ...fourth, location: 'Yard' }); assert.deepEqual(due(at(2027, 3, 4, 9)), [], 'dealt with before it was changed');
  assert.equal(e.reminderMinutes, 15);
});

test('search finds title, place, people and notes, and a series once by its next date', () => {
  const { pim, account } = fresh(), now = at(2027, 3, 12), found = (t: string) => pim.searchEvents(t, now).map(e => `${say(e)} ${e.subject}`);
  pim.saveEvent(input(account, { notes: 'Bring the café list' })); const b = pim.events(...march)[3]!; pim.saveEvent({ ...b, subject: 'Crew photo' });
  pim.saveEvent(input(account, { subject: 'Dentist', location: '', repeat: null, attendees: [{ name: 'Ines Bell', address: 'ines@example.com', response: 'none' }] })); pim.saveEvent(input(account, { subject: 'Old', repeat: every({ days: [2], count: 1 }) }));
  assert.deepEqual(found('crew'), ['03-16 09:00 Crew', '03-23 09:00 Crew photo']); assert.deepEqual(found('CAFE depot'), ['03-16 09:00 Crew', '03-23 09:00 Crew photo']);
  assert.deepEqual([found('ines'), found('old'), found('  '), found('nothing')], [['03-02 09:00 Dentist'], ['03-02 09:00 Old'], [], []]);
});

test('Microsoft 365 is told of each change to a series once, in order', () => {
  const { pim, account, ops, store } = fresh('graph'), e = pim.saveEvent(input(account)), id = e.seriesId!, [, b, c, d] = pim.events(...march);
  const moved = pim.saveEvent({ ...b!, location: 'Pool' }); pim.deleteEvent(c!.id); assert.equal(moved.location, 'Pool');
  const row = store.db.get("SELECT id, day FROM events WHERE kind='exception'")!;
  assert.deepEqual(ops(), [['event-save', null, { id }], ['event-save', null, { id: row.id, series: id, day: row.day, fields: ['location'] }], ['event-delete', null, { id: c!.id, series: id, day: row.day + 7 }]]);
  store.db.run('DELETE FROM ops'); pim.link('event', id, 'srv'); pim.saveEvent({ ...pim.eventSeries(d!.id, true), subject: 'New' }, 'following');
  assert.deepEqual(ops().map(o => [o[0], o[1], o[2].fields]), [['event-save', null, undefined], ['event-save', 'srv', ['rule']]]);
  store.db.run('DELETE FROM ops'); pim.deleteEvent(id); assert.deepEqual(ops(), [['event-delete', 'srv', { id, listId: null }]]);
});

test('calendars from before series were kept open as they are', () => {
  const f = fresh(), start = Date.now() - 20 * DAY; f.store.close();
  const db = new Db(path.join(f.dir, 'mail.db')); for (const c of ['rule', 'zone', 'here', 'skip', 'series', 'day', 'response', 'cancelled', 'snooze', 'snooze_of']) { for (const i of ['events_series', 'events_master', 'events_here']) db.exec(`DROP INDEX IF EXISTS ${i}`); db.exec(`ALTER TABLE events DROP COLUMN ${c}`); }
  db.exec('DROP TABLE invites; PRAGMA user_version=2'); db.run("INSERT INTO kv VALUES('graph:x:calendar','{}')");
  for (const w of [0, 1, 2, 3, 4]) db.run("INSERT INTO events(account_id,uid,master_id,kind,subject,start,end,reminder) VALUES(?,'u','u','occurrence','Imported',?,?,10)", f.account, start + w * 7 * DAY, start + w * 7 * DAY + 3_600_000);
  db.raw.close();
  const store = new MailStore(f.dir), pim = new Pim(store); open.unshift(() => store.close());
  const all = pim.events(start - DAY, start + 60 * DAY); assert.deepEqual([all.length, all[0]!.recurring, all[0]!.seriesId, all[0]!.repeat!.every], [5, true, null, 'other']);
  assert.deepEqual([pim.dueReminders(Date.now()), store.kv('graph:x:calendar')], [[], null], 'nothing long past comes up all at once'); assert.throws(() => pim.eventSeries(all[0]!.id), /only this date/);
  pim.deleteEvent(all[1]!.id); assert.equal(pim.events(start - DAY, start + 60 * DAY).length, 4); pim.deleteEvent(all[2]!.id, 'following'); assert.equal(pim.events(start - DAY, start + 60 * DAY).length, 1);
  assert.equal(pim.searchEvents('imported').length, 1);
});
