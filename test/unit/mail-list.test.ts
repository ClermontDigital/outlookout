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

test('the messages of an open conversation have a height of their own, and everything still leads back to its place', () => {
  // Today: rows 0-11, and the conversation on row 3 is open with 5 messages. Older: its first row is open with 2, its last with 3.
  const layout = { total: 30, groups: [{ key: 'today', label: 'Today', count: 12, conversations: 7 }, { key: 'older', label: 'Older', count: 18, conversations: 13 }], opened: [{ row: 3, lines: 5 }, { row: 12, lines: 2 }, { row: 26, lines: 3 }] };
  const g = new Geometry(layout, new Set(), ROW, HEAD, 28), child = (i: number) => (i > 3 && i < 9) || i === 13 || i === 14 || i > 26;
  assert.equal(g.height, 20 * ROW + 10 * 28 + 2 * HEAD); let y = HEAD;
  for (let i = 0; i < 30; i++) { if (i === 12) y += HEAD; assert.equal(g.yOf(i), y, `row ${i}`); assert.deepEqual([g.at(y), g.at(y + g.heightOf(i) - 1)], [{ row: i }, { row: i }]); assert.equal(g.heightOf(i), child(i) ? 28 : ROW); y += g.heightOf(i); }
  assert.deepEqual(g.spots(0, g.height).filter(s => s.kind === 'row').map(s => s.index), Array.from({ length: 30 }, (_, i) => i));
  for (let i = 0; i < 29; i++) { assert.deepEqual(g.step({ row: i }, 1), { row: i + 1 }); assert.deepEqual(g.step({ row: i + 1 }, -1), { row: i }); }
  assert.deepEqual(g.blocks.filter(b => b.head).map(b => [b.key, b.shown]), [['today', 7], ['older', 13]]); assert.deepEqual([g.blocks[g.headOf(8)]!.key, g.blocks[g.headOf(29)]!.key], ['today', 'older']); assert.deepEqual([g.edge(-1), g.edge(1)], [{ row: 0 }, { row: 29 }]);
  const shut = new Geometry(layout, new Set(['today']), ROW, HEAD, 28); assert.deepEqual(shut.step({ row: 12 }, -1), { head: 0 }); assert.equal(shut.yOf(12), 2 * HEAD); assert.equal(shut.yOf(13), 2 * HEAD + ROW); assert.equal(shut.blocks[0]!.shown, 7); assert.equal(shut.height, g.height - 7 * ROW - 5 * 28);
});
