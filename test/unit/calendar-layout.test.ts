import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as L from '../../src/renderer/calendar/layout.ts';

const T = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const ev = (start: number, end: number, allDay = false) => ({ start, end, allDay });
const H = L.HOUR;

if (process.env.LAYOUT_ZONE) zoneChecks(process.env.LAYOUT_ZONE);
else {
  test('weeks start where the settings say', () => {
    const wed = T(2026, 12, 23, 15);
    assert.equal(L.startOfWeek(wed, 1), T(2026, 12, 21));
    assert.equal(L.startOfWeek(wed, 0), T(2026, 12, 20));
    assert.equal(L.startOfWeek(T(2026, 12, 20), 1), T(2026, 12, 14));
  });

  test('every view covers the right days', () => {
    const d = T(2026, 12, 23);
    assert.deepEqual(L.viewDays('day', d, 1), [d]);
    assert.deepEqual([L.viewDays('week', d, 0)[0], L.viewDays('week', d, 0).length], [T(2026, 12, 20), 7]);
    // Monday to Friday, whichever day the week starts on and even from a weekend.
    for (const [date, ws, monday] of [[d, 0, T(2026, 12, 21)], [T(2026, 12, 20), 0, T(2026, 12, 21)], [T(2026, 12, 20), 1, T(2026, 12, 14)], [T(2026, 12, 26), 0, T(2026, 12, 21)]] as const) {
      const days = L.viewDays('workweek', date, ws);
      assert.deepEqual([days[0], days.length], [monday, 5]);
    }
    assert.equal(L.monthDays(d, 1).length, 35);
    assert.equal(L.monthDays(T(2026, 8, 1), 1).length, 42);
    assert.equal(L.monthDays(T(2027, 2, 10), 1).length, 28);
    assert.equal(L.monthDays(d, 1, 6).length, 42);
  });

  test('months step without skipping short ones', () => {
    assert.equal(L.addMonths(T(2027, 1, 31), 1), T(2027, 2, 28));
    assert.equal(L.addMonths(T(2026, 12, 31), 2), T(2027, 2, 28));
    assert.equal(L.addMonths(T(2027, 1, 15), -1), T(2026, 12, 15));
    assert.equal(L.step('month', T(2027, 3, 31), -1), T(2027, 2, 28));
    assert.equal(L.step('day', T(2026, 12, 31), 1), T(2027, 1, 1));
  });

  test('week numbers', () => {
    assert.equal(L.weekNumber(T(2026, 12, 28), 1), 53);
    assert.equal(L.weekNumber(T(2027, 1, 4), 1), 1);
    assert.equal(L.weekNumber(T(2026, 12, 27), 0), 1);
    assert.equal(L.weekNumber(T(2027, 1, 3), 0), 2);
  });

  const day = T(2026, 12, 23);
  const cols = (...e: { start: number; end: number; allDay: boolean }[]) => L.daySegments(e, day).map(s => [s.col, s.cols, s.span]);

  test('events that clash sit side by side', () => {
    assert.deepEqual(cols(ev(T(2026, 12, 23, 9), T(2026, 12, 23, 10)), ev(T(2026, 12, 23, 10), T(2026, 12, 23, 11))), [[0, 1, 1], [0, 1, 1]]);
    assert.deepEqual(cols(ev(T(2026, 12, 23, 9), T(2026, 12, 23, 11)), ev(T(2026, 12, 23, 10), T(2026, 12, 23, 12))), [[0, 2, 1], [1, 2, 1]]);
    // Three at once, then one that only clashes with the first: it takes the free middle column and widens over the third.
    assert.deepEqual(cols(ev(T(2026, 12, 23, 9), T(2026, 12, 23, 13)), ev(T(2026, 12, 23, 9), T(2026, 12, 23, 10)), ev(T(2026, 12, 23, 9), T(2026, 12, 23, 10)), ev(T(2026, 12, 23, 11), T(2026, 12, 23, 12))),
      [[0, 3, 1], [1, 3, 1], [2, 3, 1], [1, 3, 2]]);
  });

  test('no two events in the grid ever overlap', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let run = 0; run < 200; run++) {
      const segs = L.daySegments(Array.from({ length: 14 }, () => { const m = rnd(94) * 15; return ev(L.at(day, m), L.at(day, m + 15 + rnd(12) * 15)); }), day);
      for (const a of segs) for (const b of segs) {
        if (a === b) continue;
        const time = a.from < Math.max(b.to, b.from + 30) && b.from < Math.max(a.to, a.from + 30);
        const side = a.col / a.cols < (b.col + b.span) / b.cols - 1e-9 && b.col / b.cols < (a.col + a.span) / a.cols - 1e-9;
        assert.ok(!(time && side), 'overlap');
      }
    }
  });

  test('an event across midnight shows on both days, one that ends at midnight on one', () => {
    const late = ev(T(2026, 12, 23, 22), T(2026, 12, 24, 2));
    const [a] = L.daySegments([late], day), [b] = L.daySegments([late], T(2026, 12, 24));
    assert.deepEqual([a!.from, a!.to, a!.before, a!.after], [1320, 1440, false, true]);
    assert.deepEqual([b!.from, b!.to, b!.before, b!.after], [0, 120, true, false]);
    const till = ev(T(2026, 12, 23, 22), T(2026, 12, 24));
    assert.equal(L.daySegments([till], day)[0]!.after, false);
    assert.equal(L.daySegments([till], T(2026, 12, 24)).length, 0);
    assert.equal(L.daySegments([ev(day, day)], day).length, 1, 'an event with no length still shows');
  });

  test('all-day and long events become bars, on the first free line', () => {
    const week = L.viewDays('week', day, 1), xmas = ev(T(2026, 12, 25), T(2026, 12, 26), true);
    const leave = ev(T(2026, 12, 18), T(2026, 12, 23), true), trip = ev(T(2026, 12, 24, 9), T(2026, 12, 29, 17));
    assert.equal(L.daySegments([xmas, trip], T(2026, 12, 25)).length, 0);
    assert.deepEqual(L.bars([xmas, leave, trip], week).map(b => [b.col, b.span, b.lane, b.before, b.after]),
      [[0, 2, 0, true, false], [3, 4, 0, false, true], [4, 1, 1, false, false]]);
  });

  test('crowded days keep a line for "+N more"', () => {
    const week = L.viewDays('week', day, 1);
    const five = Array.from({ length: 5 }, (_, i) => ev(T(2026, 12, 23, 9 + i), T(2026, 12, 23, 10 + i)));
    const { shown, more } = L.fit(L.bars(five, week), 7, 3);
    assert.deepEqual([shown.length, more[2]], [2, 3]);
    assert.deepEqual(L.fit(L.bars(five.slice(0, 3), week), 7, 3), { shown: L.bars(five.slice(0, 3), week), more: [0, 0, 0, 0, 0, 0, 0] });
    const none = L.fit(L.bars(five, week), 7, 0);
    assert.deepEqual([none.shown.length, none.more[2]], [0, 5]);
  });

  test('moving, dropping and resizing', () => {
    const e = ev(T(2026, 12, 23, 9), T(2026, 12, 23, 10, 30));
    assert.deepEqual(L.moveBy(e, 1, -30), ev(T(2026, 12, 24, 8, 30), T(2026, 12, 24, 10)));
    assert.deepEqual(L.placeAt(e, T(2026, 12, 21), 13 * 60), ev(T(2026, 12, 21, 13), T(2026, 12, 21, 14, 30)));
    assert.deepEqual(L.placeAllDay(e, T(2026, 12, 25)), ev(T(2026, 12, 25), T(2026, 12, 26), true));
    assert.deepEqual(L.placeAt(ev(T(2026, 12, 25), T(2026, 12, 26), true), T(2026, 12, 24), 600), ev(T(2026, 12, 24, 10), T(2026, 12, 24, 10, 30)));
    assert.deepEqual(L.resizeTo(e, 'end', day, 480), ev(e.start, T(2026, 12, 23, 9, 15)), 'never shorter than 15 minutes');
    assert.deepEqual(L.resizeTo(e, 'start', day, 480), ev(T(2026, 12, 23, 8), e.end));
    assert.deepEqual(L.resizeTo(ev(day, T(2026, 12, 24), true), 'end', T(2026, 12, 26), 0), ev(day, T(2026, 12, 27), true));
    assert.deepEqual([L.snap(67), L.snap(68)], [60, 75]);
    assert.deepEqual(L.slotSpan({ day, minute: 600 }, { day, minute: 540 }), ev(T(2026, 12, 23, 9), T(2026, 12, 23, 10, 30)));
  });

  test('typed times', () => {
    for (const [text, want] of [['9', 540], ['930', 570], ['0930', 570], ['9:30 pm', 1290], ['9.30', 570], ['17:00', 1020], ['5p', 1020], ['5 PM', 1020], ['5 p.m.', 1020], ['12am', 0], ['12 pm', 720], ['noon', 720], ['9:30\u202fAM', 570], ['25', null], ['9:75', null], ['13pm', null], ['soon', null], ['', null]] as const)
      assert.equal(L.parseTime(text), want, text);
  });

  test('typed dates follow the local order', () => {
    const p = (s: string, l = 'en-AU') => L.parseDate(s, day, l);
    assert.equal(p('3/4/2027'), T(2027, 4, 3));
    assert.equal(p('3/4/2027', 'en-US'), T(2027, 3, 4));
    assert.equal(p('2027-04-03'), T(2027, 4, 3));
    assert.equal(p('24 dec'), T(2026, 12, 24));
    // Without a year it is the nearest one, so that January typed in December isn't eleven months ago.
    assert.equal(p('5 jan'), T(2027, 1, 5)); assert.equal(p('5/1'), T(2027, 1, 5)); assert.equal(p('1/5', 'en-US'), T(2027, 1, 5)); assert.equal(p('1/7'), T(2026, 7, 1)); assert.equal(p('5/1/2026'), T(2026, 1, 5));
    assert.equal(p('Thu, 24 December 2026'), T(2026, 12, 24));
    assert.equal(p('Thu, Dec 24, 2026', 'en-US'), T(2026, 12, 24));
    assert.equal(p('tomorrow'), T(2026, 12, 24));
    assert.equal(p('wed'), T(2026, 12, 30));
    assert.equal(p('28'), T(2026, 12, 28));
    for (const bad of ['31/2/2027', 'whenever', '99', '1/2/3/4', '']) assert.equal(p(bad), null, bad);
  });

  test('to-do groups', () => {
    const g = (d: number | null) => L.dueGroup(d, T(2026, 12, 23, 23, 59), 1);
    assert.deepEqual([g(null), g(T(2026, 12, 22)), g(day), g(T(2026, 12, 24)), g(T(2026, 12, 27)), g(T(2026, 12, 28))], ['none', 'overdue', 'today', 'tomorrow', 'week', 'later']);
  });

  // A process keeps one time zone for life, so each zone is checked in its own.
  for (const zone of ['Australia/Sydney', 'America/New_York', 'Europe/London']) test(`daylight saving in ${zone}`, () => {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, TZ: zone, LAYOUT_ZONE: zone, NODE_TEST_CONTEXT: '' }, stdio: 'pipe' });
  });
}

