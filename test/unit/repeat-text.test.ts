import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Repeat } from '../../src/shared/types.ts';
import { firstOf, follow, monthChoices, newRepeat, repeatText, usualEnd, whichText } from '../../src/renderer/calendar/repeat.ts';

const on = (y: number, m: number, d: number, h = 9) => new Date(y, m - 1, d, h).getTime();
const day = (d: number) => new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(new Date(2024, 0, 7 + d));
const weekly = (days: number[], more: Partial<Repeat> = {}): Repeat => ({ every: 'week', interval: 1, days, nth: null, date: 1, month: 1, until: null, count: null, ...more });

test('how an event repeats is said as a person would', () => {
  assert.equal(repeatText(weekly([1])), `Every week on ${day(1)}`);
  assert.equal(repeatText(weekly([0, 1, 3], { interval: 2 })), `Every 2 weeks on ${day(1)}, ${day(3)} and ${day(0)}`);
  assert.equal(repeatText(weekly([0, 1], {}), 0), `Every week on ${day(0)} and ${day(1)}`);
  assert.equal(repeatText(weekly([1, 2, 3, 4, 5], { count: 10 })), 'Every weekday, 10 times');
  assert.equal(repeatText({ ...weekly([]), every: 'day', interval: 3 }), 'Every 3 days');
  assert.equal(repeatText({ ...weekly([2]), every: 'month', nth: 2 }), `Every month on the second ${day(2)}`);
  assert.equal(repeatText({ ...weekly([]), every: 'month', date: 31 }), 'Every month on the last day');
  assert.equal(repeatText({ ...weekly([1, 2, 3, 4, 5]), every: 'month', nth: -1 }), 'Every month on the last weekday');
});

test('a month offers the ways its day can be counted', () => {
  const all = (t: number) => monthChoices(newRepeat('month', t), t).map(whichText);
  assert.deepEqual(all(on(2027, 1, 12)), ['day 12', `the second ${day(2)}`]);
  assert.deepEqual(all(on(2027, 1, 26)), ['day 26', `the fourth ${day(2)}`, `the last ${day(2)}`]);
  assert.deepEqual(all(on(2027, 1, 29)), ['day 29', `the last ${day(5)}`]); // a fifth Friday isn't in every month
  assert.deepEqual(all(on(2027, 4, 30)), ['day 30', 'the last day', `the last ${day(5)}`]);
  assert.deepEqual(all(on(2027, 1, 31)), ['the last day', `the last ${day(0)}`]);
});

test('moving the first date takes the days along that went by it', () => {
  const mon = on(2027, 1, 11), wed = on(2027, 1, 20);
  assert.deepEqual(follow(weekly([1]), mon, wed).days, [3]);
  assert.deepEqual(follow(weekly([1, 5]), mon, wed).days, [1, 5], 'days someone chose stay');
  assert.equal(follow(newRepeat('month', mon), mon, wed).date, 20);
  const second = { ...newRepeat('month', mon), nth: 2, days: [1] }, moved = follow(second, mon, wed);
  assert.deepEqual([moved.nth, moved.days], [3, [3]]);
  assert.deepEqual([follow(newRepeat('year', mon), mon, on(2027, 3, 2)).month, follow(newRepeat('year', mon), mon, on(2027, 3, 2)).date], [3, 2]);
});

test('the first date of a weekly event is the first of its days, and the end offered is well after it', () => {
  const mon = on(2027, 1, 11);
  assert.equal(firstOf(weekly([3, 5]), mon), on(2027, 1, 13));
  assert.equal(firstOf(weekly([1, 3]), mon), mon);
  assert.equal(usualEnd(newRepeat('week', mon), mon), '2027-07-11');
});
