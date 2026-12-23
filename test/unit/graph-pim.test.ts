import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { Pim, type RemoteEvent } from '../../src/engine/store/pim.ts';
import type { EventInput } from '../../src/shared/types.ts';

const open: (() => void)[] = [];
after(() => { for (const f of open) f(); });
function fresh(kind: 'graph' | 'imap' = 'graph') {
  const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-pim-')), store = new MailStore(dir);
  open.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const account = store.addAccount({ kind, email: 'me@contoso.com', name: 'Me', config: {} });
  return { store, account, pim: new Pim(store), ops: () => store.db.all<Record<string, any>>("SELECT kind, remote_key, payload FROM ops ORDER BY id").map(o => ({ kind: o.kind, key: o.remote_key, ...JSON.parse(o.payload) })) };
}
const at = (d: number, h = 0, m = 0) => new Date(2027, 2, d, h, m).getTime(), MIN = 60_000;
const input = (accountId: string, p: Partial<EventInput> = {}): EventInput => ({ accountId, subject: 'Budget', location: 'Room 2', notes: '', start: at(3, 9), end: at(3, 10), allDay: false, showAs: 'busy', category: '', reminderMinutes: 15, attendees: [], ...p });
const remote = (p: Partial<RemoteEvent>): RemoteEvent => ({ remoteId: 'e1', uid: null, masterId: null, kind: 'single', subject: 'S', location: '', notes: '', start: at(3, 9), end: at(3, 10), allDay: false, showAs: 'busy', category: '', reminderMinutes: 15, attendees: [], organizer: 'x@y.z', isMeeting: false, ...p });

test('saves events here and queues only what changed for the server', () => {
  const { pim, account, ops } = fresh();
  const e = pim.saveEvent(input(account, { attendees: [{ name: 'Jo', address: 'jo@x.co', response: 'none' }] }));
  assert.deepEqual([e.subject, e.isMeeting, e.recurring, e.organizer], ['Budget', true, false, 'me@contoso.com']);
  pim.link('event', e.id, 'srv');
  pim.saveEvent({ ...e, location: 'Room 9' });
  pim.saveEvent({ ...e, location: 'Room 9' });
  assert.deepEqual(ops(), [{ kind: 'event-save', key: null, id: e.id }, { kind: 'event-save', key: 'srv', id: e.id, fields: ['location'] }]);
  pim.deleteEvent(e.id);
  assert.deepEqual(ops().at(-1), { kind: 'event-delete', key: 'srv', id: e.id, listId: null });
  assert.equal(pim.events(at(1), at(9)).length, 0);
  assert.throws(() => pim.saveEvent(input(account, { end: at(2) })), /before it starts/);
});

test('mail-only accounts keep their calendar on this computer', () => {
  const { pim, account, ops } = fresh('imap');
  const e = pim.saveEvent(input(account)), t = pim.saveTask({ accountId: account, subject: 'Call', notes: '', due: null, done: false, importance: 1 });
  pim.saveContact({ accountId: account, name: 'Jo', company: '', title: '', emails: [], phones: [], address: '', notes: '' });
  pim.deleteEvent(e.id); pim.deleteTask(t.id);
  assert.deepEqual(ops(), []);
});

test('occurrences take their details from the series until one is changed', () => {
  const { pim, account } = fresh(), blank = { subject: null, location: '', reminderMinutes: null, kind: 'occurrence' as const, masterId: 'm' };
  pim.putEvents(account, [remote({ remoteId: 'o1', ...blank }), remote({ remoteId: 'o2', ...blank, start: at(10, 9), end: at(10, 10) }), remote({ remoteId: 'm', kind: 'master', subject: 'Stand-up', location: 'Hall', attendees: [{ name: 'A', address: 'a@b.c', response: 'accepted' }] })]);
  const [a, b] = pim.events(at(1), at(20));
  assert.deepEqual([a!.subject, a!.location, a!.recurring, a!.reminderMinutes, a!.attendees.length, a!.start, b!.start], ['Stand-up', 'Hall', true, 15, 1, at(3, 9), at(10, 9)]);
  const c = pim.saveEvent({ ...b!, start: at(10, 11), end: at(10, 12) });
  assert.deepEqual([c.subject, c.location, c.recurring, c.start], ['Stand-up', 'Hall', true, at(10, 11)]);
  pim.putEvents(account, [remote({ remoteId: 'm', kind: 'master', subject: 'Huddle' })]);
  assert.deepEqual(pim.events(at(1), at(20)).map(e => e.subject), ['Huddle', 'Stand-up']);
  pim.drop('event', account, ['m']);
  assert.equal(pim.events(at(1), at(20)).length, 0);
});

