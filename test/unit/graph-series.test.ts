import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pim } from '../../src/engine/store/pim.ts';
import { recurrenceOf, ruleFrom } from '../../src/engine/sync/graph-repeat.ts';
import type { EventInput, Repeat } from '../../src/shared/types.ts';
import { connect } from '../support/graph-server.ts';

process.env.TZ = 'Australia/Sydney';
const DAY = 86_400_000, HOUR = 3_600_000, today = new Date(); today.setHours(0, 0, 0, 0);
const day = (n: number, h = 0) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + n, h).getTime(), weekday = (n: number) => new Date(day(n)).getDay();
const every = (p: Partial<Repeat>): Repeat => ({ every: 'week', interval: 1, days: [weekday(3)], nth: null, date: 1, month: 1, until: null, count: null, ...p });
const input = (accountId: string, p: Partial<EventInput> = {}): EventInput => ({ accountId, subject: 'Crew', location: 'Depot', notes: '', start: day(3, 9), end: day(3, 10), allDay: false, showAs: 'busy', category: '', reminderMinutes: 15, attendees: [], repeat: every({}), ...p });
const text = (n: number) => { const d = new Date(day(n)); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
async function ready(t: Parameters<typeof connect>[0]) {
  const c = await connect(t), pim = new Pim(c.store); await c.sync(); c.server.requests = [];
  const show = (from = 0, to = 60) => pim.events(day(from), day(to)).map(e => `${Math.round((e.start - day(0)) / DAY * 100) / 100} ${e.subject} ${e.location}`);
  /** What somebody who reads the whole calendar afresh would see. */
  const afresh = async () => { const mine = pim.events(day(0), day(500)).map(e => [e.start, e.end, e.subject, e.location, e.allDay]); c.store.setKv(`graph:${c.account}:calendar`, null); c.store.db.run('DELETE FROM events'); await c.sync(); assert.deepEqual(mine, pim.events(day(0), day(500)).map(e => [e.start, e.end, e.subject, e.location, e.allDay]), 'the server has the same'); };
  return Object.assign(c, { pim, show, afresh });
}

test('a series made here is the same series on the server, at the same time all year', async t => {
  const c = await ready(t), { pim, server } = c, e = pim.saveEvent(input(c.account)), before = pim.events(day(0), day(400)); assert.ok(before.length > 55);
  await c.sync(); const { body } = server.seen(/POST \/me\/events$/)[0]!;
  assert.deepEqual([body.start, body.recurrence], [{ dateTime: `${text(3)}T09:00:00`, timeZone: 'AUS Eastern Standard Time' }, { pattern: { type: 'weekly', daysOfWeek: [['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][weekday(3)]], firstDayOfWeek: 'monday', interval: 1 }, range: { startDate: text(3), type: 'noEnd' } }]);
  const after = pim.events(day(0), day(400)); assert.deepEqual(after.map(x => [x.start, x.end, x.subject, x.reminderMinutes]), before.map(x => [x.start, x.end, x.subject, x.reminderMinutes])); assert.ok(after.every(x => new Date(x.start).getHours() === 9 && x.seriesId === e.seriesId && x.repeat?.every === 'week'));
  assert.equal(pim.getEvent(e.id)!.start, e.start, 'a window that was open before still finds it'); assert.deepEqual([server.events.size, c.refused], [1, []]);
  server.requests = []; await c.sync(); assert.equal(pim.events(day(0), day(400)).length, before.length); await c.afresh();
});

test('dates changed and deleted before the server knew the series still reach it', async t => {
  const c = await ready(t), { pim, server } = c; pim.saveEvent(input(c.account)); const [, a, b] = pim.events(day(0), day(60));
  pim.saveEvent({ ...a!, location: 'Pool', start: a!.start + DAY, end: a!.end + DAY }); pim.deleteEvent(b!.id); const want = c.show();
  server.fail(/instances/, 'drop', 2); await assert.rejects(c.flush()); assert.deepEqual(c.show(), want); await c.sync();
  assert.deepEqual([c.show(), c.store.pendingOps(c.account), server.events.size, c.refused], [want, 0, 1, []]); await c.sync(); assert.deepEqual(c.show(), want); await c.afresh();
});

test('the whole series, this date and the rest, and single dates can all be changed', async t => {
  const c = await ready(t), { pim, server } = c, e = pim.saveEvent(input(c.account)); await c.sync(); const check = async (what: string) => { const want = c.show(); await c.sync(); assert.deepEqual([c.show(), c.refused], [want, []], what); await c.sync(); assert.deepEqual(c.show(), want, what); };
  server.requests = []; pim.saveEvent({ ...pim.eventSeries(e.id), subject: 'Team' }); await check('title'); assert.deepEqual(server.seen(/PATCH/).map(r => Object.keys(r.body)), [['subject']]); assert.equal(server.seen(/instances/).length, 0);
  pim.saveEvent({ ...pim.eventSeries(e.id), start: day(3, 14), end: day(3, 15), repeat: every({ days: [weekday(3), weekday(5)] }) }); await check('times'); assert.equal(c.show(0, 11).length, 3);
  const third = pim.events(day(0), day(60))[2]!; pim.saveEvent({ ...pim.eventSeries(third.id, true), location: 'Yard' }, 'following'); await check('this and following'); assert.equal(server.events.size, 2); assert.deepEqual(c.show(0, 13).map(x => x.split(' ').at(-1)), ['Depot', 'Depot', 'Yard', 'Yard']);
  const one = pim.events(day(0), day(60))[0]!; pim.saveEvent({ ...one, start: one.start + HOUR, end: one.end + HOUR }); await check('one date');
  assert.throws(() => pim.saveEvent({ ...one, start: one.start + 3 * DAY, end: one.end + 3 * DAY }), /stay between/);
  const later = pim.events(day(0), day(60))[5]!; pim.deleteEvent(later.id, 'following'); await check('the rest deleted'); assert.equal(c.show(0, 400).length, 5); pim.deleteEvent(pim.events(day(0), day(60))[3]!.id); await check('one deleted'); await c.afresh();
  pim.deleteEvent(pim.events(day(0), day(60))[0]!.seriesId!); await check('a series deleted'); assert.equal(server.events.size, 1);
});

test('a single event can start to repeat, and stop again', async t => {
  const c = await ready(t), { pim } = c, e = pim.saveEvent(input(c.account, { repeat: null })); await c.sync();
  const first = pim.saveEvent({ ...e, repeat: every({ every: 'day', count: 4 }) }); await c.sync(); assert.deepEqual([c.show().length, c.refused], [4, []]);
  pim.saveEvent({ ...pim.eventSeries(first.id), repeat: null }); await c.sync(); await c.sync(); assert.deepEqual([c.show().length, pim.events(day(0), day(60))[0]!.recurring, c.refused], [1, false, []]); await c.afresh();
});

test('whole days repeat as whole days', async t => {
  const c = await ready(t), { pim } = c; pim.saveEvent(input(c.account, { allDay: true, start: day(3), end: day(4), repeat: every({ every: 'month', date: new Date(day(3)).getDate() }) })); const want = pim.events(day(0), day(400)).map(e => [e.start, e.end]);
  await c.sync(); assert.deepEqual([pim.events(day(0), day(400)).map(e => [e.start, e.end]), c.refused], [want, []]); await c.afresh();
});

test('a series made elsewhere: whole days stay days, and its rule and time zone are known here', async t => {
  const c = await ready(t), { pim, server } = c, flat = (n: number) => ({ dateTime: `${text(n)}T00:00:00`, timeZone: 'UTC' }), monday = Array.from({ length: 7 }, (_, i) => i + 1).find(n => weekday(n) === 1)!;
  server.addEvent({ subject: 'Bins', isAllDay: true, start: flat(monday), end: flat(monday + 1), recurrence: { pattern: { type: 'weekly', interval: 2, daysOfWeek: ['monday'] }, range: { type: 'noEnd', startDate: text(monday) } } });
  const k = server.addEvent({ subject: 'Call', isOrganizer: false, responseStatus: { response: 'notResponded' }, start: { dateTime: `${text(monday)}T09:00:00`, timeZone: 'Eastern Standard Time' }, end: { dateTime: `${text(monday)}T10:00:00`, timeZone: 'Eastern Standard Time' }, recurrence: { pattern: { type: 'daily', interval: 1 }, range: { type: 'numbered', startDate: text(monday), numberOfOccurrences: 5 } } });
  await c.sync(); const all = pim.events(day(0), day(40)), bins = all.filter(e => e.subject === 'Bins'), calls = all.filter(e => e.subject === 'Call');
  assert.deepEqual(bins.slice(0, 2).map(e => [e.allDay, e.start, e.end]), [[true, day(monday), day(monday + 1)], [true, day(monday + 14), day(monday + 15)]]);
  const s = pim.eventSeries(calls[2]!.id, true); assert.deepEqual([s.repeat!.count, s.repeat!.every, s.zone, s.response, calls.length], [3, 'day', 'America/New_York', 'none', 5]);
  server.changeOccurrence(k, Number(text(monday + 1).replace(/-/g, '')), { isCancelled: true }); await c.sync(); assert.deepEqual(pim.events(day(0), day(40)).filter(e => e.subject === 'Call').map(e => e.cancelled), [false, true, false, false, false]);
});

test('a change to a series that the server refuses is put back as it was', async t => {
  const c = await ready(t), { pim, server } = c, e = pim.saveEvent(input(c.account)); await c.sync(); const was = c.show(), no = () => server.fail(/PATCH/, { status: 403, body: { error: { code: 'ErrorAccessDenied' } } });
  no(); pim.saveEvent({ ...pim.eventSeries(e.id), start: day(3, 14), end: day(3, 15) }); await c.sync(); assert.deepEqual(c.show(), was);
  no(); pim.deleteEvent(pim.events(day(0), day(60))[3]!.id, 'following'); await c.sync(); await c.sync(); assert.deepEqual(c.show(), was); assert.equal(c.refused.length, 2);
});

test('Microsoft\'s patterns and our rules say the same', () => {
  const start = Date.parse('2027-03-09T00:00:00Z'), row = (rule: string) => ({ rule, start, end: start + HOUR, all_day: 0, zone: 'Australia/Sydney', skip: '[]' });
  for (const [pattern, range] of [
    [{ type: 'daily', interval: 2 }, { type: 'noEnd' }], [{ type: 'weekly', interval: 2, daysOfWeek: ['tuesday', 'friday'], firstDayOfWeek: 'sunday' }, { type: 'endDate', endDate: '2027-06-30' }], [{ type: 'absoluteMonthly', interval: 1, dayOfMonth: 31 }, { type: 'numbered', numberOfOccurrences: 7 }],
    [{ type: 'relativeMonthly', interval: 3, daysOfWeek: ['tuesday'], index: 'second' }, { type: 'noEnd' }], [{ type: 'relativeMonthly', interval: 1, daysOfWeek: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], index: 'last' }, { type: 'noEnd' }],
    [{ type: 'absoluteYearly', interval: 1, dayOfMonth: 9, month: 3 }, { type: 'noEnd' }], [{ type: 'relativeYearly', interval: 1, daysOfWeek: ['thursday'], index: 'fourth', month: 11 }, { type: 'noEnd' }],
  ] as [any, any][]) {
    const back = recurrenceOf(row(ruleFrom({ pattern: { ...pattern, month: pattern.month ?? 0, dayOfMonth: pattern.dayOfMonth ?? 0, daysOfWeek: pattern.daysOfWeek ?? [], index: pattern.index ?? 'first' }, range: { startDate: '2027-03-09', endDate: '0001-01-01', numberOfOccurrences: 0, recurrenceTimeZone: 'AUS Eastern Standard Time', ...range } })!));
    assert.deepEqual(back, { pattern, range: { startDate: '2027-03-09', ...range } });
  }
  assert.equal(ruleFrom({ pattern: { type: 'lunar' } }), null);
  const odd = { pattern: { type: 'daily', interval: 1 }, range: { type: 'noEnd', startDate: '2027-03-09' } }; assert.deepEqual(recurrenceOf(row('FREQ=MONTHLY;BYMONTHDAY=1,15;UNTIL=20270401'), odd), { pattern: odd.pattern, range: { startDate: '2027-03-09', type: 'endDate', endDate: '2027-04-01' } });
});
