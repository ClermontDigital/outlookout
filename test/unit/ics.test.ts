import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { buildReply, expand, parseIcs, readEvents, readInvite, writeIcs } from '../../src/engine/ics.ts';
import { zone, zoneFromCities, zoneName } from '../../src/engine/timezones.ts';

process.env.TZ = 'Australia/Sydney';
const iso = (t: number) => new Date(t).toISOString().replace('.000', '');
const cal = (lines: string, method = 'REQUEST', before = '') => `BEGIN:VCALENDAR\r\nMETHOD:${method}\r\n${before}BEGIN:VEVENT\r\nUID:abc\r\n${lines.trim().split('\n').map(l => l.trim()).join('\r\n')}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
const starts = (lines: string, from = '1970-01-01', to = '2100-01-01', limit = 1000) => expand(readEvents(cal(lines)).events[0]!, Date.parse(from), Date.parse(to), limit).map(x => iso(x.start));

test('an Outlook invitation, with a Windows time zone name, folded lines and escaped text', () => {
  const ics = cal(`ORGANIZER;CN="Harrow, Marguerite":mailto:Marguerite@harrowfinch.example
    ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Robin:mailto:you@harrowfinch.example
    DESCRIPTION;LANGUAGE=en-AU:Bring boots\\, a hat\\nand the plans\\;
    SUMMARY;LANGUAGE=en-AU:Site walk\\, Calloway
    DTSTART;TZID=AUS Eastern Standard Time:20260706T090000
    DTEND;TZID=AUS Eastern Standard Time:20260706T103000
    LOCATION:Main gate`).replace('Main gate', 'Main\r\n  gate').replace('Site walk', 'Site\r\n\twalk');
  assert.deepEqual(readInvite(ics), { uid: 'abc', method: 'REQUEST', subject: 'Sitewalk, Calloway', location: 'Main gate', start: Date.parse('2026-07-05T23:00:00Z'), end: Date.parse('2026-07-06T00:30:00Z'), allDay: false, organizer: 'Marguerite@harrowfinch.example', recurring: false });
  const e = readEvents(ics).events[0]!;
  assert.equal(e.notes, 'Bring boots, a hat\nand the plans;');
  assert.deepEqual(e.organizer, { name: 'Harrow, Marguerite', address: 'Marguerite@harrowfinch.example' });
  assert.equal(e.attendees[0]!.name, 'Robin');
});

test('a series that claims to have begun a thousand years ago holds nobody up', () => {
  const t = performance.now(); starts('DTSTART:10000101T090000Z\nRRULE:FREQ=DAILY;COUNT=2000000000', '2026-01-01', '2026-02-12');
  assert.ok(performance.now() - t < 1000, `${Math.round(performance.now() - t)} ms`);
  assert.equal(starts('DTSTART:20200101T090000Z\nRRULE:FREQ=DAILY;COUNT=3000', '2028-03-17', '2028-03-25').length, 2, 'an ordinary long series is still counted through, to its last date');
});

test('time zones by every kind of name', () => {
  const at = (tz: string, before = '') => iso(readEvents(cal(`DTSTART;TZID=${tz}:20260115T120000`, 'REQUEST', before)).events[0]!.start);
  assert.equal(at('Australia/Sydney'), '2026-01-15T01:00:00Z');
  assert.equal(at('Pacific Standard Time'), '2026-01-15T20:00:00Z');
  assert.equal(at('"(UTC-05:00) Eastern Time (US & Canada)"'), '2026-01-15T17:00:00Z');
  assert.equal(at('"(UTC+10:00) Canberra, Melbourne, Sydney"'), '2026-01-15T01:00:00Z');
  assert.equal(at('/mozilla.org/20050126_1/Europe/Berlin'), '2026-01-15T11:00:00Z');
  assert.equal(at('UTC+12'), '2026-01-15T00:00:00Z');
  const own = `BEGIN:VTIMEZONE\r\nTZID:Customized Time Zone\r\nBEGIN:STANDARD\r\nDTSTART:16010101T030000\r\nTZOFFSETFROM:+1100\r\nTZOFFSETTO:+1000\r\nRRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=4\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:16010101T020000\r\nTZOFFSETFROM:+1000\r\nTZOFFSETTO:+1100\r\nRRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=10\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n`;
  assert.equal(at('Customized Time Zone', own), '2026-01-15T01:00:00Z');
  const winter = readEvents(cal('DTSTART;TZID=Customized Time Zone:20260615T120000', 'REQUEST', own)).events[0]!;
  assert.equal(iso(winter.start), '2026-06-15T02:00:00Z');
  assert.equal(at('Nowhere Special'), '2026-01-15T01:00:00Z', 'an unknown zone falls back to this computer\'s');
  assert.equal(readEvents(cal('DTSTART:20260115T120000Z')).events[0]!.start, Date.parse('2026-01-15T12:00:00Z'));
  assert.equal(zoneName('GMT Standard Time'), 'Europe/London');
  assert.equal(zoneFromCities('Adelaide'), 'Australia/Adelaide');
});

test('clock times that daylight saving skips or repeats', () => {
  const z = zone('Australia/Sydney');
  assert.equal(iso(z(Date.UTC(2026, 9, 4, 2, 30))), '2026-10-03T16:30:00Z');
  assert.equal(iso(z(Date.UTC(2026, 3, 5, 2, 30))), '2026-04-04T15:30:00Z');
  assert.equal(iso(zone('America/New_York')(Date.UTC(2026, 10, 1, 1, 30))), '2026-11-01T05:30:00Z');
});

test('all-day events cover whole local days, even the 25-hour one', () => {
  const e = readEvents(cal('DTSTART;VALUE=DATE:20260404\nDTEND;VALUE=DATE:20260406')).events[0]!;
  assert.equal(e.allDay, true);
  assert.equal(e.start, new Date(2026, 3, 4).getTime());
  assert.equal(e.end, new Date(2026, 3, 6).getTime());
  assert.equal((e.end - e.start) / 3_600_000, 49);
  assert.equal(readEvents(cal('DTSTART;VALUE=DATE:20260404')).events[0]!.end, new Date(2026, 3, 5).getTime());
  assert.equal(readEvents(cal('DTSTART;TZID=Australia/Sydney:20260701T000000\nDTEND;TZID=Australia/Sydney:20260702T000000\nX-MICROSOFT-CDO-ALLDAYEVENT:TRUE')).events[0]!.allDay, true);
});

test('length from DURATION, and different zones at each end', () => {
  const e = (l: string) => { const x = readEvents(cal(l)).events[0]!; return (x.end - x.start) / 60_000; };
  assert.equal(e('DTSTART:20260701T000000Z\nDURATION:PT1H30M'), 90);
  assert.equal(e('DTSTART:20260701T000000Z\nDURATION:P1DT2H'), 26 * 60);
  assert.equal(e('DTSTART;TZID=Australia/Sydney:20260701T100000\nDTEND;TZID=Australia/Perth:20260701T130000'), 5 * 60);
  assert.equal(e('DTSTART:20260701T000000Z'), 0);
});

test('a weekly 9 am meeting stays at 9 am across daylight saving', () => {
  const s = starts('DTSTART;TZID=AUS Eastern Standard Time:20260928T090000\nDTEND;TZID=AUS Eastern Standard Time:20260928T100000\nRRULE:FREQ=WEEKLY;COUNT=3');
  assert.deepEqual(s, ['2026-09-27T23:00:00Z', '2026-10-04T22:00:00Z', '2026-10-11T22:00:00Z']);
});

test('repeating rules', () => {
  const day = (l: string, ...r: Parameters<typeof starts> extends [string, ...infer R] ? R : never) => starts(l, ...r).map(x => x.slice(0, 10));
  assert.deepEqual(day('DTSTART:20260101T100000Z\nRRULE:FREQ=DAILY;INTERVAL=10;COUNT=4'), ['2026-01-01', '2026-01-11', '2026-01-21', '2026-01-31']);
  assert.deepEqual(day('DTSTART:20260105T100000Z\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5'), ['2026-01-05', '2026-01-07', '2026-01-19', '2026-01-21', '2026-02-02']);
  assert.deepEqual(day('DTSTART:19970805T090000Z\nRRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO'), ['1997-08-05', '1997-08-10', '1997-08-19', '1997-08-24']);
  assert.deepEqual(day('DTSTART:19970805T090000Z\nRRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU'), ['1997-08-05', '1997-08-17', '1997-08-19', '1997-08-31']);
  assert.deepEqual(day('DTSTART:20260131T100000Z\nRRULE:FREQ=MONTHLY;COUNT=4'), ['2026-01-31', '2026-03-31', '2026-05-31', '2026-07-31']);
  assert.deepEqual(day('DTSTART:20260131T100000Z\nRRULE:FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=4'), ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
  assert.deepEqual(day('DTSTART:20260113T100000Z\nRRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=3'), ['2026-01-13', '2026-02-10', '2026-03-10']);
  assert.deepEqual(day('DTSTART:20260130T100000Z\nRRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3'), ['2026-01-30', '2026-02-27', '2026-03-31']);
  assert.deepEqual(day('DTSTART:20260130T100000Z\nRRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=3'), ['2026-01-30', '2026-02-27', '2026-03-27']);
  assert.deepEqual(day('DTSTART:20240229T100000Z\nRRULE:FREQ=YEARLY;COUNT=3'), ['2024-02-29', '2028-02-29', '2032-02-29']);
  assert.deepEqual(day('DTSTART:20261103T100000Z\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1TU;COUNT=3'), ['2026-11-03', '2027-11-02', '2028-11-07']);
  assert.deepEqual(day('DTSTART:20260101T100000Z\nRRULE:FREQ=DAILY;UNTIL=20260103T100000Z'), ['2026-01-01', '2026-01-02', '2026-01-03']);
  assert.deepEqual(day('DTSTART:20260101T100000Z\nRRULE:FREQ=DAILY;UNTIL=20260103'), ['2026-01-01', '2026-01-02', '2026-01-03']);
  assert.deepEqual(day('DTSTART:20260101T100000Z\nRRULE:FREQ=DAILY;COUNT=4\nEXDATE:20260102T100000Z,20260103T100000Z'), ['2026-01-01', '2026-01-04']);
  assert.deepEqual(day('DTSTART:20260101T100000Z\nRRULE:FREQ=DAILY;COUNT=3\nEXDATE;VALUE=DATE:20260102'), ['2026-01-01', '2026-01-03']);
  assert.deepEqual(day('DTSTART:20260101T100000Z\nRDATE:20260105T100000Z'), ['2026-01-01', '2026-01-05']);
});

test('looking at a window far into a series is quick and exact, and nothing runs for ever', () => {
  const t = Date.now();
  assert.deepEqual(starts('DTSTART:19900101T100000Z\nRRULE:FREQ=DAILY', '2090-06-01', '2090-06-03'), ['2090-06-01T10:00:00Z', '2090-06-02T10:00:00Z']);
  assert.deepEqual(starts('DTSTART:19900115T100000Z\nRRULE:FREQ=MONTHLY', '2090-06-01', '2090-07-01'), ['2090-06-15T10:00:00Z']);
  assert.equal(starts('DTSTART:20260101T100000Z\nRRULE:FREQ=DAILY').length, 1000);
  assert.equal(starts('DTSTART:20260101T100000Z\nRRULE:FREQ=DAILY', undefined, undefined, 25).length, 25);
  assert.equal(starts('DTSTART:20260101T100000Z\nRRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30').length, 1);
  assert.equal(starts('DTSTART:20260101T100000Z\nRRULE:FREQ=SECONDLY').length, 1);
  assert.ok(Date.now() - t < 1500);
});

test('an event that began before the window but is still going is included', () => {
  const e = readEvents(cal('DTSTART:20260105T230000Z\nDTEND:20260107T010000Z\nRRULE:FREQ=WEEKLY')).events[0]!;
  assert.deepEqual(expand(e, Date.parse('2026-03-03T12:00:00Z'), Date.parse('2026-03-03T13:00:00Z')).map(x => iso(x.start)), ['2026-03-02T23:00:00Z']);
});

test('answering keeps what the organiser needs to match it up', () => {
  const ics = cal(`ORGANIZER;CN=Tobias:mailto:tobias@harrowfinch.example
    ATTENDEE;CN=Robin Finch;PARTSTAT=NEEDS-ACTION:MAILTO:You@HarrowFinch.example
    ATTENDEE;CN=Wes:mailto:wes@harrowfinch.example
    SEQUENCE:3
    SUMMARY:Bridge
    DTSTART;TZID=W. Europe Standard Time:20260706T090000`);
  const reply = buildReply(ics, { name: 'Robin "R" Finch: Director', address: 'you@harrowfinch.example' }, 'tentative', Date.UTC(2026, 6, 1));
  const r = readEvents(reply), e = r.events[0]!;
  assert.equal(r.method, 'REPLY');
  assert.equal(e.uid, 'abc');
  assert.equal(e.sequence, 3);
  assert.deepEqual(e.attendees, [{ name: 'Robin "R" Finch: Director', address: 'You@HarrowFinch.example', response: 'tentative' }]);
  assert.equal(e.organizer?.address, 'tobias@harrowfinch.example');
  assert.match(reply, /DTSTAMP:20260701T000000Z/);
  for (const l of reply.split('\r\n')) assert.ok(Buffer.byteLength(l) <= 75);
  assert.match(buildReply(ics, { name: '', address: 'alias@other.example' }, 'accepted'), /ATTENDEE;PARTSTAT=ACCEPTED:mailto:alias@other\.example/);
});

test('cancellations, odd input and things that are not invitations', () => {
  const base = 'DTSTART:20260701T000000Z\nSUMMARY:x';
  assert.equal(readInvite(cal(base, 'CANCEL'))!.method, 'CANCEL');
  assert.equal(readInvite(cal(`${base}\nSTATUS:CANCELLED`))!.method, 'CANCEL');
  assert.equal(readInvite(cal(base, 'COUNTER')), null);
  assert.equal(readInvite(''), null);
  assert.equal(readInvite('BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:no date\nEND:VEVENT\nEND:VCALENDAR'), null);
  assert.equal(readInvite('BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20260701T000000Z\nSUMMARY:cut o')!.subject, 'cut o', 'a file cut short still shows what it has');
  assert.equal(readInvite(cal(`${base}\nRRULE:FREQ=WEEKLY`))!.recurring, true);
  const c = parseIcs(cal('DTSTART:20260701T000000Z\nX-A;P="a:b;c":v:1')).children[0]!;
  assert.deepEqual(parseIcs(writeIcs(c)).children[0], c);
});

/** Reads an invitation in a thread that is stopped when its time is up: an endless loop can't be timed from the inside. */
const quickly = (ics: string, seconds = 6) => new Promise<ReturnType<typeof readInvite>>((ok, no) => {
  const w = new Worker(`const { workerData: d, parentPort: p } = require('node:worker_threads'); import(d.url).then(m => p.postMessage(m.readInvite(d.ics)))`, { eval: true, workerData: { url: new URL('../../src/engine/ics.ts', import.meta.url).href, ics } });
  const t = setTimeout(() => { void w.terminate(); no(new Error(`still running after ${seconds} seconds`)); }, seconds * 1000);
  w.on('message', v => { clearTimeout(t); void w.terminate(); ok(v); }); w.on('error', e => { clearTimeout(t); no(e); });
});
const odd = (rule: string, start = '20200101', parts = 1) => `BEGIN:VTIMEZONE\r\nTZID:Odd\r\n${`BEGIN:STANDARD\r\nDTSTART:${start}T000000\r\nTZOFFSETFROM:+0000\r\nTZOFFSETTO:+0100\r\nRRULE:${rule}\r\nEND:STANDARD\r\n`.repeat(parts)}END:VTIMEZONE\r\n`;
const everyDay = Array.from({ length: 107 }, (_, i) => ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'].map(d => `${i - 53 || ''}${d}`)).flat().join(',');
for (const [what, ics] of Object.entries({
  'a time zone whose rule never comes round': cal('DTSTART;TZID=Odd:20261224T100000', 'REQUEST', odd('FREQ=WEEKLY;BYDAY=MO;INTERVAL=1286742750677286')),
  'thousands of skipped dates in a zone that changes every day': cal(`DTSTART;TZID=Odd:20261224T100000\nEXDATE;TZID=Odd:${'20261225T100000,'.repeat(5000)}`, 'REQUEST', odd('FREQ=DAILY;COUNT=99999999', '00010101')),
  'a zone with every rule there is': cal('DTSTART;TZID=Odd:20261224T100000', 'REQUEST', odd(`FREQ=YEARLY;COUNT=99999;BYMONTHDAY=31;BYMONTH=2;BYDAY=${everyDay}`, '00010101', 190)),
  'a line of nothing but spaces': cal('DTSTART;TZID=Odd:20261224T100000', 'REQUEST', odd('FREQ=DAILY')).replace('UID', `X;A=${' '.repeat(1e6)}\r\nUID`),
  'parts inside parts without end': cal('DTSTART;TZID=Odd:20261224T100000', 'REQUEST', odd('FREQ=DAILY')).replace('END:VEVENT', `${'BEGIN:A\r\n'.repeat(60_000)}${'END:B\r\n'.repeat(80_000)}END:VEVENT`),
  'a new time zone for every date': cal(`DTSTART:20261224T100000Z\n${Array.from({ length: 60_000 }, (_, i) => `EXDATE;TZID=Nowhere ${i}, b, c:20261224T100000`).join('\n')}`),
})) test(`made to be slow: ${what}`, async () => { const i = await quickly(ics); assert.equal(i?.uid, 'abc'); assert.equal(new Date(i.start).getUTCMonth(), 11); });

test('numbers no calendar could hold do not stop a message being read', () => {
  assert.equal(readInvite(cal('DTSTART;TZID=Australia/Sydney:20261224T100000\nDURATION:P99999999999999W'))!.start, Date.parse('2026-12-23T23:00:00Z'));
  assert.deepEqual(starts('DTSTART:20260101T100000Z\nRRULE:FREQ=DAILY;INTERVAL=1286742750677286'), ['2026-01-01T10:00:00Z']);
  assert.deepEqual(starts('DTSTART:20260101T100000Z\nRRULE:FREQ=YEARLY;INTERVAL=30', undefined, '2090-01-01'), ['2026-01-01T10:00:00Z', '2056-01-01T10:00:00Z', '2086-01-01T10:00:00Z']);
});

test('a zone described in the file keeps its last setting after its rules run out, and names may be followed by a space', () => {
  const zone = (k: string, month: number, from: string, to: string) => `BEGIN:${k}\r\nDTSTART:19700301T020000\r\nTZOFFSETFROM:${from}\r\nTZOFFSETTO:${to}\r\nRRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=${month};UNTIL=20280401T000000Z\r\nEND:${k}\r\n`;
  const own = `BEGIN:VTIMEZONE\r\nTZID:Own\r\n${zone('STANDARD', 4, '+1100', '+1000')}${zone('DAYLIGHT', 10, '+1000', '+1100')}END:VTIMEZONE\r\n`;
  assert.equal(iso(readEvents(cal('DTSTART;TZID=Own:20350601T100000', 'REQUEST', own)).events[0]!.start), '2035-05-31T23:00:00Z');
  assert.equal(readInvite(cal('ORGANIZER;CN="Harrow, Marguerite" :mailto:m@example.com\nDTSTART:20260701T000000Z'))!.organizer, 'm@example.com');
});
