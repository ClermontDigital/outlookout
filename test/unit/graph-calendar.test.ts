import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { MailError } from '../../src/engine/provider.ts';
import { Pim } from '../../src/engine/store/pim.ts';
import { dayOf } from '../../src/engine/sync/graph-pim.ts';
import type { EventInput } from '../../src/shared/types.ts';
import { connect } from '../support/graph-server.ts';

const DAY = 86_400_000, HOUR = 3_600_000, today = new Date(); today.setHours(0, 0, 0, 0);
const day = (n: number, h = 0) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + n, h).getTime();
const utc = (t: number) => ({ dateTime: new Date(t).toISOString().slice(0, 19), timeZone: 'UTC' });
const span = (t: number, ms = HOUR) => ({ start: utc(t), end: utc(t + ms) });
const input = (accountId: string, p: Partial<EventInput> = {}): EventInput => ({ accountId, subject: 'Budget', location: '', notes: '', start: day(3, 9), end: day(3, 10), allDay: false, showAs: 'busy', category: '', reminderMinutes: 15, attendees: [], ...p });

test('calendar: single events, all-day events and people come across', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store), person = (n: string, r: string, type = 'required') => ({ type, status: { response: r }, emailAddress: { name: n, address: `${n.toLowerCase()}@x.co` } });
  server.addEvent({ subject: 'Review', ...span(day(2, 9)), location: { displayName: 'Room 4' }, body: { contentType: 'html', content: '<p>Bring <b>notes</b></p>' }, categories: ['Red'], showAs: 'workingElsewhere', isOrganizer: false, organizer: { emailAddress: { name: 'Jo', address: 'jo@x.co' } }, attendees: [person('Jo', 'organizer'), person('Al', 'tentativelyAccepted'), person('Bo', 'notResponded')], reminderMinutesBeforeStart: 30 });
  const date = (n: number) => { const d = new Date(day(n)); return { dateTime: new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())).toISOString().slice(0, 19), timeZone: 'UTC' }; };
  server.addEvent({ subject: 'Holiday', isAllDay: true, start: date(5), end: date(7), isReminderOn: false, showAs: 'oof' });
  server.addEvent({ subject: 'Long ago', ...span(day(-400)) }); server.addEvent({ subject: 'Far off', ...span(day(900)) });
  await c.sync();
  const [a, b, ...more] = pim.events(day(-500), day(1000));
  assert.equal(more.length, 0);
  assert.deepEqual([a!.subject, a!.start, a!.end, a!.location, a!.notes, a!.category, a!.showAs, a!.reminderMinutes, a!.organizer, a!.isMeeting, a!.attendees.map(x => x.response)], ['Review', day(2, 9), day(2, 10), 'Room 4', 'Bring notes', 'Red', 'elsewhere', 30, 'jo@x.co', true, ['organizer', 'tentative', 'none']]);
  assert.deepEqual([b!.subject, b!.allDay, b!.start, b!.end, b!.reminderMinutes, b!.isMeeting], ['Holiday', true, day(5), day(7), null, false]);
  server.requests = []; await c.sync(); assert.equal(server.seen(/calendarView/).length, 1);
});

test('calendar: a repeating meeting with one moved, one cancelled, then changed and deleted', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store), k = server.addEvent({ subject: 'Stand-up', location: { displayName: 'Hall' }, ...span(day(-1, 9), HOUR / 2) }, { every: 1, count: 30 });
  server.changeOccurrence(k, 3, { subject: 'Stand-up (late)', ...span(day(2, 14)) }); server.cancelOccurrence(k, 5);
  await c.sync();
  const show = () => pim.events(day(-10), day(100)), all = show();
  assert.equal(all.length, 29); assert.ok(all.every(e => e.recurring)); assert.deepEqual([all[0]!.subject, all[0]!.location, all[0]!.start, all[0]!.reminderMinutes], ['Stand-up', 'Hall', day(-1, 9), 15]);
  assert.deepEqual(all.filter(e => e.subject.includes('late')).map(e => e.start), [day(2, 14)]); assert.ok(!all.some(e => e.start === day(4, 9)));
  server.changeEvent(k, { subject: 'Huddle' }); server.cancelOccurrence(k, 6); await c.sync();
  assert.deepEqual([show().length, show()[0]!.subject, show().filter(e => e.subject === 'Huddle').length], [28, 'Huddle', 27]);
  server.dropEvent(k); await c.sync(); assert.equal(show().length, 0);
});