test('changes waiting to be sent are not overwritten or brought back', () => {
  const { pim, account, store } = fresh();
  pim.putEvents(account, [remote({ remoteId: 'a' }), remote({ remoteId: 'b' })]);
  const [a, b] = pim.events(at(1), at(9));
  pim.saveEvent({ ...a!, subject: 'Mine' }); pim.deleteEvent(b!.id);
  pim.putEvents(account, [remote({ remoteId: 'a', subject: 'Theirs' }), remote({ remoteId: 'b' })]);
  pim.keepOnly('event', account, new Set());
  assert.deepEqual(pim.events(at(1), at(9)).map(e => e.subject), ['Mine']);
  const op = store.nextOp(account)!;
  pim.putEvents(account, [remote({ remoteId: 'a', subject: 'Agreed' })], op.id);
  assert.deepEqual(pim.events(at(1), at(9)).map(e => e.subject), ['Agreed']);
});

test('the range includes anything touching it, and moments with no length', () => {
  const { pim, account } = fresh('imap');
  for (const [subject, start, end] of [['before', at(2, 9), at(3)], ['into', at(2, 23), at(3, 1)], ['moment', at(3), at(3)], ['all', at(1), at(9)], ['after', at(4), at(4, 1)]] as const) pim.saveEvent(input(account, { subject, start, end }));
  assert.deepEqual(pim.events(at(3), at(4)).map(e => e.subject), ['all', 'into', 'moment']);
});

test('reminders stay until they are dealt with, come up again after a change of time, and can wait', () => {
  const { pim, account } = fresh(), due = (now: number) => pim.dueReminders(now).map(x => x.id);
  const e = pim.saveEvent(input(account)); pim.saveEvent(input(account, { subject: 'No reminder', reminderMinutes: null }));
  assert.deepEqual([due(at(3, 8, 44)), due(at(3, 8, 45)), due(at(3, 8, 46))], [[], [e.id], [e.id]]);
  pim.remind(e.id, at(3, 8, 55)); assert.deepEqual([due(at(3, 8, 54)), due(at(3, 8, 55))], [[], [e.id]]);
  pim.saveEvent({ ...e, location: 'Room 9' }); assert.deepEqual(due(at(3, 8, 54)), [], 'a new room is no reason to ask again');
  pim.remind(e.id, null); assert.deepEqual(due(at(3, 9)), []);
  pim.saveEvent({ ...e, start: at(3, 11), end: at(3, 12) }); assert.deepEqual([due(at(3, 10, 44)), due(at(3, 10, 45))], [[], [e.id]]);
  assert.deepEqual([due(at(20)), due(at(3) + 40 * 86_400_000)], [[e.id], []], 'missed ones are still there after a holiday, but not for ever');
});

test('no reminders for what was already over when it came', () => {
  const { pim, account } = fresh(), ago = (h: number) => Date.now() - h * 3_600_000;
  pim.putEvents(account, [remote({ start: ago(30), end: ago(29) }), remote({ remoteId: 'e2', subject: 'Now', start: ago(0.1), end: ago(-1) })]); pim.saveEvent(input(account, { start: ago(5), end: ago(4) }));
  assert.deepEqual(pim.dueReminders(Date.now()).map(e => e.subject), ['Now']);
});

