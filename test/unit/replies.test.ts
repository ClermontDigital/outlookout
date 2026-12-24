// Automatic replies: what Microsoft is told and what is made of its answers, by the clock, over restarts, and when things go wrong.
process.env.TZ = 'Australia/Sydney';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createEngine } from '../../src/engine/engine.ts';
import { Replies } from '../../src/engine/replies.ts';
import { MailStore } from '../../src/engine/store/mailstore.ts';
import { GraphHttp } from '../../src/engine/sync/graph-http.ts';
import { away } from '../../src/renderer/compose/later.ts';
import { answering, switchedOn, written } from '../../src/shared/replies.ts';
import type { AutomaticReplies, OutlookoutEvent } from '../../src/shared/types.ts';
import { GraphServer } from '../support/graph-server.ts';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const until = async (f: () => unknown, ms = 6000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timed out waiting for ' + f); await new Promise(r => setTimeout(r, 10)); } };
const range = (start: number, end: number, p: Partial<AutomaticReplies> = {}): AutomaticReplies => ({ status: 'scheduled', start, end, outsiders: 'contacts', inside: '<p>Away. Ask <b>Dana</b>.</p>', outside: '<p>Away.</p>', ...p });
const ON: AutomaticReplies = { status: 'on', start: null, end: null, outsiders: 'none', inside: '<p>Away</p>', outside: '' };
/** Whole seconds, as they travel. */
const soon = (ms: number) => Math.floor((Date.now() + ms) / 1000) * 1000;

async function setup(t: TestContext, email = 'me@contoso.com') {
  const server = await new GraphServer().start(), dir = mkdtempSync(path.join(tmpdir(), 'outlookout-replies-')), events: string[] = [], fatal: unknown[] = [];
  let store = new MailStore(dir), halt = new AbortController(), url = server.url;
  const id = store.addAccount({ kind: 'graph', email, name: 'Me', config: {} }), secret = { refreshToken: server.refresh, accessToken: server.access, expires: Date.now() + HOUR };
  const make = () => new Replies({ store, signal: halt.signal, emit: e => { if (e.type === 'replies') events.push(`${e.on ? 'on' : 'off'}`); }, onFatal: e => fatal.push(e), graph: () => new GraphHttp({ signal: halt.signal, secret: async () => secret, saveSecret: async () => {} }, { clientId: 'app-1', baseUrl: url, endpoints: { authorize: '', token: server.loginUrl } }) });
  const x = {
    server, events, id, replies: make(), get store() { return store; },
    /** As if Outlookout had been closed and started again. */
    reopen() { halt.abort(); store.close(); store = new MailStore(dir); halt = new AbortController(); x.replies = make(); },
    /** The cable is pulled out, or put back. */
    offline(yes: boolean) { url = yes ? 'http://127.0.0.1:1/v1.0' : server.url; },
    asked: () => server.seen(/^GET \/me\/mailboxSettings/).length, sent: () => server.seen(/^PATCH \/me\/mailboxSettings$/).map(r => r.body.automaticRepliesSetting),
  };
  t.after(async () => { halt.abort(); await server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); assert.deepEqual(fatal, []); });
  return x;
}

test('a time range is sent as moments, and comes back as the same moments whatever clock Microsoft answers by', async t => {
  const x = await setup(t), now = Date.now();
  // The clocks change in Sydney, London, Los Angeles and New York between these two.
  const start = soon(DAY), end = start + 200 * DAY, asked = range(start, end);
  for (const zone of ['UTC', 'AUS Eastern Standard Time', 'Pacific Standard Time', 'Eastern Standard Time', 'Europe/London']) {
    x.server.repliesZone = zone; assert.deepEqual(await x.replies.set(x.id, asked), asked, zone); assert.deepEqual([x.server.replies.start, x.server.replies.end], [start, end]); assert.deepEqual(await x.replies.get(x.id), asked, zone);
    x.reopen(); assert.deepEqual(x.replies.known(x.id), asked);
  }
  assert.ok(x.sent().every(s => s.scheduledStartDateTime.timeZone === 'UTC' && s.scheduledStartDateTime.dateTime === new Date(start).toISOString().slice(0, 19)));
  assert.deepEqual(x.replies.on(now), []); assert.deepEqual(x.replies.on(start - 1), []); assert.deepEqual(x.replies.on(start), [x.id]); assert.deepEqual(x.replies.on(end - 1), [x.id]); assert.deepEqual(x.replies.on(end), []);
});

