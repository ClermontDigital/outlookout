// Send later: which moments are offered, and that a time on the clock stays that time when summer time starts or ends before it.
process.env.TZ = 'Australia/Sydney';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moments, nextHour, zoneName } from '../../src/renderer/compose/later.ts';
import { fullTime, whenText } from '../../src/renderer/mail/format.ts';

const t = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const offered = (now: number, workStart = 8) => moments(now, workStart).map(c => [c.label, new Date(c.at).toString().slice(0, 21)]);

test('the moments offered are still to come, soonest first', () => {
  assert.deepEqual(offered(t(2026, 7, 1, 5)), [['This morning', 'Wed Jul 01 2026 08:00'], ['This afternoon', 'Wed Jul 01 2026 13:00'], ['Tomorrow morning', 'Thu Jul 02 2026 08:00'], ['Tomorrow afternoon', 'Thu Jul 02 2026 13:00']]);
  assert.deepEqual(offered(t(2026, 7, 3, 16), 9), [['Tomorrow morning', 'Sat Jul 04 2026 09:00'], ['Tomorrow afternoon', 'Sat Jul 04 2026 13:00'], ['Monday morning', 'Mon Jul 06 2026 09:00']]);
  assert.deepEqual(offered(t(2026, 7, 5, 12, 45)).map(c => c[0]), ['Tomorrow morning', 'Tomorrow afternoon'], 'on a Sunday tomorrow is Monday, and 13:00 is too close to be "later"');
  assert.equal(offered(t(2026, 7, 6, 16)).at(-1)![1], 'Mon Jul 13 2026 08:00', 'on a Monday the next one is meant');
  assert.equal(offered(t(2026, 7, 1, 16), 14)[0]![1], 'Thu Jul 02 2026 08:00', 'work that starts after noon has no morning of its own');
  for (let h = 0; h < 24 * 7; h++) { const now = t(2026, 7, 1, h, 20), all = moments(now, 8).map(c => c.at); assert.ok(all.length && all.every((at, i) => at > (all[i - 1] ?? now)), `after ${new Date(now)}`); }
});

test('8:00 is 8:00 on the day it goes, also when the clocks change before then', () => {
  assert.equal(offered(t(2026, 10, 3, 16))[0]![1], 'Sun Oct 04 2026 08:00'); assert.equal(offered(t(2027, 4, 3, 16))[0]![1], 'Sun Apr 04 2027 08:00');
  assert.equal(moments(t(2026, 10, 3, 16), 8)[0]!.at - t(2026, 10, 3, 16), 15 * 3600_000, 'the night is an hour shorter');
  assert.match(zoneName(t(2026, 10, 3, 16)), /Standard/); assert.match(zoneName(t(2026, 10, 4, 8)), /Daylight|Summer/);
  assert.notEqual(zoneName(t(2027, 4, 4, 2, 30)), zoneName(t(2027, 4, 4, 2, 30) + 3600_000), '2:30 comes twice that night; the name of the clock says which one');
});

test('the time suggested is a whole hour, an hour away or more', () => {
  assert.equal(nextHour(t(2026, 7, 1, 9, 1)), t(2026, 7, 1, 11)); assert.equal(nextHour(t(2026, 7, 1, 9)), t(2026, 7, 1, 11)); assert.equal(nextHour(t(2026, 7, 1, 23, 30)), t(2026, 7, 2, 1));
});

test('when it goes is said in words', () => {
  const now = t(2026, 12, 23, 18);
  assert.match(whenText(t(2026, 12, 23, 20, 5), now), /^today at (8|20).05/); assert.match(whenText(t(2026, 12, 24, 0, 1), now), /^tomorrow at /);
  assert.match(whenText(t(2026, 12, 28, 8), now), /^on .*Monday.* at /); assert.ok(!/2026/.test(whenText(t(2026, 12, 28, 8), now)));
  assert.match(whenText(t(2027, 1, 5, 8), now), /2027.* at /, 'the year is there when it is another one');
  assert.match(whenText(t(2026, 10, 4, 8), t(2026, 10, 3, 23)), /^tomorrow at /); assert.match(whenText(t(2027, 4, 5, 0), t(2027, 4, 4, 0)), /^tomorrow at /);
});

test('a laptop that travels while Outlookout is open shows the time where it is now, and the message still goes at the same moment', () => {
  const now = t(2026, 7, 1, 7), goes = t(2026, 7, 1, 11, 7); assert.match(whenText(goes, now), /^today at 11.07/);
  process.env.TZ = 'Australia/Perth';
  try { assert.match(whenText(goes, now), /^today at 0?9.07/); assert.match(zoneName(goes), /Western/); assert.match(fullTime(goes), /9.07/); } finally { process.env.TZ = 'Australia/Sydney'; }
  assert.match(whenText(goes, now), /^today at 11.07/);
});