test('groups: everyone once, a name of its own, and undoing a delete never replaces a newer group', () => {
  const { pim, store } = fresh('imap'), p = (address: string, name = '') => ({ name, address }), names = () => pim.groups().map(g => g.name).sort();
  const crew = pim.saveGroup({ name: '  Field   crew ', members: [p('ana@example.com', 'Ana'), p(' ANA@example.com '), p('ben@example.com')] });
  assert.equal(crew.name, 'Field crew'); assert.deepEqual(crew.members.map(m => m.address), ['ANA@example.com', 'ben@example.com']);
  assert.throws(() => pim.saveGroup({ name: 'field CREW', members: [p('x@example.com')] }), /already a group called/); assert.throws(() => pim.saveGroup({ name: ' ', members: [p('x@example.com')] }), /a name/); assert.throws(() => pim.saveGroup({ name: 'Nobody', members: [p(' ')] }), /at least one person/);
  assert.equal(pim.saveGroup({ ...crew, name: 'Field Crew' }).id, crew.id); assert.deepEqual(names(), ['Field Crew']);
  pim.deleteGroup(crew.id); const next = pim.saveGroup({ name: 'Family', members: [p('x@example.com')] }); assert.notEqual(next.id, crew.id);
  pim.saveGroup(crew); assert.deepEqual(names(), ['Family', 'Field crew']); assert.ok(!store.nextOp(store.accounts().find(a => a.kind === 'imap')!.id), 'nothing for the server');
});

test('suggestions put the people written to most first and merge contacts', () => {
  const { pim, store, account } = fresh();
  for (let i = 0; i < 9; i++) store.remember({ name: 'Dana Swope', address: 'dana@contoso.com' });
  store.remember({ name: '', address: 'dan@other.org' });
  const c = (name: string, emails: string[]) => pim.saveContact({ accountId: account, name, company: 'Contoso', title: '', emails, phones: [{ label: 'Mobile', number: ' 0400 ' }, { label: 'Home', number: '' }], address: '', notes: '' });
  c('Dana S.', ['Dana@contoso.com', 'dana@home.net']); c('Adi Danby', ['adi@x.co']); c('100% Pure', []);
  assert.deepEqual(pim.suggest('dan').map(a => a.address), ['Dana@contoso.com', 'dan@other.org', 'adi@x.co', 'dana@home.net']);
  assert.deepEqual(pim.suggest('swope').map(a => a.address), ['dana@contoso.com']);
  assert.deepEqual([pim.suggest(''), pim.suggest('%'), pim.suggest('_')], [[], [], []]);
  assert.deepEqual(pim.contacts('dan contoso').map(x => x.name), ['Adi Danby', 'Dana S.']);
  assert.deepEqual(pim.contacts('100%').map(x => x.phones), [[{ label: 'Mobile', number: '0400' }]]);
});

test('flagged mail appears among tasks and can be finished from there', () => {
  const { pim, store, account } = fresh('imap'), inbox = store.role(account, 'inbox').id;
  const m = store.insert(account, inbox, { subject: 'Sign this', from: { name: 'Jo', address: 'jo@x.co' }, to: [], received: 1, size: 1, isRead: true, flag: 1, hasAttachments: false });
  const t = pim.saveTask({ accountId: account, subject: 'Call', notes: '', due: at(5), done: false, importance: 2 });
  assert.deepEqual(pim.tasks().map(x => [x.subject, x.messageId]), [['Call', null], ['Sign this', m]]);
  store.setFlag([m], 1, { flagStart: at(4), flagDue: at(6) }); assert.equal(pim.tasks()[1]!.due, new Date(at(6)).setHours(0, 0, 0, 0));
  const done = pim.saveTask({ ...pim.tasks()[1]!, done: true });
  assert.deepEqual([done.done, store.message(m)!.flag], [true, 2]);
  pim.saveTask({ ...done, done: false }); pim.deleteTask(done.id);
  assert.equal(store.message(m)!.flag, 0);
  pim.saveTask({ ...t, done: true });
  assert.deepEqual(pim.tasks().map(x => x.done), [true]);
});

test('days stay on their date when the computer changes time zone', () => {
  const { pim, store, account } = fresh('imap'), here = Intl.DateTimeFormat().resolvedOptions().timeZone, there = here === 'America/New_York' ? 'Asia/Tokyo' : 'America/New_York';
  // As if saved in the other place: midnight there on 3 March.
  const midnight = (() => { for (let t = Date.UTC(2027, 2, 2); ; t += 3_600_000) { const p = new Intl.DateTimeFormat('en-CA', { timeZone: there, dateStyle: 'short', timeStyle: 'short', hour12: false }).format(t); if (/^2027-03-03, (00|24):00/.test(p)) return t; } })();
  pim.saveEvent(input(account, { allDay: true, start: midnight, end: midnight + 86_400_000 })); store.setKv('pim:zone', there);
  const [e] = new Pim(store).events(at(1), at(9));
  assert.deepEqual([e!.start, e!.end], [at(3), at(4)]);
});
