import { useSyncExternalStore } from 'react';
import type { Conversation, ListLayout, MessageQuery, MessageRow } from '../../shared/types.ts';
import { call, on } from '../lib/api.ts';
import { get, set, toast } from '../lib/store.ts';
import { isOwnInbox } from './folders.ts';
import { Geometry, type Stop } from './geometry.ts';

export const PAGE = 100;
const OVERSCAN = 8;
const EMPTY: ListLayout = { total: 0, groups: [] };
type Pick = 'only' | 'toggle' | 'range' | 'add' | 'focus';
/** Where someone was in a list: the first message in view, how far it was scrolled past, and what was selected. */
interface Place { of: string; top: number; edge?: MessageRow; into: number; row: number; selection: number[]; focused: number | null; auto: boolean; keepUnread: number | null; open: number[]; onHead: boolean; whole: number | null }
const listed = (q: MessageQuery) => JSON.stringify([q.folder, q.filter, q.sort, q.desc]), same = (q: MessageQuery) => JSON.stringify([listed(q), q.conversations, q.others]), exact = (q: MessageQuery) => JSON.stringify([same(q), q.search, q.scope, q.everywhere]);

/** The messages of this list that a row stands for: all of a conversation, and none for one that is in another folder and only shown. */
const standsFor = (r: MessageRow) => r.within?.elsewhere ? [] : r.conversation?.ids ?? [r.id];
/** Whether this is the row where a message is found. head: looking for the row of its conversation, rather than for its own below that when it is open. */
const holds = (r: MessageRow, id: number, head: boolean) => r.within ? !head && r.id === id : (head || !r.conversation?.open) && (r.id === id || !!r.conversation?.ids.includes(id));
/** A category that is put on messages or taken off them. Without a name it's about all of them. */
export interface Tag { name: string | null; on: boolean }
const tagged = (was: string[], { name, on }: Tag) => name === null ? [] : on ? [...new Set([...was, name])] : was.filter(n => n !== name);
/** What a conversation's own row says about it, from rows of the messages. */
const together = (rows: MessageRow[]): Conversation => {
  const n = (is: (r: MessageRow) => boolean) => rows.filter(is), categories: Record<string, number> = {}; for (const r of rows) for (const c of r.categories) categories[c] = (categories[c] ?? 0) + 1;
  return { id: 0, ids: rows.map(r => r.id), others: 0, people: [...new Set(rows.map(r => r.fromName || r.fromAddr))], open: false, unread: n(r => !r.isRead).length, flagged: n(r => r.flag === 1).map(r => r.id), done: n(r => r.flag === 2).map(r => r.id), attachments: n(r => r.hasAttachments).length, important: n(r => r.importance === 2).length, categories };
};
/** More conversations than this aren't open at once. */
const OPEN = 100;
/** Of more selected messages than this, only those on screen are known. */
const KNOWN = 500;

/**
 * The message list's data: which rows exist, which are loaded, where the view is scrolled to and what is selected.
 * What is on screen is only ever replaced by a complete newer answer, so changes in the mailbox don't flicker.
 *
 * With conversations a row stands for several messages, or is one of those below an open one. The engine counts and places all rows, so
 * here they are rows like any other. The selection is always the messages themselves, so what is done to it is never more than was chosen.
 */
class MailList {
  q: MessageQuery = get().query;
  layout: ListLayout | null = null;
  geo = new Geometry(EMPTY, new Set(), 62, 30);
  error = '';
  /** Scroll position in list pixels. `jump` goes up when the app, not the person, moved it. */
  top = 0; jump = 0; viewH = 600; rowH = 62; headH = 30; lineH = 28;
  cursor: Stop | null = null;
  /** The app chose this selection, so looking at it must not mark it read. */
  auto = true;
  /** Marked unread by hand while open: leave it that way until something else is selected. */
  keepUnread: number | null = null;
  private pages = new Map<number, MessageRow[]>();
  private rows = new Map<number, MessageRow>();
  /** The rows of conversations, by the conversation. */
  private heads = new Map<number, MessageRow>();
  /** What is known of selected messages that have no row just now: the list was scrolled far away from them, or they aren't all of their conversation any more. By the message. */
  private kept = new Map<number, MessageRow>();
  /** What the queries were made from that also say how conversations are shown. */
  private asked = new WeakMap<MessageQuery, MessageQuery>();
  /** The conversations that are to be open. The list follows as soon as it has their messages. */
  private want: number[] = [];
  /** The cursor is on a conversation's own row rather than on a message below it. The newest message is on both. */
  private onHead = true;
  /** This very selection is a conversation, of which that message is shown. */
  private whole: { ids: number[]; id: number } | null = null;
  /** Keys were pressed on a conversation whose messages are still on their way: how many of those to go down once they are here. */
  private ahead: { id: number; steps: number } | null = null;
  /** This very selection is everything there is. */
  private everything: number[] | null = null;
  private loading = new Set<number>();
  private closed = new Set<string>();
  private anchor: { index: number; id: number; head: boolean } | null = null;
  private epoch = 0; private gen = 0; private picks = 0;
  private wanted: number | null = null;
  /** Enter was pressed in the search box, and the results are still on their way. */
  private entering = false;
  /** Kept while searching, so that leaving the search leads back to it. */
  private place: Place | null = null;
  private held: number | null = null; private stale = false;
  private opening = false; private refreshing = false; private again = false; private retries = 0; private timer = 0; private slow = false;
  private version = 0; private listeners = new Set<() => void>();