test('calendar: a series changed outside our dates stays, and one moved out of them goes', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store), old = server.addEvent({ subject: 'Class', ...span(day(-240, 9)) }, { every: 7, count: 60 }), gone = server.addEvent({ subject: 'Trip', ...span(day(10)) });
  await c.sync(); const n = pim.events(day(-300), day(600)).filter(e => e.subject === 'Class').length; assert.ok(n > 40 && n < 60, `${n}`);
  server.changeOccurrence(old, 0, { subject: 'First class', ...span(day(-240, 11)) }); server.changeEvent(gone, span(day(800))); await c.sync();
  assert.equal(pim.events(day(-300), day(600)).length, n); assert.ok(pim.events(day(-300), day(600)).every(e => e.subject === 'Class'));
});

test('calendar: starts over when the server forgets our place or the window has aged', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store), [a, b] = [server.addEvent({ subject: 'A', ...span(day(1)) }), server.addEvent({ subject: 'B', ...span(day(2)) })];
  await c.sync(); const id = pim.events(day(0), day(9))[1]!.id;
  server.forgetTokens(); server.dropEvent(a); await c.sync(); assert.deepEqual(pim.events(day(0), day(9)).map(e => [e.id, e.subject]), [[id, 'B']]);
  const key = `graph:${c.account}:calendar`, at = JSON.parse(c.store.kv(key)!); c.store.setKv(key, JSON.stringify({ ...at, made: Date.now() - 31 * DAY })); server.dropEvent(b); server.requests = []; await c.sync();
  assert.ok(server.seen(/startDateTime/).length > 0); assert.equal(pim.events(day(0), day(9)).length, 0);
});

test('calendar: what you add, change and delete reaches the server, once', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store); await c.sync();
  const e = pim.saveEvent(input(c.account, { subject: 'Lunch', notes: 'At <noon>', attendees: [{ name: 'Al', address: 'al@x.co', response: 'none' }], reminderMinutes: null, showAs: 'elsewhere' }));
  server.fail(/POST \/me\/events$/, 'lose', 2); await assert.rejects(c.flush()); assert.equal(server.events.size, 1); await c.sync();
  assert.equal(server.events.size, 1); const [s] = server.events.values(), p = s!.props;
  assert.deepEqual([p.subject, Date.parse(`${p.start.dateTime}Z`), p.showAs, p.isReminderOn, p.attendees[0].emailAddress.address, p.attendees[0].type, p.body.content], ['Lunch', day(3, 9), 'workingElsewhere', false, 'al@x.co', 'required', 'At <noon>']);
  p.attendees[0].type = 'optional'; server.requests = [];
  pim.saveEvent({ ...e, start: day(3, 12), end: day(3, 13) }); await c.sync();
  assert.deepEqual(Object.keys(server.seen(/PATCH/)[0]!.body).sort(), ['end', 'isAllDay', 'start'], 'sends only what changed, so nobody is mailed for nothing');
  pim.saveEvent({ ...e, start: day(3, 12), end: day(3, 13), attendees: [...e.attendees, { name: 'Bo', address: 'bo@x.co', response: 'none' }] }); await c.sync();
  assert.deepEqual(s!.props.attendees.map((a: any) => a.type), ['optional', 'required']);
  assert.deepEqual(pim.events(day(0), day(9)).map(x => [x.id, x.start, x.attendees.length]), [[e.id, day(3, 12), 2]]);
  pim.deleteEvent(e.id); await c.sync(); assert.equal(server.events.size, 0); assert.equal(pim.events(day(0), day(9)).length, 0); assert.deepEqual(c.refused, []);
});

test('calendar: a change the server refuses is put back as it was', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store); server.addEvent({ subject: 'Theirs', ...span(day(1)) }); await c.sync();
  pim.saveEvent({ ...pim.events(day(0), day(9))[0]!, subject: 'Mine' }); server.fail(/PATCH/, { status: 403, body: { error: { code: 'ErrorAccessDenied' } } });
  await c.sync(); assert.equal(c.refused.length, 1); assert.deepEqual(pim.events(day(0), day(9)).map(e => e.subject), ['Theirs']);
});