function zoneChecks(zone: string) {
  // The hour that is skipped in spring and the one that happens twice in autumn, as minutes after midnight.
  const { forward, back, skipped, twice } = {
    'Australia/Sydney': { forward: T(2026, 10, 4), back: T(2027, 4, 4), skipped: 120, twice: 120 },
    'America/New_York': { forward: T(2027, 3, 14), back: T(2026, 11, 1), skipped: 120, twice: 60 },
    'Europe/London': { forward: T(2027, 3, 28), back: T(2026, 10, 25), skipped: 60, twice: 60 },
  }[zone]!;
  assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, zone);
  assert.equal(L.addDays(forward, 1) - forward, 23 * H, 'spring day has 23 hours');
  assert.equal(L.addDays(back, 1) - back, 25 * H, 'autumn day has 25 hours');

  for (const change of [forward, back]) {
    // Weeks and months hold no repeated or missing days, and each starts at midnight.
    for (const days of [L.daysFrom(L.addDays(change, -3), 7), L.monthDays(change, 1), L.monthDays(change, 0)]) {
      assert.equal(new Set(days.map(d => new Date(d).toDateString())).size, days.length);
      assert.ok(days.every(d => L.minuteOf(d) === 0));
      days.forEach((d, i) => assert.equal(L.daysBetween(days[0]!, d), i));
    }
    const before = L.addDays(change, -1), after = L.addDays(change, 1);
    // 9 o'clock is drawn at 9 o'clock on the day the clocks change, and stays there when moved across it.
    const nine = ev(L.at(change, 540), L.at(change, 600));
    assert.deepEqual(L.daySegments([nine], change).map(s => [s.from, s.to]), [[540, 600]]);
    for (const [d, n] of [[before, 1], [before, 2], [after, -1], [after, -2]] as const) {
      const m = L.moveBy(ev(L.at(d, 540), L.at(d, 600)), n);
      assert.deepEqual([L.minuteOf(m.start), L.minuteOf(m.end), m.end - m.start], [540, 600, H]);
    }
    // All-day events run midnight to midnight, however many hours that is.
    const allDay = ev(change, after, true);
    assert.deepEqual(L.moveBy(ev(before, change, true), 1), allDay);
    assert.deepEqual(L.moveBy(allDay, 1), ev(after, L.addDays(change, 2), true));
    assert.deepEqual(L.bars([allDay], L.daysFrom(before, 3)).map(b => [b.col, b.span]), [[1, 1]]);
    assert.deepEqual(L.resizeTo(allDay, 'end', after, 0), ev(change, L.addDays(change, 2), true));
    // Across the changing midnight an event is split at midnight.
    const night = ev(L.at(before, 1380), L.at(change, 30));
    assert.deepEqual([L.daySegments([night], before)[0]!.to, L.daySegments([night], change)[0]!.to], [1440, 30]);
    // A long trip keeps the clock times at both ends.
    const trip = L.moveBy(ev(L.at(L.addDays(change, -5), 540), L.at(L.addDays(change, -3), 1020)), 4);
    assert.deepEqual([L.minuteOf(trip.start), L.minuteOf(trip.end)], [540, 1020]);
  }
  // Creating inside the hour that doesn't exist gives a real, forward-running event.
  const gap = L.slotSpan({ day: forward, minute: skipped + 30 }, { day: forward, minute: skipped + 30 });
  assert.deepEqual([L.minuteOf(gap.start), gap.end - gap.start], [skipped + 90, H / 2]);
  // An hour that starts at a quarter past in the repeated hour ends at the same reading, and still has its real length.
  const start = L.at(back, twice + 15), again = ev(start, start + H);
  assert.equal(L.minuteOf(again.end), twice + 15);
  assert.deepEqual(L.daySegments([again], back).map(s => [s.from, s.to]), [[twice + 15, twice + 75]]);
  // One that begins on the second pass isn't pulled back to the first when it is dropped where it was.
  const second = ev(start + H, start + 1.5 * H);
  assert.deepEqual(L.placeAt(second, back, twice + 15), second);
}
