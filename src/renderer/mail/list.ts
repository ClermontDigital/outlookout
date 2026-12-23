import { useSyncExternalStore } from 'react';
import type { ListLayout, MessageQuery, MessageRow } from '../../shared/types.ts';
import { call, on } from '../lib/api.ts';
import { get, set, toast } from '../lib/store.ts';
import { isOwnInbox } from './folders.ts';
import { Geometry, type Stop } from './geometry.ts';

export const PAGE = 100;
const OVERSCAN = 8;
const EMPTY: ListLayout = { total: 0, groups: [] };
type Pick = 'only' | 'toggle' | 'range' | 'add' | 'focus';
/** Where someone was in a list: the first message in view, how far it was scrolled past, and what was selected. */
interface Place { of: string; top: number; edge?: number; into: number; row: number; selection: number[]; focused: number | null; auto: boolean; keepUnread: number | null }
const same = (q: MessageQuery) => JSON.stringify([q.folder, q.filter, q.sort, q.desc]), exact = (q: MessageQuery) => JSON.stringify([same(q), q.search, q.scope, q.everywhere]);

/**
 * The message list's data: which rows exist, which are loaded, where the view is scrolled to and what is selected.
 * What is on screen is only ever replaced by a complete newer answer, so changes in the mailbox don't flicker.
 */
class MailList {
  q: MessageQuery = get().query;
  layout: ListLayout | null = null;
  geo = new Geometry(EMPTY, new Set(), 62, 30);
  error = '';
  /** Scroll position in list pixels. `jump` goes up when the app, not the person, moved it. */
  top = 0; jump = 0; viewH = 600; rowH = 62; headH = 30;
  cursor: Stop | null = null;
  /** The app chose this selection, so looking at it must not mark it read. */
  auto = true;
  /** Marked unread by hand while open: leave it that way until something else is selected. */
  keepUnread: number | null = null;
  private pages = new Map<number, MessageRow[]>();
  private rows = new Map<number, MessageRow>();
  private loading = new Set<number>();
  private closed = new Set<string>();
  private anchor: { index: number; id: number } | null = null;
  private epoch = 0; private gen = 0; private picks = 0;
  private wanted: number | null = null;
  /** Enter was pressed in the search box, and the results are still on their way. */
  private entering = false;
  /** Kept while searching, so that leaving the search leads back to it. */
  private place: Place | null = null;
  private held: number | null = null; private stale = false;
  private opening = false; private refreshing = false; private again = false; private retries = 0; private timer = 0;
  private version = 0; private listeners = new Set<() => void>();