test('calendar: a repeated request the server calls a duplicate is matched up, not dropped', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store); server.sameTransaction = 'refuse'; await c.sync();
  const e = pim.saveEvent(input(c.account)); server.fail(/POST \/me\/events$/, 'lose'); await c.sync();
  assert.equal(server.seen(/POST \/me\/events$/).length, 2);
  assert.deepEqual([server.events.size, pim.events(day(0), day(9)).map(x => x.id), c.store.pendingOps(c.account)], [1, [e.id], 0]);
});

test('calendar: whole days stay whole days in the mailbox\'s own time zone', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store); await c.sync();
  const e = pim.saveEvent(input(c.account, { allDay: true, start: day(4), end: day(5) })); await c.sync();
  const { start } = server.seen(/POST \/me\/events/)[0]!.body, d = new Date(day(4));
  assert.deepEqual([start.timeZone, start.dateTime], ['AUS Eastern Standard Time', `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T00:00:00`]);
  assert.deepEqual(pim.events(day(0), day(9)).map(x => [x.id, x.allDay, x.start, x.end]), [[e.id, true, day(4), day(5)]]);
  // However the server words it, the day is the same.
  const iso = (x: number) => ({ dateTime: new Date(x).toISOString().slice(0, 19) });
  for (const x of [day(4), Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())]) assert.equal(dayOf(iso(x)), day(4));
});

test('invitations: an answer whose confirmation was lost on the way is not given a second time', async t => {
  const c = await connect(t), { server } = c, k = server.addEvent({ subject: 'A', ...span(day(1)), isOrganizer: false, organizer: { emailAddress: { name: 'Jo', address: 'jo@x.co' } }, showAs: 'tentative' });
  await c.sync(); c.store.queue(c.account, 'event-respond', null, null, { uid: `uid-${k}`, response: 'accepted' });
  server.fail(/POST \/me\/events\/[^/]+\/accept$/, 'lose'); await assert.rejects(c.flush()); assert.equal(c.store.pendingOps(c.account), 1);
  await c.sync(); assert.deepEqual(server.answers, [{ event: k, how: 'accept' }]); assert.equal(c.store.pendingOps(c.account), 0);
});

test('calendar: editing the notes of an online meeting keeps the way in', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store), k = server.addEvent({ subject: 'Call', ...span(day(1)), isOnlineMeeting: true, body: { contentType: 'html', content: '<p>Agenda</p><div>________________</div><a href="https://join.example/1">Join</a>' } });
  await c.sync(); const [e] = pim.events(day(0), day(9)); pim.saveEvent({ ...e!, notes: 'New <agenda>' }); await c.sync();
  const { content } = server.events.get(k)!.props.body; assert.match(content, /New &#60;agenda&#62;/); assert.match(content, /join\.example\/1/);
});

test('invitations: accept, tentative and decline, found by the invitation\'s own id', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store), invite = (n: string, d: number) => server.addEvent({ subject: n, ...span(day(d)), isOrganizer: false, organizer: { emailAddress: { name: 'Jo', address: 'jo@x.co' } }, showAs: 'tentative' });
  const [a, b] = [invite('A', 1), invite('B', 2)]; await c.sync(); const late = invite('C', 3);
  for (const [k, response] of [[a, 'accepted'], [b, 'declined'], [late, 'tentative'], ['nothing', 'accepted']]) c.store.queue(c.account, 'event-respond', null, null, { uid: `uid-${k}`, response });
  await c.sync(); assert.deepEqual(server.answers, [{ event: a, how: 'accept' }, { event: b, how: 'decline' }, { event: late, how: 'tentativelyAccept' }]);
  assert.deepEqual(pim.events(day(0), day(9)).map(e => [e.subject, e.showAs]), [['A', 'busy'], ['C', 'tentative']]); assert.equal(c.store.pendingOps(c.account), 0);
});