test('the hour that comes twice when clocks go back is not mistaken for the other one', async t => {
  const x = await setup(t); x.server.repliesZone = 'AUS Eastern Standard Time';
  // 2:30 in Sydney on 4 April 2027, for the first time and for the second.
  for (const start of [Date.UTC(2027, 3, 3, 15, 30), Date.UTC(2027, 3, 3, 16, 30)]) {
    const asked = range(start, start + 5 * DAY); assert.equal((await x.replies.set(x.id, asked)).start, start); assert.equal((await x.replies.get(x.id)).start, start);
    x.reopen(); assert.equal((await x.replies.get(x.id)).start, start);
  }
});

test('answers are understood however they are written', async t => {
  const x = await setup(t), answer = async (p: object) => { x.server.fail(/^GET .*automaticRepliesSetting/, { status: 200, body: { status: 'Scheduled', externalAudience: 'ContactsOnly', internalReplyMessage: null, scheduledStartDateTime: null, ...p } }); return x.replies.get(x.id); };
  const at = async (dateTime: string, timeZone?: string) => (await answer({ scheduledStartDateTime: { dateTime, timeZone } })).start;
  assert.deepEqual(await answer({}), { status: 'scheduled', start: null, end: null, outsiders: 'contacts', inside: '', outside: '' });
  assert.equal(await at('2027-01-15T09:00:00.0000000', 'W. Europe Standard Time'), Date.UTC(2027, 0, 15, 8)); assert.equal(await at('2027-07-15T09:00:00', 'Europe/Berlin'), Date.UTC(2027, 6, 15, 7));
  assert.equal(await at('2027-01-15T09:00:00Z', 'Pacific Standard Time'), Date.UTC(2027, 0, 15, 9)); assert.equal(await at('2027-01-15T09:00:00+02:00'), Date.UTC(2027, 0, 15, 7)); assert.equal(await at('2027-01-15T09:00'), Date.UTC(2027, 0, 15, 9));
  assert.equal(await at('2027-01-15T09:00:00', '(UTC+01:00) Amsterdam, Berlin, Bern, Rome'), Date.UTC(2027, 0, 15, 8)); assert.equal(await at('2027-01-15T09:00:00', 'Customized Time Zone'), Date.UTC(2027, 0, 14, 22), 'the clock on this computer');
  assert.equal((await answer({ status: 'somethingNew' })).status, 'off'); assert.equal((await answer({ externalAudience: 'somethingNew' })).outsiders, 'none', 'nobody is said to get replies who may not'); assert.equal((await answer({ externalAudience: undefined })).outsiders, 'none');
  x.server.fail(/^GET .*automaticRepliesSetting/, { status: 200, body: {} }); await assert.rejects(x.replies.get(x.id), /can't be shown right now/);
});

test('switching off changes nothing else, and both texts and who gets them are kept', async t => {
  const x = await setup(t); await x.replies.set(x.id, { ...ON, outsiders: 'all', outside: '<p>Out</p>' }); assert.deepEqual(x.replies.on(), [x.id]);
  const off = await x.replies.set(x.id, { ...(await x.replies.get(x.id)), status: 'off' });
  assert.deepEqual(x.sent().at(-1), { status: 'disabled' }); assert.deepEqual([off.status, off.inside, off.outside, off.outsiders], ['off', '<p>Away</p>', '<p>Out</p>', 'all']); assert.deepEqual(x.replies.on(), []);
  assert.deepEqual(x.events, ['on', 'off']);
  // What somebody wrote before they decided against it isn't thrown away.
  await x.replies.set(x.id, { ...off, inside: '<p>For next time</p>' }); assert.deepEqual([x.server.replies.status, x.server.replies.internalReplyMessage, x.server.replies.externalReplyMessage], ['disabled', '<p>For next time</p>', '<p>Out</p>']);
});

test('only what somebody changed is sent, so what was written elsewhere while the dialog was open stays', async t => {
  const x = await setup(t), start = soon(HOUR), end = soon(DAY), later = end + DAY; await x.replies.set(x.id, range(start, end)); const seen = await x.replies.get(x.id);
  // On the phone, meanwhile. Outlookout may or may not have heard of it.
  const phone = () => Object.assign(x.server.replies, { internalReplyMessage: 'From the phone', end: later, status: 'scheduled' });
  for (const heard of [false, true]) {
    phone(); if (heard) await x.replies.get(x.id);
    const off = await x.replies.set(x.id, { ...seen, status: 'off' }, seen); assert.deepEqual(x.sent().at(-1), { status: 'disabled' }); assert.deepEqual([off.status, off.inside, x.replies.known(x.id)!.inside, x.server.replies.internalReplyMessage], ['off', 'From the phone', 'From the phone', 'From the phone']);
    phone(); const r = await x.replies.set(x.id, { ...seen, outside: '<p>New</p>' }, seen); assert.deepEqual(x.sent().at(-1), { externalReplyMessage: '<p>New</p>' }); assert.deepEqual([r.status, r.inside, r.outside, r.end], ['scheduled', 'From the phone', '<p>New</p>', later]);
    phone(); await x.replies.set(x.id, { ...seen, outsiders: 'all' }, seen); assert.deepEqual(x.sent().at(-1), { externalAudience: 'all' });
    // When they go out is one thing: half of it would mean something nobody chose.
    phone(); await x.replies.set(x.id, { ...seen, end: end + HOUR }, seen); assert.deepEqual(Object.keys(x.sent().at(-1)).sort(), ['scheduledEndDateTime', 'scheduledStartDateTime', 'status']); assert.deepEqual([x.server.replies.start, x.server.replies.end], [start, end + HOUR]);
  }
  phone(); const n = x.sent().length; assert.equal((await x.replies.set(x.id, seen, seen)).inside, 'From the phone', 'OK without a change says how it is'); assert.equal(x.sent().length, n);
  // After a failure nobody knows what is there, and then everything that was asked for counts.
  await x.replies.set(x.id, { ...seen, status: 'off' }, null); assert.deepEqual([x.server.replies.status, x.server.replies.internalReplyMessage, x.sent().at(-1).externalReplyMessage], ['disabled', seen.inside, seen.outside]);
});

test('somebody who switches them on for the first time gets a time range that makes sense', () => {
  const at = (day: number, h: number, m = 0, month = 11) => new Date(2026, month, day, h, m).getTime(), from = (now: number, a = 8, b = 17) => { const r = away(now, a, b); return [r.start, r.end]; };
  assert.deepEqual(from(at(23, 14, 20)), [at(23, 15), at(24, 8)]); assert.deepEqual(from(at(23, 14)), [at(23, 15), at(24, 8)]);
  assert.deepEqual(from(at(23, 16, 30)), [at(24, 8), at(25, 8)], 'the working day is over by then'); assert.deepEqual(from(at(24, 5, 10)), [at(24, 8), at(25, 8)]); assert.deepEqual(from(at(24, 7, 10)), [at(24, 8), at(25, 8)]);
  assert.deepEqual(from(at(25, 10, 5)), [at(25, 11), at(28, 8)], 'over the weekend'); assert.deepEqual(from(at(25, 18)), [at(28, 8), at(29, 8)]); assert.deepEqual(from(at(26, 11)), [at(28, 8), at(29, 8)]);
  assert.deepEqual(from(at(23, 23, 30), 0, 24), [at(24, 0), at(25, 0)]);
  // Clocks go forward in Sydney on Sunday 4 October 2026.
  assert.deepEqual(from(at(2, 16, 10, 9)), [at(5, 8, 0, 9), at(6, 8, 0, 9)]);
});

test('whether anything is written', () => {
  for (const s of ['', ' ', '<html><head><style>p { color: red }</style></head><body>\n<div><br></div>&nbsp;</body></html>', '<!-- hello --><p> </p>']) assert.equal(written(s), false, s);
  for (const s of ['x', '<p>.</p>', '<div><img src="https://contoso.com/a.png"></div>']) assert.equal(written(s), true, s);
});

test('replies start and stop by the clock, without the server being asked', async t => {
  const x = await setup(t), start = soon(2000), end = start + 1000; await x.replies.set(x.id, range(start, end)); x.events.length = 0;
  await until(() => x.events.length === 1); assert.ok(Date.now() >= start && Date.now() < end, 'when it is time, not some time later'); assert.deepEqual([x.events, x.replies.on()], [['on'], [x.id]]);
  await until(() => x.events.length === 2); assert.ok(Date.now() >= end); assert.deepEqual([x.events, x.replies.on()], [['on', 'off'], []]);
  assert.equal(x.asked(), 0); assert.equal(switchedOn(x.replies.known(x.id), Date.now()), false, 'though the server goes on calling it scheduled'); assert.equal(answering(null, 0), false);
});

test('a time range that makes no sense is not sent', async t => {
  const x = await setup(t), now = Date.now();
  await assert.rejects(x.replies.set(x.id, range(now + DAY, now + DAY)), /end has to be after the start/); await assert.rejects(x.replies.set(x.id, range(now - DAY, now - HOUR)), /already over/); await assert.rejects(x.replies.set(x.id, range(now, null as unknown as number)), /when your automatic replies start and end/);
  assert.deepEqual([x.sent(), x.replies.known(x.id)], [[], null]);
});

test('a time range that has begun can be changed, whether or not Microsoft takes a start in the past', async t => {
  const x = await setup(t), start = soon(-DAY), end = soon(DAY); assert.equal((await x.replies.set(x.id, range(start, end))).start, start);
  x.server.begun = 'refused'; const r = await x.replies.set(x.id, range(start, end, { inside: '<p>Still away</p>' }));
  assert.ok(r.start! > Date.now() && r.start! <= Date.now() + MINUTE); assert.deepEqual([r.end, x.server.replies.internalReplyMessage], [end, '<p>Still away</p>']);
});

test('what Microsoft refuses is said, and nothing is pretended', async t => {
  const x = await setup(t);
  await assert.rejects(x.replies.set(x.id, { ...ON, inside: '' }), /doesn't send a reply without any text/);
  x.server.settings = 'read'; assert.equal((await x.replies.get(x.id)).status, 'off', 'version 0.1 could already read them'); await assert.rejects(x.replies.set(x.id, ON), /couldn't be saved, so they aren't on\. Microsoft 365 didn't allow that/);
  x.server.settings = 'none'; await assert.rejects(x.replies.get(x.id), /can't be shown right now/);
  assert.deepEqual([x.replies.known(x.id), x.replies.on(), x.server.replies.status], [null, [], 'disabled']);
});

test('offline it says so, keeps what was known, and saves nothing for later', async t => {
  const x = await setup(t); await x.replies.set(x.id, ON); x.offline(true);
  await assert.rejects(x.replies.set(x.id, { ...ON, status: 'off' }), /couldn't be saved\. Can't reach Microsoft 365/); await assert.rejects(x.replies.get(x.id), /can't be shown right now\. Can't reach/);
  assert.deepEqual(x.replies.on(), [x.id]); x.offline(false); await x.replies.look(); assert.deepEqual([x.server.replies.status, x.sent().length], ['alwaysEnabled', 1]);
});

test('a change that failed is not tried again by itself, so nobody is told that it is', async t => {
  const x = await setup(t), busy = async (what: Promise<unknown>) => { const e = await what.then(() => assert.fail('it should have failed'), (e: Error) => e.message); assert.doesNotMatch(e, /trying again/i); assert.match(e, /Microsoft 365 is busy\. Try again in a moment\.$/); return e; };
  x.server.throttle(/^PATCH/, 300); assert.match(await busy(x.replies.set(x.id, ON)), /couldn't be saved\. Microsoft/, 'what there was is not known yet');
  x.reopen(); await x.replies.get(x.id); x.server.throttle(/^PATCH/, 300); assert.match(await busy(x.replies.set(x.id, ON)), /couldn't be saved, so they aren't on\./); assert.deepEqual([x.server.replies.status, x.replies.on()], ['disabled', []]);
  x.reopen(); await x.replies.set(x.id, ON); x.server.throttle(/^PATCH/, 300); assert.match(await busy(x.replies.set(x.id, { ...ON, status: 'off' })), /couldn't be saved, so they are still on\./); assert.equal(x.server.replies.status, 'alwaysEnabled');
  x.reopen(); x.server.throttle(/^PATCH/, 300); assert.match(await busy(x.replies.set(x.id, { ...ON, inside: '<p>Until May</p>' })), /couldn't be saved\. Microsoft/);
  x.reopen(); x.server.throttle(/^GET/, 300); assert.match(await busy(x.replies.get(x.id)), /can't be shown right now/); assert.equal(x.sent().length, 5, 'and nothing was sent again');
});

test('when the connection drops after the change got there, the truth is found out by itself', async t => {
  const x = await setup(t); x.server.fail(/^PATCH/, 'lose', 2);
  await assert.rejects(x.replies.set(x.id, ON), /couldn't be saved/); assert.deepEqual([x.replies.on(), x.server.replies.status], [[], 'alwaysEnabled']);
  await x.replies.look(); assert.deepEqual(x.replies.on(), [x.id]);
  x.server.fail(/^PATCH/, 'drop'); await x.replies.set(x.id, { ...ON, status: 'off' }); assert.equal(x.server.replies.status, 'disabled', 'a connection that died while the computer slept is no reason to bother anyone');
});

test('after a failed save the server is asked at the next look, not a quarter of an hour later', async t => {
  const x = await setup(t); await x.replies.look(); assert.equal(x.asked(), 1); await x.replies.look(); assert.equal(x.asked(), 1, 'it was only just asked');
  x.server.fail(/^PATCH/, 'lose', 2); await assert.rejects(x.replies.set(x.id, ON), /couldn't be saved\. /); assert.deepEqual([x.replies.on(), x.server.replies.status], [[], 'alwaysEnabled'], 'it got there, but nobody here knows');
  await x.replies.look(); assert.deepEqual([x.asked(), x.replies.on()], [2, [x.id]]);
});

test('one change at a time: the next is not sent before the last has its answer', async t => {
  const x = await setup(t), inner = x.replies as unknown as { o: { graph: (id: string) => GraphHttp } }, graph = inner.o.graph, order: string[] = []; let n = 0;
  inner.o.graph = id => { const g = graph(id), send = g.call.bind(g); g.call = async (...a: Parameters<typeof send>) => { if (a[0] !== 'PATCH') return send(...a); const k = ++n; order.push(`sent ${k}`); try { return await send(...a); } finally { await new Promise(r => setTimeout(r, 30)); order.push(`answered ${k}`); } }; return g; };
  x.server.fail(/^PATCH/, { status: 403, body: { error: { code: 'ErrorAccessDenied' } } }); // the first fails, which holds up nobody
  const all = await Promise.allSettled([x.replies.set(x.id, ON), x.replies.set(x.id, { ...ON, inside: '<p>Two</p>' }), x.replies.set(x.id, { ...ON, inside: '<p>Three</p>' })]);
  assert.deepEqual(order, ['sent 1', 'answered 1', 'sent 2', 'answered 2', 'sent 3', 'answered 3']); assert.deepEqual(all.map(r => r.status), ['rejected', 'fulfilled', 'fulfilled']); assert.equal(x.replies.known(x.id)!.inside, '<p>Three</p>');
});

test('a server that refuses is left alone for six hours, unless somebody asks', async t => {
  const x = await setup(t); t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); x.server.settings = 'none';
  await x.replies.look(); await x.replies.look(); assert.equal(x.asked(), 1); t.mock.timers.tick(5.9 * HOUR); await x.replies.look(); assert.equal(x.asked(), 1); t.mock.timers.tick(.2 * HOUR); await x.replies.look(); assert.equal(x.asked(), 2);
  t.mock.timers.tick(6000); await x.replies.look(undefined, true); assert.equal(x.asked(), 3, 'Send/Receive'); x.server.settings = 'write'; await x.replies.get(x.id); assert.equal(x.asked(), 4); t.mock.timers.tick(16 * MINUTE); await x.replies.look(); assert.equal(x.asked(), 5, 'and then as before');
});

test('once Microsoft no longer says how they are set, nothing is claimed about it', async t => {
  const x = await setup(t); await x.replies.set(x.id, ON); assert.deepEqual([x.replies.on(), x.events], [[x.id], ['on']]);
  // "Turn off" is refused, and so is a look at how things are. The bar goes at once, and stays away after a restart.
  x.server.settings = 'none'; await assert.rejects(x.replies.set(x.id, { ...ON, status: 'off' }), /didn't allow that/); await until(() => x.events.length === 2);
  assert.deepEqual([x.events, x.replies.on(), x.replies.known(x.id), x.asked()], [['on', 'off'], [], null, 1]); x.reopen(); assert.equal(x.replies.known(x.id), null);
  // Allowed again, they are as they were all along.
  x.server.settings = 'write'; await x.replies.look(); assert.deepEqual([x.replies.on(), x.events.at(-1)], [[x.id], 'on']);
  // Where reading is still allowed, they are known to be on, and so the bar is right to stay.
  x.server.settings = 'read'; await assert.rejects(x.replies.set(x.id, { ...ON, status: 'off' }), /so they are still on\. Microsoft 365 didn't allow that/); await until(() => x.asked() === 3); assert.deepEqual(x.replies.on(), [x.id]);
  // Being offline, or a server that is busy, is no refusal.
  x.offline(true); await assert.rejects(x.replies.get(x.id)); x.offline(false); x.server.throttle(/^GET/, 300); await assert.rejects(x.replies.get(x.id), /busy/); assert.deepEqual(x.replies.on(), [x.id]);
});

test('changes made elsewhere are noticed, without asking all the time', async t => {
  const x = await setup(t); await x.replies.look(); await x.replies.look(); await x.replies.look(undefined, true); assert.equal(x.asked(), 1);
  Object.assign(x.server.replies, { status: 'alwaysEnabled', internalReplyMessage: 'Set on the phone' }); x.reopen();
  await x.replies.look(); assert.deepEqual([x.replies.on(), x.events.at(-1), x.asked()], [[x.id], 'on', 2]);
  // After sleep the network often isn't there yet. The next reason to look comes when it is.
  x.reopen(); x.offline(true); await x.replies.look(undefined, true); x.offline(false); x.server.replies.status = 'disabled'; t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await x.replies.look(undefined, true); assert.deepEqual(x.replies.on(), [x.id], 'not again in the same second'); t.mock.timers.tick(6000); await x.replies.look(undefined, true); assert.deepEqual(x.replies.on(), []);
  t.mock.timers.tick(14 * MINUTE); await x.replies.look(); assert.equal(x.asked(), 3); t.mock.timers.tick(2 * MINUTE); await x.replies.look(); assert.equal(x.asked(), 4);
});

test('an answer from before a change does not undo it', async t => {
  const x = await setup(t); let release!: () => void; const held = new Promise<void>(r => { release = r; }), first = x.replies as unknown as { o: { graph: (id: string) => GraphHttp } }, graph = first.o.graph;
  first.o.graph = id => { const g = graph(id), get = g.get.bind(g); g.get = async (...a: Parameters<typeof get>) => { const r = await get(...a); await held; return r as never; }; return g; };
  const looking = x.replies.look(); await until(() => x.asked() === 1); await x.replies.set(x.id, ON); release(); await looking; assert.deepEqual(x.replies.on(), [x.id]);
  // Two at once: the one asked for last stays.
  const both = [x.replies.set(x.id, { ...ON, inside: '<p>One</p>' }), x.replies.set(x.id, { ...ON, status: 'off' })]; await Promise.all(both); assert.deepEqual([x.server.replies.status, x.replies.on()], ['disabled', []]);
});

test('a personal account has one text, which everybody gets', async t => {
  const x = await setup(t, 'dana@outlook.com'), r = await x.replies.set(x.id, { ...ON, inside: '<p>On holiday</p>', personal: true });
  assert.deepEqual([x.server.replies.internalReplyMessage, x.server.replies.externalReplyMessage, x.server.replies.externalAudience], ['<p>On holiday</p>', '<p>On holiday</p>', 'all']); assert.deepEqual([r.personal, r.inside, r.outside], [true, '<p>On holiday</p>', '<p>On holiday</p>']);
  x.server.replies.internalReplyMessage = '<html><body>\n</body></html>'; assert.equal((await x.replies.get(x.id)).inside, '<p>On holiday</p>', 'wherever it was written');
  x.server.replies.externalReplyMessage = ''; x.server.replies.internalReplyMessage = '<p>Inside</p>'; const seen = await x.replies.get(x.id); assert.equal(seen.inside, '<p>Inside</p>');
  // Switched on without touching the text: everybody gets it, wherever it was. Switched off, nothing else is touched.
  x.server.replies.status = 'disabled'; await x.replies.set(x.id, { ...seen, status: 'on' }, { ...seen, status: 'off' }); assert.deepEqual([x.server.replies.internalReplyMessage, x.server.replies.externalReplyMessage], ['<p>Inside</p>', '<p>Inside</p>']); await x.replies.set(x.id, { ...seen, status: 'off' }, seen); assert.deepEqual(x.sent().at(-1), { status: 'disabled' });
});

test('an organisation whose name looks like Microsoft’s own mail keeps what it writes for its own people inside', async t => {
  for (const email of ['dana@live.abc.ca', 'dana@outlook.edu']) {
    const x = await setup(t, email), r = await x.replies.set(x.id, { ...ON, inside: '<p>Ask Priya, extension 12</p>', outside: '<p>Away</p>' });
    assert.deepEqual([x.server.replies.internalReplyMessage, x.server.replies.externalReplyMessage, x.server.replies.externalAudience, r.personal], ['<p>Ask Priya, extension 12</p>', '<p>Away</p>', 'none', undefined], email);
  }
});

test('what is known goes with the account', async t => {
  const x = await setup(t); await x.replies.set(x.id, ON); assert.ok(x.store.kv(`graph:${x.id}:replies`)); await x.store.removeAccount(x.id);
  assert.equal(x.store.kv(`graph:${x.id}:replies`), null); assert.deepEqual(x.replies.on(), []); await assert.rejects(x.replies.set(x.id, ON), /no longer exists/);
});

test('quitting gives a change that is being saved a moment to get there, but not for ever', async t => {
  const server = await new GraphServer().start(), dir = mkdtempSync(path.join(tmpdir(), 'outlookout-replies-')), real = globalThis.fetch; server.fail(/^GET/, { status: 503, body: {} }, 1000); // nothing else to do
  globalThis.fetch = ((url: string, init?: RequestInit) => real(String(url).replace('https://graph.microsoft.com/v1.0', server.url).replace(/^https:\/\/login\.microsoftonline\.com.*/, server.loginUrl), init)) as typeof fetch;
  const open = () => createEngine({ dataDir: dir, emit: () => {}, encrypt: async s => s, decrypt: async s => s, openUrl: async () => {}, onFatal: x => { throw x; } }); let e = open(), closed = false;
  t.after(async () => { if (!closed) await e.stop(); globalThis.fetch = real; await server.close(); rmSync(dir, { recursive: true, force: true }); });
  e.store.setSettings({ microsoftClientId: 'app-1' });
  const id = e.store.addAccount({ kind: 'graph', email: 'me@contoso.com', name: 'Me', config: {}, secret: JSON.stringify({ refreshToken: server.refresh, accessToken: server.access, expires: Date.now() + HOUR, scopes: 'MailboxSettings.ReadWrite' }) }), sent = () => server.seen(/^PATCH \/me\/mailboxSettings$/).length;
  const quit = async () => { const began = Date.now(); closed = true; await e.stop(); return Date.now() - began; };
  // The server asks for a second's patience, and somebody quits in the middle of that. Two changes, one after the other.
  server.throttle(/^PATCH/, 1); const saving = Promise.allSettled([e.api['replies.set'](id, ON), e.api['replies.set'](id, { ...ON, inside: '<p>Until May</p>' })]); await until(() => sent() === 1);
  await quit(); assert.deepEqual((await saving).map(x => x.status), ['fulfilled', 'fulfilled']); assert.deepEqual([server.replies.status, server.replies.internalReplyMessage], ['alwaysEnabled', '<p>Until May</p>']);
  e = open(); closed = false; assert.equal((await e.api['replies.known'](id))!.inside, '<p>Until May</p>', 'and that is known the next time');
  // One that would take a minute. The person is told that it failed, if anybody is still there.
  const before = sent(); server.throttle(/^PATCH/, 50); const late = Promise.allSettled([e.api['replies.set'](id, { ...ON, status: 'off' })]); await until(() => sent() === before + 1);
  const took = await quit(); assert.ok(took > 3500 && took < 8000, `${took} ms`); assert.equal((await late)[0]!.status, 'rejected');
  e = open(); closed = false; assert.ok(await quit() < 3000, 'nothing being saved, nothing to wait for');
});

test('the engine: which accounts can, the sample ones, and looking again when the computer wakes', async t => {
  const server = await new GraphServer().start(), dir = mkdtempSync(path.join(tmpdir(), 'outlookout-replies-')), said: OutlookoutEvent[] = [], real = globalThis.fetch;
  // Nothing in here may reach the internet.
  globalThis.fetch = ((url: string, init?: RequestInit) => real(String(url).replace('https://graph.microsoft.com/v1.0', server.url).replace(/^https:\/\/login\.microsoftonline\.com.*/, server.loginUrl), init)) as typeof fetch;
  const e = createEngine({ dataDir: dir, emit: x => said.push(x), encrypt: async s => s, decrypt: async s => s, openUrl: async () => {}, onFatal: x => { throw x; } });
  t.after(async () => { await e.stop(); globalThis.fetch = real; await server.close(); rmSync(dir, { recursive: true, force: true }); });
  e.store.setSettings({ microsoftClientId: 'app-1' });
  const secret = (scopes?: string) => JSON.stringify({ refreshToken: server.refresh, accessToken: server.access, expires: Date.now() + HOUR, scopes }), add = (kind: 'graph' | 'imap' | 'local', email: string, config = {}, s = secret('Mail.ReadWrite MailboxSettings.ReadWrite')) => e.store.addAccount({ kind, email, name: 'X', config, secret: s });
  const work = add('graph', 'me@contoso.com'), shared = add('graph', 'info@contoso.com', { sharedFrom: work }), imap = add('imap', 'me@fabrikam.example'), sample = add('local', 'robin@finchfamily.example'), can = (id: string) => e.api['accounts.can'](id, 'replies');
  assert.deepEqual([await can(work), await can(shared), await can(imap), await can(sample)], ['yes', 'no', 'no', 'no']); for (const id of [shared, imap, sample]) await assert.rejects(async () => e.api['replies.get'](id), /can't be set here/);
  const old = add('graph', 'old@contoso.com', {}, JSON.stringify({ refreshToken: 'used up', accessToken: server.access, expires: Date.now() + HOUR })); assert.equal(await can(old), 'ask');
  e.store.setKv('demo', '1'); assert.equal(await can(sample), 'yes'); assert.equal((await e.api['replies.get'](sample)).status, 'off'); await e.api['replies.set'](sample, ON); assert.deepEqual([await e.api['replies.on'](), (await e.api['replies.known'](sample))!.inside], [[sample], '<p>Away</p>']);
  assert.ok(said.some(x => x.type === 'replies' && x.accountId === sample && x.on)); e.store.setKv('demo', null);
  server.replies.status = 'alwaysEnabled'; e.api['sync.now'](); await until(async () => (await e.api['replies.on']()).includes(work)); assert.equal(server.seen(/users/).length, 0, 'nobody may ask that of a shared mailbox');
});
