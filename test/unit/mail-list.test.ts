import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Geometry, MAX_HEIGHT, ScrollMap } from '../../src/renderer/mail/geometry.ts';

const N = 300_000, ROW = 62, HEAD = 30;
const groups = [{ key: 'today', label: 'Today', count: 12 }, { key: 'week', label: 'This week', count: 340 }, { key: 'older', label: 'Older', count: N - 352 }];
const geo = (closed: string[] = []) => new Geometry({ total: N, groups }, new Set(closed), ROW, HEAD);

test('every message has one place, and that place leads back to it', () => {
  const g = geo();
  assert.equal(g.height, N * ROW + 3 * HEAD);
  for (let i = 0; i < N; i += 97) assert.deepEqual(g.at(g.yOf(i)), { row: i });
  for (const y of [0, 700, 25_000, 9_000_000, g.height - 900]) {
    const rows = g.spots(y, y + 900).filter(s => s.kind === 'row');
    assert.ok(rows.length >= 13 && rows.length <= 16);
    rows.forEach((r, i) => i && assert.ok(r.index === rows[i - 1]!.index + 1 && r.y > rows[i - 1]!.y));
  }
});

test('a closed group takes no room and the arrow keys stop on its heading', () => {
  const g = geo(['week']);
  assert.equal(g.height, (N - 340) * ROW + 3 * HEAD);
  assert.deepEqual(g.step({ row: 11 }, 1), { head: 1 });
  assert.deepEqual(g.step({ head: 1 }, 1), { row: 352 });
  assert.deepEqual(g.step({ row: 352 }, -1), { head: 1 });
  assert.equal(g.step({ row: 0 }, -1), null);
  assert.deepEqual([g.edge(-1), g.edge(1)], [{ row: 0 }, { row: N - 1 }]);
});

test('300,000 messages fit a height the browser can lay out, exact at both ends and never out of order', () => {
  const real = geo().height, view = 800, m = new ScrollMap(real, view), end = m.height - view;
  assert.ok(real > MAX_HEIGHT && m.height === MAX_HEIGHT);
  assert.deepEqual([m.toReal(0), m.toReal(end), m.toReal(5000), m.toReal(end - 5000)], [0, real - view, 5000, real - view - 5000]);
  let last = -1;
  for (let s = 0; s <= end; s += 9973) { const v = m.toReal(s); assert.ok(v > last); assert.ok(Math.abs(m.toScroll(v) - s) < .01); last = v; }
  const small = new ScrollMap(5000, view);
  assert.ok(!small.scaled && small.toReal(1234) === 1234 && small.toScroll(9999) === 4200);
});