for (const named of [true, false]) test(`contacts, ${named ? 'main folder found by name' : 'main folder found by its contents'}`, async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store); server.namedContacts = named; server.contacts.set('friends', { log: [], items: new Map() });
  const k = server.putItem('contacts', 'contacts-main', { displayName: 'Ann Lee', companyName: 'Fabrikam', jobTitle: 'CFO', emailAddresses: [{ address: 'ann@x.co' }, { address: 'ann@home.net' }], businessPhones: ['1'], mobilePhone: '2', homePhones: ['3'], businessAddress: { street: '1 High St', city: 'Hobart', state: 'TAS', postalCode: '7000', countryOrRegion: 'Australia' }, personalNotes: 'n' }), f = server.putItem('contacts', 'friends', { displayName: 'Zed', emailAddresses: [] });
  await c.sync(); const names = () => pim.contacts().map(x => x.name), [ann] = pim.contacts();
  assert.deepEqual(names(), ['Ann Lee', 'Zed']); assert.deepEqual([ann!.company, ann!.title, ann!.emails, ann!.phones.map(p => p.label[0] + p.number), ann!.address], ['Fabrikam', 'CFO', ['ann@x.co', 'ann@home.net'], ['B1', 'M2', 'H3'], '1 High St\nHobart TAS 7000\nAustralia']);
  server.putItem('contacts', 'contacts-main', { jobTitle: 'CEO' }, k); server.dropItem('contacts', f); await c.sync(); // only the title is mentioned
  assert.deepEqual([names(), pim.contacts()[0]!.title, pim.contacts()[0]!.company], [['Ann Lee'], 'CEO', 'Fabrikam']);
  server.requests = []; pim.saveContact({ ...pim.contacts()[0]!, phones: [{ label: 'Mobile', number: '9' }] });
  const made = pim.saveContact({ accountId: c.account, name: 'New', company: '', title: '', emails: ['new@x.co'], phones: [], address: 'Somewhere', notes: '' });
  server.fail(/POST \/me\/contacts$/, 'lose'); await assert.rejects(c.flush()); await c.sync();
  const main = server.contacts.get('contacts-main')!.items; assert.equal(main.size, 2);
  assert.deepEqual([main.get(k)!.mobilePhone, main.get(k)!.businessPhones, main.get(k)!.businessAddress.city], ['9', [], 'Hobart']); assert.ok(!('businessAddress' in server.seen(/PATCH/)[0]!.body));
  assert.deepEqual(names(), ['Ann Lee', 'New']); assert.equal(pim.contacts()[1]!.id, made.id);
  server.forgetTokens(); server.dropItem('contacts', k); await c.sync(); assert.deepEqual(names(), ['New']);
  pim.deleteContact(made.id); await c.sync(); assert.equal(main.size, 0); assert.deepEqual(c.refused, []);
});

test('a day set in another part of the world is the same day here', () => {
  const zones = ['America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Asia/Singapore', 'Australia/Sydney', 'Pacific/Auckland', 'Pacific/Chatham', 'Pacific/Honolulu'];
  // Midnight on 25 December and on 25 June, in each of these places.
  const script = `const { dayOf } = await import('${new URL('../../src/engine/sync/graph-pim.ts', import.meta.url).href}');
    const midnight = (zone, day) => { for (let t = Date.parse(day + 'T00:00Z') - 14 * 3600000; ; t += 900000) if (new Intl.DateTimeFormat('sv', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' }).format(t) === day + ' 00:00') return t; };
    const out = []; for (const day of ['2026-12-25', '2027-06-25']) for (const zone of ${JSON.stringify(zones)}) { const d = new Date(dayOf({ dateTime: new Date(midnight(zone, day)).toISOString().slice(0, 19) + '.0000000', timeZone: 'UTC' })), got = new Intl.DateTimeFormat('sv').format(d); if (got !== day || d.getHours()) out.push([zone, day, got]); }
    console.log(JSON.stringify(out));`;
  for (const here of zones) assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { env: { ...process.env, TZ: here } }).toString()), [], here);
});