  subscribe = (l: () => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  snapshot = () => this.version;
  private emit() { this.version++; for (const l of this.listeners) l(); }

  row(index: number) { return this.pages.get(Math.floor(index / PAGE))?.[index % PAGE]; }
  byId(id: number) { const r = this.rows.get(id) ?? this.kept.get(id); return r?.id === id ? r : undefined; }
  get total() { return this.layout?.total ?? 0; }
  isClosed(key: string) { return this.closed.has(this.q.sort + key); }
  isOpen(conversation: number) { return this.want.includes(conversation); }
  /** The message to show for this selection: the only one, or the newest of the conversation it is. */
  shown(selection: number[]) { return selection.length === 1 ? selection[0]! : this.whole?.ids === selection ? this.whole.id : null; }
  private get reading() { const { selection, focused } = get(); return this.whole?.ids === selection ? this.whole.id : focused; }
  private knew: { ids: number[]; version: number; rows: MessageRow[] } | null = null;
  /** What is at hand of these messages. A conversation that is among them with all its messages here is its one row. */
  known(ids: number[]): MessageRow[] {
    if (!this.q.conversations) return ids.map(i => this.rows.get(i) ?? this.kept.get(i)).filter(r => !!r);
    if (this.knew?.ids === ids && this.knew.version === this.version) return this.knew.rows;
    const all = new Set(ids), of = new Map<number, MessageRow>(), rows = new Set<MessageRow>();
    for (const h of [...new Set(this.kept.values()), ...this.heads.values()]) if (h.conversation?.ids.every(i => all.has(i))) for (const i of h.conversation.ids) of.set(i, h);
    for (const i of ids) { const r = of.get(i) ?? this.byId(i); if (r) rows.add(of.has(i) || !r.conversation ? r : { ...r, conversation: undefined }); }
    this.knew = { ids, version: this.version, rows: [...rows] };
    return this.knew.rows;
  }
  /** The words to mark in the message being read, as the address of its body wants them. */
  get marks() { return this.q.search ? this.layout?.found?.words.filter(w => !w.field || w.field === 'body').map(w => `find=${encodeURIComponent(w.exact ? `"${w.text}"` : w.text)}`).join('&') ?? '' : ''; }

  private measured(layout: ListLayout, sort = this.q.sort) { return new Geometry(layout, { has: (k: string) => this.closed.has(sort + k) } as ReadonlySet<string>, this.rowH, this.headH, this.lineH); }
  private measure() {
    const c = this.cursor && 'head' in this.cursor ? this.geo.blocks[this.cursor.head]?.key : undefined;
    this.geo = this.measured(this.layout ?? EMPTY);
    if (c !== undefined) { const head = this.geo.blocks.findIndex(b => b.head && b.key === c); this.cursor = head < 0 ? null : { head }; }
  }
  private clamp() { this.top = Math.max(0, Math.min(this.top, this.geo.height - this.viewH)); }
  resize(viewH: number, rowH: number, headH: number, lineH: number) {
    if (viewH === this.viewH && rowH === this.rowH && headH === this.headH && lineH === this.lineH) return;
    const at = this.top > 0 ? this.geo.at(this.top) : null, into = at ? this.top - this.geo.yOfStop(at) : 0;
    const same = rowH === this.rowH && headH === this.headH && lineH === this.lineH, grow = into < 0 ? headH / this.headH : rowH / this.rowH;
    this.viewH = viewH; this.rowH = rowH; this.headH = headH; this.lineH = lineH;
    this.measure();
    if (!same && at) { this.top = this.geo.yOfStop(at) + into * grow; this.jump++; }
    this.clamp(); this.ensure(); this.emit();
  }

  // ---- loading ----------------------------------------------------------------------------------
  /** What to ask for: with conversations if someone wants those, and it's a list that can have them. */
  private view(asked: MessageQuery, open: number[] = []): MessageQuery {
    // The engine can be heard from before the settings are here.
    const { conversations, conversationsElsewhere: others } = get().settings ?? {};
    if (!conversations || asked.sort !== 'date' || asked.search?.trim()) return asked;
    const q = { ...asked, conversations, others, open }; this.asked.set(q, asked);
    return q;
  }
  private with(change: Partial<MessageQuery>) { const q = { ...this.q, ...change }; this.asked.set(q, this.asked.get(this.q) ?? this.q); return q; }
  /** Whether the engine can leave the message being read in this list. What was found by a search waits instead, until something else is selected. */
  private get keeps() { return !this.q.search?.trim(); }
  /** The list on screen, for asking more about it. The message being read is still in it, whatever the engine thinks. */
  private get live() { const keep = this.keeps ? this.held ?? undefined : undefined; return keep === this.q.keep ? this.q : this.with({ keep }); }
  /** The list as it should be by now. */
  private get next() { return !this.q.conversations || String(this.want) === String(this.q.open) ? this.live : { ...this.live, open: this.want }; }
  /** Show a different folder, search, filter or order. */
  async open(asked: MessageQuery) {
    const my = ++this.epoch, picks = this.picks;
    let q = this.view(asked), done = false, clicked: number | null = null, one = false;
    // The same list, now with conversations or without: whoever was reading something goes on reading it.
    const turned = !!this.layout && !q.search && !this.q.search && listed(q) === listed(this.q) && same(q) !== same(this.q), stay = turned ? this.reading : null, onHead = this.onHead;
    this.opening = true;
    // A message clicked in the old list while waiting is the one they mean, if it is in this list too. Never put another in its place.
    // one: they mean that message and not its whole conversation, so that has to be open around it.
    const chosen = () => {
      if (this.wanted !== null) { one = true; return this.wanted; }
      if (clicked !== null) return clicked;
      const c = this.cursor, id = this.picks !== picks && !this.auto ? get().focused : null; one = id !== null && !!c && 'row' in c && !this.row(c.row)?.conversation;
      return id ?? stay;
    };
    if (q.search && !this.q.search) this.place = this.here() ?? this.place;
    const back = !q.search && this.wanted === null && this.place?.of === same(q) ? this.place : null;
    // Asked for once more, as by choosing the filter that is on already: what is on screen stays until the answer is in.
    const again = !!this.layout && exact(q) === exact(this.q);
    if (q.conversations && (back || again || turned)) q = this.view(asked, back?.open ?? this.want);
    // Keep the old list for a moment: most answers arrive before anyone could see a blank. What can't be seen any more is not selected either, so no key can touch it.
    const slow = setTimeout(() => { if (my !== this.epoch || done || again) return; clicked = chosen(); this.show(q, null, new Map()); set({ selection: [], focused: null }); }, 160);
    try {
      const read = () => Promise.all([call('messages.layout', q), call('messages.page', q, 0, PAGE)]);
      let [layout, first] = await read(), wanted = chosen(), at = -1;
      for (let last = ''; `${wanted} ${one}` !== last && my === this.epoch; wanted = chosen()) {
        last = `${wanted} ${one}`; at = wanted === null ? -1 : await call('messages.locate', q, wanted, turned && wanted === stay && onHead);
        for (let i = 0; i < 5 && at >= 0 && q.conversations && my === this.epoch; i++) {
          const r = (await call('messages.page', q, at, 1))[0], c = r?.conversation; if (r?.id === wanted && !(one && c)) break;
          // Or the list has moved since it was looked up, and this is another one's row.
          if (c?.ids.includes(wanted!) && !q.open!.includes(c.id)) { q = this.view(asked, [...q.open!, c.id].slice(-OPEN)); [layout, first] = await read(); }
          at = await call('messages.locate', q, wanted!);
        }
      }
      if (back && this.wanted === null && at < 0 && layout.total) { const go = await this.back(q, layout, first, back); if (my !== this.epoch) return; done = true; this.place = null; this.entering = false; go(); return; }
      if (my !== this.epoch) return;
      if (again && wanted !== null && this.wanted === null) { done = true; this.entering = false; if (!q.search) this.place = null; if (q.conversations) this.asked.set(this.q, asked); else this.q = q; this.changed(); return; }
      const enter = this.entering; done = true; this.wanted = null; this.entering = false; if (!q.search) this.place = null;
      this.show(q, layout, new Map([[0, first]]));
      if (at >= 0) { await this.pick({ row: at }, 'only', wanted!, turned && wanted === stay); this.reveal('middle'); }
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
    this.gen++; this.q = q; this.want = q.open ?? []; this.layout = layout; this.error = ''; this.held = null; this.stale = false;
    this.picks++; this.ahead = null; // A selection still being worked out was about the list before.
    this.put(pages); this.measure(); this.top = top; this.clamp(); this.jump++; this.cursor = null;
    this.emit();
  }
  private here(): Place | null {
    if (!this.layout) return null;
    const at = this.geo.at(this.top), row = !at ? 0 : 'row' in at ? at.row : this.geo.blocks[at.head]!.start;
    return { of: same(this.q), top: this.top, edge: this.top > 0 ? this.row(row) : undefined, into: this.top - this.geo.yOf(row), row: this.cursor && 'row' in this.cursor ? this.cursor.row : 0,
      selection: get().selection, focused: get().focused, auto: this.auto, keepUnread: this.keepUnread, open: this.want, onHead: this.onHead, whole: this.whole?.ids === get().selection ? this.whole.id : null };
  }
  /** Get the list ready the way it was, with what has changed since. Mail that has gone leaves the selection. */
  private async back(q: MessageQuery, layout: ListLayout, first: MessageRow[], p: Place): Promise<() => void> {
    const find = (id: number, head = false) => call('messages.locate', q, id, head), picked = p.selection.length <= 100 || p.whole !== null ? p.selection : p.selection.filter(id => id === p.focused);
    const [edge, focus, ...found] = await Promise.all([p.edge === undefined ? -1 : find(p.edge.id, !p.edge.within), p.focused === null ? -1 : find(p.focused, p.onHead), ...picked.map(id => find(id))]);
    const geo = this.measured(layout, q.sort), top = Math.max(0, Math.min(edge! >= 0 ? geo.yOf(edge!) + p.into : p.top, geo.height - this.viewH));
    const pages = new Map(await Promise.all([...this.visiblePages(geo, top)].map(async n => [n, n ? await call('messages.page', q, n * PAGE, PAGE) : first] as const)));
    return () => {
      this.show(q, layout, pages, top);
      if (focus! < 0) { void this.pick({ row: Math.min(p.row, layout.total - 1) }, 'only', undefined, true); return; }
      this.picks++; this.cursor = { row: focus! }; this.onHead = p.onHead; this.anchor = { index: focus!, id: p.focused!, head: p.onHead }; this.auto = p.auto; this.keepUnread = p.keepUnread;
      const selection = picked.filter((_, i) => found[i]! >= 0); this.whole = p.whole !== null ? { ids: selection, id: p.whole } : null;
      set({ selection, focused: p.focused }); this.ensure(); this.emit();
    };
  }
  private put(pages: Map<number, MessageRow[]>) {
    const { selection } = get(), was = selection.length > KNOWN ? [] : this.known(selection); this.kept = new Map(was.flatMap(r => (r.conversation?.ids ?? [r.id]).map(i => [i, r])));
    this.pages = pages; this.loading.clear(); this.rows = new Map(); this.heads = new Map();
    for (const p of pages.values()) this.note(p);
  }
  /** What was filed in another folder meanwhile, by a rule or on another device, isn't in this list any more. So it isn't selected either, or Delete would take it from there. */
  private async stay(): Promise<void> {
    const { selection, focused } = get(), { gen, picks, q, layout } = this; if (!selection.length || this.whole?.ids === selection || this.ahead || !layout) return;
    if (selection.length === 1 && selection[0] === focused && q.filter === 'all' && !q.search) return; // the list has seen to it
    const now = await Promise.all([call('messages.still', q, focused === null ? selection : [...selection, focused]), call('messages.version', q)]).catch(() => null);
    if (!now || gen !== this.gen || picks !== this.picks || get().selection !== selection) return;
    const [is, version] = now, still = new Set(is), left = selection.filter(i => still.has(i)), here = focused === null || still.has(focused); if (left.length === selection.length && here) return;
    // A conversation can have become part of another one since this list was read. So that is done again first.
    if (q.conversations && version !== layout.version) { this.changed(undefined, true); return; }
    if (this.everything === selection) this.everything = left;
    if (here) { this.whole = null; set({ selection: left }); this.emit(); return; }
    // The one with the focus has gone. The others were chosen as well, so it goes to the nearest of those.
    const from = this.cursor && 'row' in this.cursor ? this.cursor.row : 0, among = new Set(left), has = (r: MessageRow | undefined) => !!r && (r.within ? among.has(r.id) : standsFor(r).some(i => among.has(i)));
    let row = -1; for (let d = 0; d < PAGE && row < 0; d++) row = [from + d, from - d].find(i => has(this.row(i))) ?? -1;
    if (row < 0 && left.length) row = await call('messages.locate', this.live, left[0]!).catch(() => -1);
    if (gen !== this.gen || picks !== this.picks || get().selection !== selection) return;
    if (!left.length || row < 0) { if (this.total) await this.pick(this.geo.at(this.geo.yOf(Math.min(from, this.total - 1)) + this.headH) ?? { row: 0 }, 'only', undefined, true); else { this.cursor = null; set({ selection: [], focused: null }); this.emit(); } return; }
    const r = this.row(row), id = r?.id ?? left[0]!; this.picks++; this.cursor = { row }; this.onHead = !r?.within; this.anchor = { index: row, id, head: this.onHead }; this.auto = true; this.whole = this.one(left);
    set({ selection: left, focused: id }); this.emit();
  }
  /** Whichever way a selection came about: one whole conversation is shown by its newest message. */
  private one(ids: number[]) {
    const h = !this.q.conversations || ids.length < 2 ? undefined : [...this.heads.values()].find(h => { const c = h.conversation!; return c.ids.length === ids.length && c.ids.every(i => ids.includes(i)); });
    return h ? { ids, id: h.id } : null;
  }
  /** Ask how the selected messages are now that have no row. */
  private async recall() {
    await this.stay();
    const { selection } = get(), here = new Set([...this.heads.values()].filter(h => h.conversation!.ids.every(i => selection.includes(i))).flatMap(h => h.conversation!.ids)), whole = this.whole?.ids === selection ? this.whole.id : null;
    const gone = selection.length > KNOWN ? [] : selection.filter(i => !here.has(i) && !this.rows.has(i)), lost = whole !== null && gone.length ? selection : gone;
    if (!lost.length) { this.kept = new Map(); return; }
    const gen = this.gen, rows = await call('messages.rows', lost).catch(() => null); if (!rows || gen !== this.gen || get().selection !== selection) return;
    const one = rows.find(r => r.id === whole); this.kept = new Map(one ? lost.map(i => [i, { ...one, conversation: together(rows) }]) : rows.map(r => [r.id, r])); this.emit();
  }
  /** The newest message of an open conversation has a row of its own as well, and that one is only about the message. */
  private note(page: MessageRow[]) { for (const r of page) { if (r.conversation) this.heads.set(r.conversation.id, r); if (!r.conversation || !this.rows.get(r.id)?.within) this.rows.set(r.id, r); } }
  private visiblePages(geo = this.geo, top = this.top) {
    const out = new Set<number>(), pad = OVERSCAN * this.rowH;
    for (const s of geo.spots(Math.max(0, top - pad), top + this.viewH + pad)) if (s.kind === 'row') out.add(Math.floor(s.index / PAGE));
    return out;
  }
  /** Load whatever is on screen and missing. */
  ensure() {
    if (!this.layout) return;
    const gen = this.gen, q = this.live, since = this.changes;
    for (const p of this.visiblePages()) {
      if (this.pages.has(p) || this.loading.has(p) || this.loading.size > 3) continue;
      this.loading.add(p);
      call('messages.page', q, p * PAGE, PAGE).then(rows => {
        if (gen !== this.gen) return;
        this.loading.delete(p); this.pages.set(p, rows);
        this.note(rows); this.redo(since);
        if (this.pages.size > 80) { const near = this.visiblePages(), far = [...this.pages.keys()].filter(k => !near.has(k))[0]; if (far !== undefined) { for (const r of this.pages.get(far)!) { this.rows.delete(r.id); if (r.conversation) this.heads.delete(r.conversation.id); } this.pages.delete(far); if (q.conversations) for (const p of this.pages.values()) this.note(p); void this.recall(); } }
        this.ensure(); this.emit();
      }, () => { if (gen === this.gen) { this.loading.delete(p); setTimeout(() => { if (gen === this.gen) this.ensure(); }, 1000); } });
    }
  }

  /** The mailbox changed. Batches bursts, so a big sync doesn't redraw the list for every message. regrouped: only which messages belong together. */
  changed(folderIds?: number[], regrouped = false) {
    const { folder, search, scope, conversations, others } = this.q;
    const ids = folder === 'inboxes' ? get().folders.filter(isOwnInbox).map(f => f.id) : [folder];
    let slow = regrouped;
    if (folderIds && !(search && scope && scope !== 'folder') && !folderIds.some(f => ids.includes(f))) {
      // Conversations also show what is in other folders. That can wait a little.
      const accountOf = (id: unknown) => get().folders.find(f => f.id === id)?.accountId, mine = new Set(ids.map(accountOf));
      if (!conversations || !others || !folderIds.some(f => mine.has(accountOf(f)))) return;
      slow = true;
    }
    if (!this.keeps && this.held !== null && this.held === this.reading) { this.stale = true; return; }
    if (this.timer && (slow || !this.slow)) return;
    clearTimeout(this.timer); this.slow = slow;
    this.timer = window.setTimeout(() => { this.timer = 0; void this.refresh(); }, slow ? 600 : this.refreshing ? 250 : 30);
  }
  /** Something else is being read, so the message from before can go. */
  release() { this.held = null; if (this.stale || this.live !== this.q) { this.stale = false; void this.refresh(); } }
  /** New mail is shown at once, also where that takes the message being read out of the list. */
  arrived() { if (!this.keeps) this.release(); }

  async refresh() {
    // A list on its way is not asked for again, or during a big sync it would never arrive.
    if (this.refreshing || this.opening) { this.again = true; return; }
    if (!this.layout) return void this.open(this.asked.get(this.q) ?? this.q);
    this.refreshing = true;
    const epoch = this.epoch, was = this.q, q = this.next, before = this.geo; let since = this.changes;
    if (q !== was && q.conversations) this.asked.set(q, this.asked.get(was)!);
    let ok = false, late = false;
    try {
      let focused = get().focused, head = this.onHead, anchor = this.anchor;
      const elsewhere = () => get().focused !== focused || this.onHead !== head;
      const find = (id: number | null | undefined, head: boolean | 'around') => id === null || id === undefined ? Promise.resolve(-1) : call('messages.locate', q, id, head);
      const picked = () => Promise.all([find(focused, head), anchor && (anchor.id !== focused || anchor.head !== head) ? find(anchor.id, anchor.head) : -1]);
      const read = async () => {
        since = this.changes; const at = before.at(this.top), edgeRow = at && 'row' in at && this.top > 0 ? this.row(at.row) : undefined;
        // Scrolled past the top of a conversation that is closed now: its own row takes the place of the message that was at the edge.
        const instead = edgeRow?.within && !q.open?.includes(edgeRow.within.id) ? this.heads.get(edgeRow.within.id) : undefined;
        const [layout, edge, places] = await Promise.all([call('messages.layout', q), find((instead ?? edgeRow)?.id, !!instead || !edgeRow?.within), picked()]), geo = this.measured(layout, q.sort);
        const shift = edge >= 0 && at && 'row' in at ? geo.yOf(edge) - (instead ? this.top : before.yOf(at.row)) : 0;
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
      for (let i = 0; i < 5 && elsewhere(); i++) { focused = get().focused; head = this.onHead; anchor = this.anchor; [cur, anc] = await picked(); }
      if (elsewhere()) this.again = true;
      // The rows just read know best: a place that was looked up later can be from after another change.
      const seen = (id: number | null | undefined, found: number, head = true) => { if (id !== null && id !== undefined) for (const [p, rows] of pages) { const i = rows.findIndex(r => holds(r, id, head)); if (i >= 0) return p * PAGE + i; } return found; };
      cur = seen(focused, cur, head); anc = seen(anchor?.id, anc, anchor?.head);
      // What is selected was shown below its conversation, or is about to be, and that turns out to be part of another one. So that one opens around it:
      // only closing it is asking for all of it. Until then the list stays as it was.
      if (q.conversations && focused !== null && (!head || this.ahead)) {
        const at = cur >= 0 ? cur : await find(focused, 'around'), c = at < 0 ? undefined : (pages.get(Math.floor(at / PAGE))?.[at % PAGE] ?? (await call('messages.page', q, at, 1))[0])?.conversation;
        if (c && !c.open && !was.open?.includes(c.id) && !this.want.includes(c.id) && epoch === this.epoch && !elsewhere()) {
          if (this.ahead) this.ahead.id = c.id;
          this.want = this.wanting(c.id); this.again = true; return;
        }
      }
      if (epoch !== this.epoch) return;
      // Another list took its place meanwhile, and may have been read before this change.
      if (was !== this.q) { this.again = true; return; }
      // A message was read meanwhile, and isn't in this answer any more. It would be gone for a moment, so ask once more.
      if (this.held !== null && this.live.keep !== q.keep) { late = true; return; }
      this.gen++; this.q = q; ok = true; this.layout = layout; this.error = ''; this.put(pages); if (this.redo(since)) this.again = true; this.measure();
      if (shift) { this.top += shift; this.jump++; }
      this.clamp();
      if (!elsewhere() && focused !== null) {
        const old = this.cursor && 'row' in this.cursor ? this.cursor.row : 0;
        if (cur >= 0) { this.cursor = { row: cur }; if (!this.arrive(cur)) this.settle(cur, was.open); }
        else if (layout.total && q.filter === 'all' && !q.search && (this.whole?.ids === get().selection || get().selection.every(i => i === focused))) void this.pick(this.geo.at(this.geo.yOf(Math.min(old, layout.total - 1)) + this.headH) ?? { row: 0 }, 'only', undefined, true);
        else if (!layout.total && q.filter === 'all') { this.cursor = null; set({ selection: [], focused: null }); }
        else this.cursor = layout.total ? { row: Math.min(old, layout.total - 1) } : null;
      } else if (!elsewhere() && focused === null && !get().selection.length && layout.total && !q.search && !this.cursor) void this.pick({ row: 0 }, 'only', undefined, true);
      const from = this.anchor;
      if (from) { const i = seen(from.id, from.id === focused && from.head === head ? cur : from.id === anchor?.id && from.head === anchor.head ? anc : from.index, from.head); this.anchor = i >= 0 ? { ...from, index: i } : null; }
      this.retries = 0; this.ensure(); this.emit(); void this.recall();
    } catch {
      /* Keep showing the last good list meanwhile. */
      if (this.retries++ < 5) setTimeout(() => { if (this.next === this.q) this.changed(); else void this.refresh(); }, 1000 * this.retries); else if (this.q.conversations) { this.want = this.q.open ?? []; if (this.ahead && this.cursor) void this.pick(this.cursor, 'only', undefined, true); this.emit(); }
    } finally {
      this.refreshing = false;
      // Another conversation was opened or closed meanwhile, or a message was read that would have gone from the list.
      if ((ok || late) && this.next !== this.q) { this.again = false; void this.refresh(); }
      else if (this.again || late) { this.again = false; this.changed(); }
    }
  }
  /** A key on a conversation that is still opening is about its messages, as it would have been a moment later. Until they are here nothing is selected, so that no other key can touch the wrong thing. */
  private wait(key: 'up' | 'down' | 'left' | 'right'): boolean {
    const c = this.cursor && 'row' in this.cursor ? this.row(this.cursor.row)?.conversation : undefined, n = this.ahead?.steps ?? 0;
    if (!c || c.open || !this.isOpen(c.id)) return false;
    const steps = key === 'right' ? Math.max(n, 1) : key === 'down' ? n + 1 : !n ? -1 : key === 'up' ? n - 1 : 0;
    if (steps < 0) return false;
    if (!steps) { void this.pick(this.cursor!); return true; }
    this.picks++; this.ahead = { id: c.id, steps }; set({ selection: [] }); this.emit(); return true;
  }
  private arrive(row: number): boolean {
    const a = this.ahead; if (!a || this.isOpen(a.id) && !this.q.open?.includes(a.id)) return false;
    let to: Stop = { row }; const there = this.row(row + 1)?.within?.id === a.id;
    if (there) for (let n = a.steps; n; n--) to = this.geo.step(to, 1) ?? to;
    void this.pick(to, 'only', undefined, !there).then(() => { if (there) this.reveal(); }); return true;
  }
  /** The row of what is selected, as it is now. shown: the conversations that were open until now. */
  private settle(row: number, shown: number[] = []) {
    const r = this.row(row), { selection, focused } = get(); if (!r || !this.q.conversations) return;
    const from = this.onHead, now = standsFor(r);
    if (!from && r.conversation && !r.conversation.open) {
      // It's still to be opened around the message that is selected.
      if (!shown.includes(r.conversation.id) || this.isOpen(r.conversation.id)) return;
      // Closed around it: now that is the conversation. The person didn't ask to read the newest one.
      if (selection.every(i => now.includes(i))) { void this.pick({ row }, 'only', undefined, true); return; }
    }
    this.onHead = !r.within;
    // What has left the conversation, perhaps on another device, is no longer selected with it. What has come isn't either: nobody has chosen that.
    if (this.whole?.ids !== selection || focused === null) return;
    const left = selection.filter(i => now.includes(i)); if (left.length === selection.length || !left.length) return;
    this.whole = left.length > 1 ? { ids: left, id: focused } : null; set({ selection: left });
  }
  /** Those to be open with this one. When it gets too many the first one closes, but never around the message that is selected. */
  private wanting(conversation: number) {
    const c = this.cursor && 'row' in this.cursor ? this.row(this.cursor.row)?.within?.id : undefined, all = [...this.want, conversation];
    return all.length > OPEN ? all.toSpliced(all.findIndex(x => x !== c), 1) : all;
  }
  /** Open or close a conversation. The arrow turns at once, its messages come with the next answer, and the list stays where it is. */
  expand(conversation: number, open: boolean) {
    if (!this.q.conversations || this.isOpen(conversation) === open) return;
    // The message that is selected goes out of sight, so what is selected from now on is the conversation it's in.
    const c = this.cursor && 'row' in this.cursor ? this.cursor.row : -1, on = this.row(c), h = !open && on?.within?.id === conversation ? this.headAbove(c) : -1, head = this.row(h), ids = head ? standsFor(head) : [];
    if (h >= 0 && (on!.within!.elsewhere || get().selection.every(i => ids.includes(i)))) void this.pick({ row: h }, 'only', undefined, true);
    this.want = open ? this.wanting(conversation) : this.want.filter(c => c !== conversation);
    this.emit(); void this.refresh();
  }

  /** The row of the conversation that this message is shown below, or -1. */
  headAbove(row: number) { return this.row(row)?.within ? this.geo.blocks[this.geo.groupOf(row)]!.start - 1 : -1; }

  // ---- scrolling --------------------------------------------------------------------------------
  /** Bring the cursor into view. */
  reveal(how: 'nearest' | 'middle' = 'nearest') {
    if (!this.cursor) return;
    const y = this.geo.yOfStop(this.cursor), h = 'row' in this.cursor ? this.geo.heightOf(this.cursor.row) : this.headH;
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
  /** Null if not all of it is here. Then only the engine can tell, by the two messages at its ends: the numbers of their rows can have changed since. */
  private idsIn(a: number, b: number): number[] | null {
    const out = new Set<number>();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) { const r = this.row(i); if (!r) return null; for (const id of standsFor(r)) out.add(id); }
    return [...out];
  }
  async pick(to: Stop, how: Pick = 'only', known?: number, auto = false) {
    const my = ++this.picks;
    this.cursor = to; this.auto = auto; this.ahead = null;
    if ('head' in to) { this.anchor = null; if (how !== 'focus') set({ selection: [], focused: null }); this.emit(); return; }
    if (how === 'focus') { this.emit(); return; }
    // The row isn't here yet. Until it is nothing is selected, so that no key can touch what was selected before.
    if (how === 'only' && known === undefined && !this.row(to.row)) set({ selection: [], focused: null });
    const many = this.q.conversations; let row = this.row(to.row) ?? (many ? (await call('messages.page', this.live, to.row, 1).catch(() => []))[0] : undefined);
    // The list has moved since: it's the message that counts, not the place where it was.
    if (many && known !== undefined && row?.id !== known) row = this.rows.get(known);
    const id = known ?? row?.id ?? (many ? undefined : (await call('messages.ids', this.live, to.row, 1).catch(() => []))[0]);
    if (my !== this.picks || id === undefined) return;
    const s = get().selection, of = row?.conversation?.ids ?? [id], head = !row?.within;
    let selection = [...of];
    if (how === 'toggle') { const on = of.length > 1 ? of.some(x => s.includes(x)) : s.includes(id); selection = on ? s.filter(x => !of.includes(x)) : [...new Set([...s, ...of])]; this.anchor = { index: to.row, id, head }; }
    else if ((how === 'range' || how === 'add') && this.anchor) {
      let range = this.idsIn(this.anchor.index, to.row);
      if (!range) { if (how === 'range') set({ selection: [] }); range = await call('messages.between', this.live, { id: this.anchor.id, head: this.anchor.head }, { id, head }).catch(() => [id]); if (my !== this.picks) return; }
      selection = how === 'add' ? [...new Set([...s, ...range])] : range.length ? range : [id];
    } else this.anchor = { index: to.row, id, head };
    const one = many && selection.length > 1 && row?.conversation && how === 'only' ? { ids: selection, id: row.id } : this.one(selection);
    // It was closing, but someone has just chosen a message in it.
    if (row?.within && !this.isOpen(row.within.id)) { this.want = this.wanting(row.within.id); void this.refresh(); }
    this.onHead = head; this.whole = one;
    if (this.keepUnread !== (one?.id ?? id)) this.keepUnread = null;
    set({ selection, focused: id });
    if (this.held !== null && this.held !== this.reading) this.release();
    this.emit();
  }
  /** Arrow keys, paging and Home/End. */
  async go(where: 'up' | 'down' | 'pageup' | 'pagedown' | 'home' | 'end', how: Pick = 'only') {
    if (how === 'only' && (where === 'up' || where === 'down') && this.wait(where)) return;
    let from = this.cursor ?? null, to: Stop | null;
    // Past the messages of a conversation that is closing.
    const c = where === 'down' && from && 'row' in from ? this.row(from.row)?.conversation : undefined;
    if (c?.open && !this.isOpen(c.id)) from = { row: (from as { row: number }).row + this.geo.blocks[this.geo.groupOf((from as { row: number }).row + 1)]!.count };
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
  /** Right opens a conversation and then goes to its first message. Left goes back to the conversation and then closes it. Returns false if there is none here. */
  side(row: number, right: boolean): boolean {
    if (!this.q.conversations) return false;
    if (this.wait(right ? 'right' : 'left')) return true;
    const r = this.row(row); if (!r) { this.reveal(); return true; } // Scrolled far away since. Back to it first.
    const c = r.conversation, to = right ? c?.open && this.isOpen(c.id) ? row + 1 : -1 : this.headAbove(row);
    if (to >= 0) { void this.pick({ row: to }); this.reveal(); return true; }
    if (!c || !right && !this.isOpen(c.id)) return false;
    this.expand(c.id, right); return true;
  }
  /** To the first message of what was just asked for, and not of what is still on screen. */
  first() { if ((this.asked.get(this.q) ?? this.q) === get().query && this.layout) return this.go('home'); this.entering = true; }
  async all() {
    if (!this.total) return;
    this.ahead = null; const my = ++this.picks, all = this.asked.get(this.q), ids = await (all ? call('messages.ids', all, 0, 1e9) : call('messages.ids', this.q, 0, this.total)).catch(() => null);
    if (my !== this.picks || !ids?.length) return;
    this.anchor = { index: 0, id: ids[0]!, head: true }; this.auto = false; this.everything = ids;
    set(s => ({ selection: ids, focused: s.focused ?? ids[0]! })); this.emit();
  }
  /** What Outlook selects once these are gone: the next message, or the one before when there is no next. Undefined when that is not for this to say, also because something else was picked or opened meanwhile. */
  async after(gone: number[]): Promise<{ row: number; id: number } | null | undefined> {
    const focused = get().focused, out = new Set(gone);
    if (focused === null || !out.has(focused) || !this.cursor || !('row' in this.cursor)) return undefined;
    const { live } = this, many = live.conversations;
    if (many ? gone === this.everything : gone.length >= this.total) return null;
    const ids = new Map<number, number>(), rows = new Map<number, MessageRow>(), my = this.picks;
    for (const d of [1, -1] as const) {
      for (let s = this.geo.step(this.cursor, d); s && 'row' in s; s = this.geo.step(s, d)) {
        const i: number = s.row;
        if (many) {
          let r = this.row(i) ?? rows.get(i);
          if (!r) { const from = d > 0 ? i : Math.max(0, i - 499); (await call('messages.page', live, from, 500)).forEach((x, k) => rows.set(from + k, x)); if (my !== this.picks) return undefined; r = rows.get(i); }
          if (r && standsFor(r).some(x => !out.has(x))) return { row: i, id: r.id };
          continue;
        }
        let id = this.row(i)?.id ?? ids.get(i);
        if (id === undefined) { const from = d > 0 ? i : Math.max(0, i - 499); (await call('messages.ids', live, from, 500)).forEach((x, k) => ids.set(from + k, x)); if (my !== this.picks) return undefined; id = ids.get(i); }
        if (id !== undefined && !out.has(id)) return { row: i, id };
      }
    }
    return null;
  }

  /** Show a change at once, ahead of the engine confirming it. */
  patch(ids: number[], change: Partial<MessageRow>, tag?: Tag) {
    this.changes++; this.recent = [...this.recent.slice(-19), { ids, change, tag }]; this.apply(ids, change, tag);
    // Reading a message in an unread-only list mustn't pull it out from under the reader.
    if (change.isRead && (this.q.filter === 'unread' || /is:unread/i.test(this.q.search ?? '')) && ids.includes(this.reading ?? -1)) this.held = this.reading;
    this.emit();
  }
  private recent: { ids: number[]; change: Partial<MessageRow>; tag?: Tag }[] = []; private changes = 0;
  /**
   * An answer that was on its way when something was changed here can still say how it was before. For a moment that would undo what was just
   * done, and the next click would go by it. since: how many changes there had been when it was asked for. Returns whether there were any more.
   */
  private redo(since: number): boolean { const n = Math.min(this.changes - since, this.recent.length); if (n > 0) for (const r of this.recent.slice(-n)) this.apply(r.ids, r.change, r.tag, false); return n > 0; }
  /** kept: also where only what is selected is remembered. It hasn't been read again, so there nothing is done twice. */
  private apply(ids: number[], change: Partial<MessageRow>, tag?: Tag, kept = true) {
    if (this.q.conversations) this.patchAll(new Set(ids), change, tag, kept);
    else for (const id of ids) {
      const r = this.rows.get(id); if (!r) { const k = this.kept.get(id); if (k) this.kept.set(id, { ...k, ...change, ...(tag ? { categories: tagged(k.categories, tag) } : {}) }); continue; }
      const next = { ...r, ...change, ...(tag ? { categories: tagged(r.categories, tag) } : {}) }; this.rows.set(id, next);
      for (const p of this.pages.values()) { const i = p.indexOf(r); if (i >= 0) { p[i] = next; break; } }
    }
  }
  /** The same with conversations, where a message can be on two rows, and its conversation says how many are unread and the like. */
  private patchAll(ids: Set<number>, change: Partial<MessageRow>, tag: Tag | undefined, keep: boolean) {
    const of = (r: MessageRow): Partial<MessageRow> => tag ? { categories: tagged(r.categories, tag) } : change;
    const list = (was: number[], id: number, on: boolean) => on ? was.includes(id) ? was : [...was, id] : was.filter(x => x !== id);
    const count = (c: Conversation, id: number, r: MessageRow | undefined, all: boolean): Conversation => {
      const next = { ...c, categories: { ...c.categories } };
      if (change.isRead !== undefined && (all || r)) next.unread = all ? change.isRead ? 0 : c.ids.length : c.unread + Number(!change.isRead) - Number(!r!.isRead);
      if (change.flag !== undefined) { next.flagged = list(c.flagged, id, change.flag === 1); next.done = list(c.done, id, change.flag === 2); }
      if (tag && all) { if (tag.name === null) next.categories = {}; else if (tag.on) next.categories[tag.name] = c.ids.length; else delete next.categories[tag.name]; }
      else if (tag && r) { for (const n of r.categories) if (!--next.categories[n]!) delete next.categories[n]; for (const n of tagged(r.categories, tag)) next.categories[n] = (next.categories[n] ?? 0) + 1; }
      return next;
    };
    const about = new Map<number, Conversation>();
    const counted = (h: MessageRow) => { let c = h.conversation!; const mine = c.ids.filter(i => ids.has(i)), all = mine.length === c.ids.length; for (const id of mine) c = count(c, id, this.rows.get(id), all); return mine.length ? c : null; };
    for (const h of this.heads.values()) { const c = counted(h); if (c) about.set(c.id, c); }
    if (keep) { const kept = new Map([...new Set(this.kept.values())].map(r => { const c = r.conversation && counted(r); return [r, c || ids.has(r.id) ? { ...r, ...(ids.has(r.id) ? of(r) : {}), ...(c ? { conversation: c } : {}) } : r]; })); this.kept = new Map([...this.kept].map(([i, r]) => [i, kept.get(r)!])); }
    for (const p of this.pages.values()) p.forEach((r, i) => { const c = r.conversation && about.get(r.conversation.id); if (c || ids.has(r.id)) p[i] = { ...r, ...(ids.has(r.id) ? of(r) : {}), ...(c ? { conversation: c } : {}) }; });
    this.rows = new Map(); this.heads = new Map(); for (const p of this.pages.values()) this.note(p);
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
on('conversations', e => { if (list.q.conversations) list.changed(e.folderIds, true); });
on('new-mail', () => list.arrived());
on('engine', e => { if (e.state === 'ready') list.changed(); });
export const setQuery = (patch: Partial<MessageQuery>) => set(s => ({ query: { ...s.query, ...patch } }));
export const openFolder = (folder: MessageQuery['folder']) => set(s => ({ module: 'mail', query: { ...s.query, folder, filter: 'all', search: undefined, scope: undefined, everywhere: undefined } }));
/** Back to the list, where it was before the search. */
export const leaveSearch = () => setQuery({ search: undefined, scope: undefined, everywhere: undefined });