  subscribe = (l: () => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  snapshot = () => this.version;
  private emit() { this.version++; for (const l of this.listeners) l(); }

  row(index: number) { return this.pages.get(Math.floor(index / PAGE))?.[index % PAGE]; }
  byId(id: number) { return this.rows.get(id); }
  get total() { return this.layout?.total ?? 0; }
  isClosed(key: string) { return this.closed.has(this.q.sort + key); }
  /** The words to mark in the message being read, as the address of its body wants them. */
  get marks() { return this.q.search ? this.layout?.found?.words.filter(w => !w.field || w.field === 'body').map(w => `find=${encodeURIComponent(w.exact ? `"${w.text}"` : w.text)}`).join('&') ?? '' : ''; }

  private measured(layout: ListLayout, sort = this.q.sort) { return new Geometry(layout, { has: (k: string) => this.closed.has(sort + k) } as ReadonlySet<string>, this.rowH, this.headH); }
  private measure() { this.geo = this.measured(this.layout ?? EMPTY); }
  private clamp() { this.top = Math.max(0, Math.min(this.top, this.geo.height - this.viewH)); }
  resize(viewH: number, rowH: number, headH: number) {
    if (viewH === this.viewH && rowH === this.rowH && headH === this.headH) return;
    const at = this.top > 0 ? this.geo.at(this.top) : null, into = at ? this.top - this.geo.yOfStop(at) : 0;
    const same = rowH === this.rowH && headH === this.headH, grow = into < 0 ? headH / this.headH : rowH / this.rowH;
    this.viewH = viewH; this.rowH = rowH; this.headH = headH;
    this.measure();
    if (!same && at) { this.top = this.geo.yOfStop(at) + into * grow; this.jump++; }
    this.clamp(); this.ensure(); this.emit();
  }

  // ---- loading ----------------------------------------------------------------------------------
  /** Show a different folder, search, filter or order. */
  async open(q: MessageQuery) {
    const my = ++this.epoch, picks = this.picks;
    let done = false, clicked: number | null = null;
    this.opening = true;
    // A message clicked in the old list while waiting is the one they mean, if it is in this list too. Never put another in its place.
    const chosen = () => this.wanted ?? clicked ?? (this.picks !== picks && !this.auto ? get().focused : null);
    if (q.search && !this.q.search) this.place = this.here() ?? this.place;
    const back = !q.search && this.wanted === null && this.place?.of === same(q) ? this.place : null;
    // Asked for once more, as by choosing the filter that is on already: what is on screen stays until the answer is in.
    const again = !!this.layout && exact(q) === exact(this.q);
    // Keep the old list for a moment: most answers arrive before anyone could see a blank. What can't be seen any more is not selected either, so no key can touch it.
    const slow = setTimeout(() => { if (my !== this.epoch || done || again) return; clicked = chosen(); this.show(q, null, new Map()); set({ selection: [], focused: null }); }, 160);
    try {
      const [layout, first] = await Promise.all([call('messages.layout', q), call('messages.page', q, 0, PAGE)]);
      let wanted = chosen(), at = -1;
      for (let last: number | null = null; wanted !== last && my === this.epoch; wanted = chosen()) { last = wanted; at = wanted === null ? -1 : await call('messages.locate', q, wanted); }
      if (back && this.wanted === null && at < 0 && layout.total) { const go = await this.back(q, layout, first, back); if (my !== this.epoch) return; done = true; this.place = null; this.entering = false; go(); return; }
      if (my !== this.epoch) return;
      if (again && wanted !== null && this.wanted === null) { done = true; this.entering = false; if (!q.search) this.place = null; this.q = q; this.changed(); return; }
      const enter = this.entering; done = true; this.wanted = null; this.entering = false; if (!q.search) this.place = null;
      this.show(q, layout, new Map([[0, first]]));
      if (at >= 0) { await this.pick({ row: at }, 'only', wanted!); this.reveal('middle'); }
      else if (layout.total && !q.search) { const s = this.geo.edge(-1); if (s) await this.pick(s, 'only', undefined, true); }
      else { this.cursor = null; this.anchor = null; set({ selection: [], focused: null }); if (enter) await this.go('home'); }
    } catch (e) {
      if (my !== this.epoch) return;
      done = true; this.entering = false; this.show(q, EMPTY, new Map()); set({ selection: [], focused: null }); this.error = (e as Error).message; this.emit();
    } finally {
      clearTimeout(slow);
      if (my === this.epoch) { this.opening = false; if (this.again && !this.refreshing) { this.again = false; this.changed(); } }
    }
  }
  private show(q: MessageQuery, layout: ListLayout | null, pages: Map<number, MessageRow[]>, top = 0) {
    this.gen++; this.q = q; this.layout = layout; this.error = ''; this.held = null; this.stale = false;
    this.picks++; // A selection still being worked out was about the list before.
    this.put(pages); this.measure(); this.top = top; this.clamp(); this.jump++; this.cursor = null;
    this.emit();
  }
  private here(): Place | null {
    if (!this.layout) return null;
    const at = this.geo.at(this.top), row = !at ? 0 : 'row' in at ? at.row : this.geo.blocks[at.head]!.start;
    return { of: same(this.q), top: this.top, edge: this.top > 0 ? this.row(row)?.id : undefined, into: this.top - this.geo.yOf(row), row: this.cursor && 'row' in this.cursor ? this.cursor.row : 0,
      selection: get().selection, focused: get().focused, auto: this.auto, keepUnread: this.keepUnread };
  }
  /** Get the list ready the way it was, with what has changed since. Mail that has gone leaves the selection. */
  private async back(q: MessageQuery, layout: ListLayout, first: MessageRow[], p: Place): Promise<() => void> {
    const find = (id: number) => call('messages.locate', q, id), picked = p.selection.length <= 100 ? p.selection : p.selection.filter(id => id === p.focused);
    const [edge, focus, ...found] = await Promise.all([p.edge === undefined ? -1 : find(p.edge), p.focused === null ? -1 : find(p.focused), ...picked.map(find)]);
    const geo = this.measured(layout, q.sort), top = Math.max(0, Math.min(edge! >= 0 ? geo.yOf(edge!) + p.into : p.top, geo.height - this.viewH));
    const pages = new Map(await Promise.all([...this.visiblePages(geo, top)].map(async n => [n, n ? await call('messages.page', q, n * PAGE, PAGE) : first] as const)));
    return () => {
      this.show(q, layout, pages, top);
      if (focus! < 0) { void this.pick({ row: Math.min(p.row, layout.total - 1) }, 'only', undefined, true); return; }
      this.picks++; this.cursor = { row: focus! }; this.anchor = { index: focus!, id: p.focused! }; this.auto = p.auto; this.keepUnread = p.keepUnread;
      set({ selection: picked.filter((_, i) => found[i]! >= 0), focused: p.focused }); this.ensure(); this.emit();
    };
  }
  private put(pages: Map<number, MessageRow[]>) {
    this.pages = pages; this.loading.clear(); this.rows = new Map();
    for (const p of pages.values()) for (const r of p) this.rows.set(r.id, r);
  }
  private visiblePages(geo = this.geo, top = this.top) {
    const out = new Set<number>(), pad = OVERSCAN * this.rowH;
    for (const s of geo.spots(Math.max(0, top - pad), top + this.viewH + pad)) if (s.kind === 'row') out.add(Math.floor(s.index / PAGE));
    return out;
  }
  /** Load whatever is on screen and missing. */
  ensure() {
    if (!this.layout) return;
    const gen = this.gen, q = this.q;
    for (const p of this.visiblePages()) {
      if (this.pages.has(p) || this.loading.has(p) || this.loading.size > 3) continue;
      this.loading.add(p);
      call('messages.page', q, p * PAGE, PAGE).then(rows => {
        if (gen !== this.gen) return;
        this.loading.delete(p); this.pages.set(p, rows);
        for (const r of rows) this.rows.set(r.id, r);
        if (this.pages.size > 80) { const near = this.visiblePages(), far = [...this.pages.keys()].filter(k => !near.has(k))[0]; if (far !== undefined) { for (const r of this.pages.get(far)!) this.rows.delete(r.id); this.pages.delete(far); } }
        this.ensure(); this.emit();
      }, () => { if (gen === this.gen) { this.loading.delete(p); setTimeout(() => { if (gen === this.gen) this.ensure(); }, 1000); } });
    }
  }

  /** The mailbox changed. Batches bursts, so a big sync doesn't redraw the list for every message. */
  changed(folderIds?: number[]) {
    const { folder, search, scope } = this.q;
    const ids = folder === 'inboxes' ? get().folders.filter(isOwnInbox).map(f => f.id) : [folder];
    if (folderIds && !(search && scope && scope !== 'folder') && !folderIds.some(f => ids.includes(f))) return;
    if (this.held !== null && this.held === get().focused) { this.stale = true; return; }
    if (this.timer) return;
    this.timer = window.setTimeout(() => { this.timer = 0; void this.refresh(); }, this.refreshing ? 250 : 30);
  }
  release() { this.held = null; if (this.stale) { this.stale = false; void this.refresh(); } }

  async refresh() {
    // A list on its way is not asked for again, or during a big sync it would never arrive.
    if (this.refreshing || this.opening) { this.again = true; return; }
    if (!this.layout) return void this.open(this.q);
    this.refreshing = true;
    const epoch = this.epoch, q = this.q, before = this.geo;
    try {
      let focused = get().focused, anchor = this.anchor;
      const find = (id?: number | null) => id === null || id === undefined ? Promise.resolve(-1) : call('messages.locate', q, id);
      const picked = () => Promise.all([find(focused), anchor && anchor.id !== focused ? find(anchor.id) : -1]);
      const read = async () => {
        const at = before.at(this.top), edgeRow = at && 'row' in at && this.top > 0 ? this.row(at.row) : undefined;
        const [layout, edge, places] = await Promise.all([call('messages.layout', q), find(edgeRow?.id), picked()]), geo = this.measured(layout, q.sort);
        const shift = edge >= 0 && at && 'row' in at ? geo.yOf(edge) - before.yOf(at.row) : 0;
        const need = [...this.visiblePages(geo, Math.max(0, Math.min(this.top + shift, geo.height - this.viewH)))];
        const rows = need.map(async p => [p, await call('messages.page', q, p * PAGE, PAGE)] as const);
        const [version, pages] = await Promise.all([call('messages.version', q), Promise.all(rows)]); // Asked last, so it is answered last.
        return { layout, shift, places, pages: new Map(pages), whole: version === layout.version };
      };
      let now = await read();
      // Something changed halfway: the headings would belong to other messages than the ones under them.
      if (!now.whole && epoch === this.epoch) now = await read();
      const { layout, shift, pages } = now; let [cur, anc] = now.places;
      // Another message was picked meanwhile: the arrow keys go on from where that one is now.
      for (let i = 0; i < 5 && get().focused !== focused; i++) { focused = get().focused; anchor = this.anchor; [cur, anc] = await picked(); }
      if (get().focused !== focused) this.again = true;
      // The rows just read know best: a place that was looked up later can be from after another change.
      const seen = (id: number | null | undefined, found: number) => { for (const [p, rows] of pages) { const i = rows.findIndex(r => r.id === id); if (i >= 0) return p * PAGE + i; } return found; };
      cur = seen(focused, cur); anc = seen(anchor?.id, anc);
      if (epoch !== this.epoch) return;
      // Another list took its place meanwhile, and may have been read before this change.
      if (q !== this.q) { this.again = true; return; }
      this.gen++; this.layout = layout; this.error = ''; this.put(pages); this.measure();
      if (shift) { this.top += shift; this.jump++; }
      this.clamp();
      if (get().focused === focused && focused !== null) {
        const old = this.cursor && 'row' in this.cursor ? this.cursor.row : 0;
        if (cur >= 0) this.cursor = { row: cur };
        else if (layout.total && q.filter === 'all' && !q.search) void this.pick(this.geo.at(this.geo.yOf(Math.min(old, layout.total - 1)) + this.headH) ?? { row: 0 }, 'only', undefined, true);
        else if (!layout.total && q.filter === 'all') { this.cursor = null; set({ selection: [], focused: null }); }
        else this.cursor = layout.total ? { row: Math.min(old, layout.total - 1) } : null;
      } else if (focused === null && !get().selection.length && layout.total && !q.search && !this.cursor) void this.pick({ row: 0 }, 'only', undefined, true);
      const from = this.anchor;
      if (from) { const i = seen(from.id, from.id === focused ? cur : from.id === anchor?.id ? anc : from.index); this.anchor = i >= 0 ? { id: from.id, index: i } : null; }
      this.retries = 0; this.ensure(); this.emit();
    } catch { if (this.retries++ < 5) setTimeout(() => this.changed(), 1000 * this.retries); /* Keep showing the last good list meanwhile. */ }
    finally { this.refreshing = false; if (this.again) { this.again = false; this.changed(); } }
  }

  // ---- scrolling --------------------------------------------------------------------------------
  /** Bring the cursor into view. */
  reveal(how: 'nearest' | 'middle' = 'nearest') {
    if (!this.cursor) return;
    const y = this.geo.yOfStop(this.cursor), h = 'row' in this.cursor ? this.rowH : this.headH;
    // Show a group's header along with its first message.
    const first = 'row' in this.cursor && this.geo.blocks.some(b => b.head && b.start === (this.cursor as { row: number }).row) ? this.headH : 0;
    const was = this.top;
    if (how === 'middle' && (y < was || y + h > was + this.viewH)) this.top = y - (this.viewH - h) / 2;
    else if (y - first < this.top) this.top = y - first;
    else if (y + h > this.top + this.viewH) this.top = y + h - this.viewH;
    this.clamp();
    if (this.top !== was) { this.jump++; this.ensure(); }
    this.emit();
  }
  toggleGroup(g: number, open?: boolean) {
    const b = this.geo.blocks[g]; if (!b?.head) return;
    const key = this.q.sort + b.key;
    if (open ?? !b.open) this.closed.delete(key); else this.closed.add(key);
    this.measure(); this.clamp(); this.jump++; this.ensure(); this.emit();
  }
  toggleAllGroups(open: boolean) { for (const b of this.geo.blocks) if (b.head) { if (open) this.closed.delete(this.q.sort + b.key); else this.closed.add(this.q.sort + b.key); } this.measure(); this.clamp(); this.jump++; this.ensure(); this.emit(); }

  // ---- selection --------------------------------------------------------------------------------
  private async idsIn(a: number, b: number): Promise<number[]> {
    const from = Math.min(a, b), to = Math.max(a, b), out: number[] = [];
    for (let i = from; i <= to; i++) { const r = this.row(i); if (!r) return call('messages.ids', this.q, from, to - from + 1); out.push(r.id); }
    return out;
  }
  async pick(to: Stop, how: Pick = 'only', known?: number, auto = false) {
    const my = ++this.picks;
    this.cursor = to; this.auto = auto;
    if ('head' in to) { this.anchor = null; if (how !== 'focus') set({ selection: [], focused: null }); this.emit(); return; }
    if (how === 'focus') { this.emit(); return; }
    const id = known ?? this.row(to.row)?.id ?? (await call('messages.ids', this.q, to.row, 1).catch(() => []))[0];
    if (my !== this.picks || id === undefined) return;
    const s = get().selection;
    let selection = [id];
    if (how === 'toggle') { selection = s.includes(id) ? s.filter(x => x !== id) : [...s, id]; this.anchor = { index: to.row, id }; }
    else if ((how === 'range' || how === 'add') && this.anchor) {
      const range = await this.idsIn(this.anchor.index, to.row).catch(() => [id]);
      if (my !== this.picks) return;
      selection = how === 'add' ? [...new Set([...s, ...range])] : range;
    } else this.anchor = { index: to.row, id };
    if (this.keepUnread !== id) this.keepUnread = null;
    set({ selection, focused: id });
    if (this.held !== null && this.held !== id) this.release();
    this.emit();
  }
  /** Arrow keys, paging and Home/End. */
  async go(where: 'up' | 'down' | 'pageup' | 'pagedown' | 'home' | 'end', how: Pick = 'only') {
    const from = this.cursor ?? null;
    let to: Stop | null;
    if (!from || where === 'home' || where === 'end') to = this.geo.edge(where === 'end' ? 1 : -1);
    else if (where === 'up' || where === 'down') to = this.geo.step(from, where === 'up' ? -1 : 1);
    else {
      const y = this.geo.yOfStop(from), page = Math.max(this.rowH, this.viewH - this.rowH);
      to = this.geo.at(Math.max(0, Math.min(this.geo.height - 1, y + (where === 'pageup' ? -page : page) + 1)));
    }
    if (!to) return;
    const done = this.pick(to, how);
    this.reveal();
    await done;
  }
  /** To the first message of what was just asked for, and not of what is still on screen. */
  first() { if (this.q === get().query && this.layout) return this.go('home'); this.entering = true; }
  async all() {
    if (!this.total) return;
    const my = ++this.picks, ids = await call('messages.ids', this.q, 0, this.total).catch(() => null);
    if (my !== this.picks || !ids) return;
    this.anchor = { index: 0, id: ids[0]! }; this.auto = false;
    set(s => ({ selection: ids, focused: s.focused ?? ids[0]! })); this.emit();
  }
  /** What Outlook selects once these are gone: the next message, or the one before when there is no next. Undefined when that is not for this to say, also because something else was picked or opened meanwhile. */
  async after(gone: number[]): Promise<{ row: number; id: number } | null | undefined> {
    const focused = get().focused, out = new Set(gone);
    if (focused === null || !out.has(focused) || !this.cursor || !('row' in this.cursor)) return undefined;
    if (gone.length >= this.total) return null;
    const ids = new Map<number, number>(), my = this.picks;
    for (const d of [1, -1] as const) {
      for (let s = this.geo.step(this.cursor, d); s && 'row' in s; s = this.geo.step(s, d)) {
        const i: number = s.row;
        let id = this.row(i)?.id ?? ids.get(i);
        if (id === undefined) { const from = d > 0 ? i : Math.max(0, i - 499); (await call('messages.ids', this.q, from, 500)).forEach((x, k) => ids.set(from + k, x)); if (my !== this.picks) return undefined; id = ids.get(i); }
        if (id !== undefined && !out.has(id)) return { row: i, id };
      }
    }
    return null;
  }

  /** Show a change at once, ahead of the engine confirming it. */
  patch(ids: number[], change: Partial<MessageRow>) {
    for (const id of ids) {
      const r = this.rows.get(id); if (!r) continue;
      const next = { ...r, ...change }; this.rows.set(id, next);
      for (const p of this.pages.values()) { const i = p.indexOf(r); if (i >= 0) { p[i] = next; break; } }
    }
    // Reading a message in an unread-only list mustn't pull it out from under the reader.
    if (change.isRead && (this.q.filter === 'unread' || /is:unread/i.test(this.q.search ?? '')) && ids.includes(get().focused ?? -1)) this.held = get().focused;
    this.emit();
  }
  /** Open the folder a message is in and select it there. */
  async showMessage(id: number) {
    const m = await call('messages.get', id).catch(() => null);
    if (!m) { toast('That message is no longer in your mailbox.'); return; }
    this.wanted = id;
    const inbox = get().query.folder === 'inboxes' && get().folders.some(f => f.id === m.folderId && isOwnInbox(f));
    set({ module: 'mail', query: { folder: inbox ? 'inboxes' : m.folderId, filter: 'all', sort: 'date', desc: true } });
  }
}

export const list = new MailList();
/** Redraw when the list changes. */
export function useMailList() { useSyncExternalStore(list.subscribe, list.snapshot); return list; }

on('messages', e => list.changed(e.folderIds));
on('new-mail', () => list.release());
on('engine', e => { if (e.state === 'ready') list.changed(); });
export const setQuery = (patch: Partial<MessageQuery>) => set(s => ({ query: { ...s.query, ...patch } }));
export const openFolder = (folder: MessageQuery['folder']) => set(s => ({ module: 'mail', query: { ...s.query, folder, filter: 'all', search: undefined, scope: undefined, everywhere: undefined } }));
/** Back to the list, where it was before the search. */
export const leaveSearch = () => setQuery({ search: undefined, scope: undefined, everywhere: undefined });