test('contacts: one moved to another list elsewhere stays, one deleted goes', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store), names = () => pim.contacts().map(p => p.name).sort(); server.contacts.set('friends', { log: [], items: new Map() });
  server.putItem('contacts', 'contacts-main', { displayName: 'Zed', emailAddresses: [] });
  const k = server.putItem('contacts', 'friends', { displayName: 'Ann', emailAddresses: [{ address: 'ann@x.co' }] }); await c.sync(); assert.deepEqual(names(), ['Ann', 'Zed']);
  const move = (from: string, to: string) => { const x = { ...server.contacts.get(from)!.items.get(k)! }; server.dropItem('contacts', k); server.putItem('contacts', to, x, k); };
  move('friends', 'contacts-main'); await c.sync(); assert.deepEqual(names(), ['Ann', 'Zed']);
  move('contacts-main', 'friends'); await c.sync(); assert.deepEqual(names(), ['Ann', 'Zed']);
  // Also when everything has to be read again, and when the answer about it is late.
  move('friends', 'contacts-main'); server.forgetTokens(); await c.sync(); assert.deepEqual(names(), ['Ann', 'Zed']);
  move('contacts-main', 'friends'); server.fail(/GET \/me\/contacts\/AAk/, { status: 500, body: { error: { code: 'generalException' } } }, 9); await assert.rejects(c.sync()); server.faults = [];
  assert.deepEqual(names(), ['Ann', 'Zed']); await c.sync(); assert.deepEqual(names(), ['Ann', 'Zed']);
  server.dropItem('contacts', k); await c.sync(); assert.deepEqual(names(), ['Zed']);
});

test('tasks: lists, due dates, notes and completion in both directions', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store), list = server.lists.get('list-main')!; server.lists.set('home', { log: [], items: new Map(), name: 'Home', known: 'none' });
  const d = new Date(day(2)), k = server.putItem('lists', 'home', { title: 'Paint', status: 'notStarted', importance: 'high', body: { contentType: 'text', content: 'Blue' }, dueDateTime: { dateTime: new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())).toISOString().slice(0, 19), timeZone: 'UTC' } });
  server.putItem('lists', 'list-flagged', { title: 'A flagged message', status: 'notStarted' });
  await c.sync(); const [p, ...more] = pim.tasks(); assert.equal(more.length, 0); assert.deepEqual([p!.subject, p!.due, p!.done, p!.importance, p!.notes], ['Paint', day(2), false, 2, 'Blue']);
  server.putItem('lists', 'home', { status: 'completed' }, k); await c.sync(); assert.deepEqual([pim.tasks()[0]!.done, pim.tasks()[0]!.subject], [true, 'Paint']);
  const made = pim.saveTask({ accountId: c.account, subject: 'Call <Jo>', notes: '', due: day(1), done: false, importance: 1 }); server.fail(/POST .*tasks$/, 'lose'); await assert.rejects(c.flush()); await c.sync();
  assert.equal(list.items.size, 1); const s = () => [...list.items.values()][0]!; assert.deepEqual([s().title, s().dueDateTime.timeZone], ['Call <Jo>', 'AUS Eastern Standard Time']);
  pim.saveTask({ ...pim.tasks().find(x => x.id === made.id)!, notes: 'a < b\nc', done: true, due: null }); await c.sync();
  assert.deepEqual([s().status, s().dueDateTime, s().body.content], ['completed', null, 'a &#60; b<br>c']); assert.equal(pim.tasks().find(x => x.id === made.id)!.notes, 'a < b\nc');
  pim.deleteTask(made.id); await c.sync(); assert.equal(list.items.size, 0); assert.equal(pim.tasks().length, 1); assert.deepEqual(c.refused, []);
});

test('tasks: one that turns up in another list is not taken for deleted', async t => {
  const c = await connect(t), { server } = c, pim = new Pim(c.store); server.lists.set('home', { log: [], items: new Map(), name: 'Home', known: 'none' });
  const k = server.putItem('lists', 'home', { title: 'Paint', status: 'notStarted' }); await c.sync();
  const x = { ...server.lists.get('home')!.items.get(k)! }; server.dropItem('lists', k); server.putItem('lists', 'list-main', x, k); await c.sync(); assert.deepEqual(pim.tasks().map(p => p.subject), ['Paint']);
  server.dropItem('lists', k); await c.sync(); assert.deepEqual(pim.tasks(), []);
});

test('no licence for calendar, contacts or To Do: mail still works', async t => {
  const c = await connect(t), { server } = c, k = server.add('drafts'); server.fail(/calendarView|contact|todo/, { status: 403, body: { error: { code: 'ErrorAccessDenied' } } }, Infinity);
  const log = console.error; console.error = () => {}; t.after(() => { console.error = log; });
  await c.sync(); assert.ok(c.msg(k));
  server.fail(/./, { status: 401, body: { error: { code: 'InvalidAuthenticationToken' } } }, Infinity); await assert.rejects(c.sync(), (e: MailError) => e.kind === 'auth');
});
