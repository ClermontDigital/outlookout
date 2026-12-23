import type { ListLayout } from '../../shared/types.ts';

/** Where a row sits: a message by its position in the query, or the header of a group. */
export type Spot = { kind: 'row'; index: number; y: number } | { kind: 'head'; group: number; y: number };
export type Stop = { row: number } | { head: number };
/** h: how high its rows are. shown: what the heading counts, which leaves out the messages of opened conversations. */
type Block = { key: string; label: string; count: number; start: number; top: number; open: boolean; head: number; h: number; shown: number };

/** Pixel positions for a grouped list of any length, worked out from group sizes alone. The messages of an open conversation are a block of their own, without a heading. */
export class Geometry {
  readonly blocks: Block[] = [];
  readonly height: number;
  readonly total: number;
  readonly rowH: number;
  constructor(layout: ListLayout, closed: ReadonlySet<string>, rowH: number, headH: number, lineH = rowH) {
    this.rowH = rowH; this.total = layout.total;
    const opened = layout.opened ?? []; let start = 0, top = 0, next = 0;
    const add = (key: string, label: string, count: number, head: number, shown = count) => {
      const end = start + count, open = !head || !closed.has(key); let b = { key, label, open, head, shown };
      const put = (count: number, h: number) => { this.blocks.push({ ...b, count, start, top, h }); start += count; top += b.head + (open ? count * h : 0); b = { key: '', label: '', open, head: 0, shown: 0 }; };
      for (; next < opened.length && opened[next]!.row < end; next++) if (open) { put(opened[next]!.row + 1 - start, rowH); put(opened[next]!.lines, lineH); }
      if (start < end) put(end - start, rowH);
    };
    for (const g of layout.groups) if (g.count > 0) add(g.key, g.label, g.count, headH, g.conversations);
    if (start < layout.total) add('', '', layout.total - start, 0);
    this.height = top;
  }
  private find(hit: (b: Block) => boolean): number {
    let lo = 0, hi = this.blocks.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (hit(this.blocks[mid]!)) lo = mid; else hi = mid - 1; }
    return lo;
  }
  groupOf(index: number) { return this.find(b => b.start <= index); }
  /** The group with a heading that this row is under, or -1. */
  headOf(index: number) { let g = this.groupOf(index); while (g >= 0 && !this.blocks[g]?.head) g--; return g; }
  heightOf(index: number) { return this.blocks[this.groupOf(index)]?.h ?? this.rowH; }
  /** Top edge of a message; for a message in a closed group, its header. */
  yOf(index: number) { const b = this.blocks[this.groupOf(index)]; return !b ? 0 : b.open ? b.top + b.head + (index - b.start) * b.h : b.top; }
  yOfStop(s: Stop) { return 'row' in s ? this.yOf(s.row) : this.blocks[s.head]?.top ?? 0; }
  at(y: number): Stop | null {
    if (!this.blocks.length) return null;
    const g = this.find(b => b.top <= y), b = this.blocks[g]!;
    if (!b.open) return { head: g };
    return { row: b.start + Math.max(0, Math.min(b.count - 1, Math.floor((y - b.top - b.head) / b.h))) };
  }
  /** Everything touching the band from y0 to y1. */
  spots(y0: number, y1: number): Spot[] {
    const out: Spot[] = [];
    for (let g = this.find(b => b.top <= y0); g < this.blocks.length; g++) {
      const b = this.blocks[g]!;
      if (b.top >= y1) break;
      if (b.head && b.top + b.head > y0) out.push({ kind: 'head', group: g, y: b.top });
      if (!b.open) continue;
      const base = b.top + b.head, from = Math.max(0, Math.floor((y0 - base) / b.h)), to = Math.min(b.count, Math.ceil((y1 - base) / b.h));
      for (let i = from; i < to; i++) out.push({ kind: 'row', index: b.start + i, y: base + i * b.h });
    }
    return out;
  }
  /** The next place the arrow keys can go. Headers are only stops while their group is closed. */
  step(from: Stop, d: 1 | -1): Stop | null {
    const g = 'head' in from ? from.head : this.groupOf(from.row), b = this.blocks[g];
    if (!b) return null;
    if ('row' in from && b.open) { const i = from.row + d; if (i >= b.start && i < b.start + b.count) return { row: i }; }
    const n = this.blocks[g + d];
    return !n ? null : !n.open ? { head: g + d } : { row: d > 0 ? n.start : n.start + n.count - 1 };
  }
  edge(d: 1 | -1): Stop | null {
    const g = d < 0 ? 0 : this.blocks.length - 1, b = this.blocks[g];
    return !b ? null : !b.open ? { head: g } : { row: d < 0 ? b.start : b.start + b.count - 1 };
  }
}

/** Chromium can't lay out an element taller than about 33 million pixels, and loses whole pixels well before that. */
export const MAX_HEIGHT = 10_000_000;
const EXACT = 200_000;

/**
 * Maps the list's real height onto a scroll range the browser can handle. Near both ends the two match pixel for
 * pixel, so the first and last few thousand rows scroll natively; only the middle is squeezed.
 */
export class ScrollMap {
  readonly height: number;
  private real: number; private view: number; private max: number;
  constructor(real: number, view: number, max = MAX_HEIGHT) { this.real = real; this.view = view; this.max = max; this.height = Math.min(real, max); }
  get scaled() { return this.real > this.max; }
  get end() { return Math.max(0, this.real - this.view); }
  private get edge() { return Math.min(EXACT, this.max / 4); }
  /** List position to scrollTop. */
  toScroll(v: number) {
    const end = Math.max(0, this.height - this.view), e = this.edge;
    if (!this.scaled || v <= e) return Math.max(0, Math.min(v, end));
    if (v >= this.end - e) return end - (this.end - v);
    return e + (v - e) * (end - 2 * e) / (this.end - 2 * e);
  }
  /** scrollTop to list position. */
  toReal(s: number) {
    const end = Math.max(0, this.height - this.view), e = this.edge;
    if (!this.scaled || s <= e) return Math.max(0, Math.min(s, this.end));
    if (s >= end - e) return this.end - (end - s);
    return e + (s - e) * (this.end - 2 * e) / (end - 2 * e);
  }
}
