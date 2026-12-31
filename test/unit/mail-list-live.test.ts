// The message list of the window, with the real mail engine behind it, on a computer where every answer takes a different time.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createEngine } from '../../src/engine/engine.ts';
import type { RemoteMessage } from '../../src/engine/store/mailstore.ts';
import type { MessageQuery, MessageRow, OutlookoutEvent, Settings } from '../../src/shared/types.ts';

let random = 1; const rnd = (n: number) => { random = (random * 48271) % 2147483647; return random % n; }, some = <X>(a: X[]) => a[rnd(a.length)];
const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const dir = mkdtempSync(path.join(tmpdir(), 'outlookout-live-')), listeners = new Set<(e: OutlookoutEvent) => void>();
const engine = createEngine({ dataDir: dir, emit: e => queueMicrotask(() => { for (const l of listeners) l(e); }), encrypt: async x => x, decrypt: async x => x, openUrl: async () => {}, onFatal: e => { throw e; } });
await engine.start(); after(async () => { await engine.stop(); rmSync(dir, { recursive: true, force: true }); });

/** Answers come one after the other, as from the real engine, each after a moment. */
let turn = Promise.resolve(), waiting = 0, slow = 4; const failed: string[] = [];
let asked = 0; const answer = (method: string, args: unknown[]) => { waiting++; if (method === 'messages.layout') asked++; const mine = turn.then(async () => { if (slow) await pause(rnd(slow)); return structuredClone(await engine.call(method, args)); }); turn = mine.then(() => {}, e => { failed.push(`${method}: ${(e as Error).stack}`); }); return mine.finally(() => { waiting--; }); };
const element = { style: { setProperty() {} }, dataset: {} as Record<string, string> };
// Pauses in the list are for people, and there are none here.
Object.assign(globalThis, { window: { outlookout: { call: (m: string, a: unknown[]) => m.startsWith('host.') ? Promise.resolve(m === 'host.confirm') : answer(m, a), on: (l: (e: OutlookoutEvent) => void) => { listeners.add(l); }, platform: 'win32' }, setTimeout: (f: () => void, ms: number) => setTimeout(f, ms / 20) }, document: { documentElement: element, visibilityState: 'hidden', querySelector: () => null }, matchMedia: () => ({ matches: true, addEventListener() {} }), localStorage: { getItem: () => null, setItem() {} } });
const { list } = await import('../../src/renderer/mail/list.ts'), { get, set } = await import('../../src/renderer/lib/store.ts'), act = await import('../../src/renderer/mail/actions.ts');
const press = (key: 'Up' | 'Down' | 'Left' | 'Right') => { const c = list.cursor; if (key === 'Up' || key === 'Down') void list.go(key === 'Up' ? 'up' : 'down'); else if (c && 'row' in c) list.side(c.row, key === 'Right'); };

const account = engine.store.addAccount({ kind: 'imap', email: 'me@contoso.com', name: 'Me', config: {} }), folder = (r: 'inbox' | 'sent' | 'trash' | 'archive') => engine.store.role(account, r).id, inbox = folder('inbox');
const START = Date.now() - 20 * 86_400_000; let made = 0; const ids = new Map<number, string>();
/** Mail that starts something, or answers something that is there. */
function deliver(to = inbox, answers = rnd(3) > 0) {
  const before = answers ? some([...ids.keys()]) : undefined, key = `<m${++made}@contoso.com>`, about = before === undefined ? `Topic ${made}` : engine.store.message(before)?.subject.replace('RE: ', '') ?? `Topic ${made}`;
  const m: RemoteMessage = { remoteId: `r${made}`, messageId: key, inReplyTo: before === undefined ? null : ids.get(before), subject: before === undefined ? about : `RE: ${about}`, from: { name: `Person ${made % 7}`, address: `p${made % 7}@contoso.com` }, to: [], received: START + made * 60_000 - rnd(3) * 90_000, size: 100, isRead: rnd(2) > 0, flag: 0, hasAttachments: false, preview: '' };
  const [id] = engine.store.upsert(to, [m]); ids.set(id!, key); return id!;
}
/** Answers to a message that isn't here, and a moment later that message, which itself answers this one. So two conversations turn out to be one, and as the new one is the larger, the other gets its number. */
function link(id: number) {
  const n = ++made, about = `RE: ${engine.store.message(id)!.subject.replace('RE: ', '')}`, more = engine.store.db.get<{ n: number }>('SELECT COUNT(*) n FROM grouped WHERE thread=?', engine.store.threads.of(id) ?? 0)!.n + 1; if (more > 12) return;
  const mail = (k: number | string, inReplyTo: string): RemoteMessage => ({ remoteId: `r${n}-${k}`, messageId: `<m${n}-${k}@contoso.com>`, inReplyTo, subject: about, from: { name: 'Lee', address: 'lee@contoso.com' }, to: [], received: START + n * 60_000, size: 100, isRead: true, flag: 0, hasAttachments: false, preview: '' });
  engine.store.upsert(rnd(2) ? inbox : folder('sent'), Array.from({ length: more }, (_, k) => mail(k, `<m${n}-lost@contoso.com>`)));
  waiting++; setTimeout(() => { engine.store.upsert(folder('sent'), [mail('lost', ids.get(id)!)]); waiting--; }, rnd(150));
}
/** Conversations are put together in small steps, with whatever else happens in between. */
const { store } = engine, gather = store.gather.bind(store); store.gather = () => gather(1);
/** The view is turned on for the engine, and it has them all. */
async function grouped() { await engine.call('settings.set', [{ conversations: true }]); while (!store.grouping.ready) await pause(5); }
/** They are put together from the start again, as after the view has been off for a while. */
function regroup() { store.setSettings({ conversations: false }); while (gather()); store.onChange({ conversations: store.folders().map(f => f.id) }); void engine.call('settings.set', [{ conversations: true }]); }
for (let i = 0; i < 200; i++) deliver(rnd(6) ? inbox : folder('sent'));
set({ settings: await engine.call('settings.get', []) as Settings, folders: engine.store.folders(), accounts: [] }); list.resize(600, 62, 30, 26);
/** Everything has been answered and nothing more is on its way. */
async function rest() { const l = list as unknown as { timer: unknown; refreshing: boolean; opening: boolean }; for (let quiet = 0; quiet < 5;) { await pause(35); quiet = waiting || store.grouping.on && !store.grouping.ready || l.timer || l.refreshing || l.opening ? 0 : quiet + 1; await turn; } }
const rowsOf = (r: MessageRow) => r.within?.elsewhere ? [] : r.conversation?.ids ?? [r.id];
const inside = (r: MessageRow | undefined, id: number) => !!r && (r.id === id || !!r.conversation?.ids.includes(id));

/** What is on screen, against what the engine says about the same list. */
async function check(what: string) {
  assert.deepEqual(failed, [], `${what}: nothing went wrong`); assert.equal((list as unknown as { retries: number }).retries, 0, `${what}: nothing had to be tried again`);
  // A message that has just been read stays in a list of unread ones until someone moves on.
  const { held, stale, live: q } = list as unknown as { held: number | null; stale: boolean; live: MessageQuery }; if (held !== null && stale) return;
  const { selection, focused } = get(), layout = engine.store.layout(q), rows = engine.store.page(q, 0, 1000);
  assert.equal(list.total, layout.total, `${what}: how many rows`); assert.deepEqual(list.layout!.groups, layout.groups, `${what}: headings`);
  for (let i = 0; i < layout.total; i++) { const r = list.row(i); if (r) assert.deepEqual(r, rows[i], `${what}: row ${i}`); }
  for (const s of list.geo.spots(list.top, list.top + list.viewH)) if (s.kind === 'row') assert.ok(list.row(s.index), `${what}: row ${s.index} is on screen and here`);
  assert.equal(new Set(selection).size, selection.length); const c = list.cursor;
  if (focused !== null && c && 'row' in c && selection.length && (q.filter === 'all' || engine.store.locate(q, focused) >= 0)) assert.ok(inside(list.row(c.row) ?? rows[c.row], focused), `${what}: the cursor is at ${c.row}, and ${focused} is not`);
  if (list.q.conversations) assert.deepEqual([...list.q.open ?? []].sort(), [...new Set(list.q.open)].filter(o => list.isOpen(o)).sort(), `${what}: the arrows are as the rows`);
  // Whatever way the selection came about, what is known of it has to be true: that is what decides on questions, names and counts.
  const t = act.selected(); for (const r of t.rows) for (const id of rowsOf(r)) assert.ok(selection.includes(id), `${what}: ${id} is not selected`);
}

for (const conversations of [false, true]) test(`whatever is clicked and whatever changes meanwhile, the list ends up right${conversations ? ', with conversations' : ''}`, { timeout: 170_000 }, async t => {
  const settings = { ...await engine.call('settings.get', []) as Settings, conversations, conversationsElsewhere: true }; await engine.call('settings.set', [settings]); if (conversations) await grouped();
  set({ settings, folders: engine.store.folders(), accounts: [], query: { folder: inbox, filter: 'all', sort: 'date', desc: true }, selection: [], focused: null });
  for (let i = 0; i < 60; i++) deliver(rnd(6) ? inbox : folder('sent'));
  void list.open(get().query); await rest(); await check('the start');
  const seen = () => list.geo.spots(list.top, list.top + list.viewH).flatMap(s => s.kind === 'row' && list.row(s.index) ? [{ i: s.index, r: list.row(s.index)! }] : []);
  let done = '';
  /** Exactly what someone chose with their last click, if that was a plain one. Nothing else may ever be selected without their doing. */
  let chosen: number[] | null = null, asked = false, whole = false;
  const choose = (r: MessageRow) => { chosen = rowsOf(r).length ? rowsOf(r) : [r.id]; whole = !!r.conversation; };
  /** The conversation that was clicked can have other messages by now, or in the list that was on its way. */
  const meant = (id: number) => chosen!.includes(id) || whole && engine.store.page({ ...list.q, open: [] }, 0, 1000).some(r => r.conversation?.ids.includes(id) && chosen!.some(x => inside(r, x)));
  /** What is selected and shouldn't be. The list may move on by itself, but not while what was chosen is still there. */
  const strays = () => chosen && (!list.auto || engine.store.locate({ ...list.q, open: [] }, chosen[0]!, true) >= 0) ? get().selection.filter(x => !meant(x)) : [];
  const steps: [string, () => unknown][] = [
    ['click', () => { const s = some(seen()); if (!s) return; choose(s.r); void list.pick({ row: s.i }, 'only', s.r.id).then(() => list.reveal()); }], ['click', () => { const s = some(seen()); if (!s) return; choose(s.r); void list.pick({ row: s.i }, 'only', s.r.id); }],
    ['click in an open one', () => { const s = some(seen().filter(s => s.r.within)); if (!s) return; choose(s.r); void list.pick({ row: s.i }, 'only', s.r.id); }],
    ['arrow', () => { chosen = null; void list.go(some(['up', 'down', 'down', 'pagedown', 'home', 'end'] as const)!, rnd(4) ? 'only' : 'range'); }],
    ['keys', () => { chosen = null; for (let n = 1 + rnd(3); n; n--) press(some(['Right', 'Right', 'Left', 'Down', 'Up'] as const)!); }],
    ['add', () => { const s = some(seen()); chosen = null; if (s) void list.pick({ row: s.i }, some(['toggle', 'range'] as const), s.r.id); }],
    ['open or close', () => { const c = some(seen().flatMap(s => s.r.conversation ?? [])); if (c) { chosen = null; list.expand(c.id, !list.isOpen(c.id)); } }], ['open or close', () => { const c = some(seen().flatMap(s => s.r.conversation ?? [])); if (c) { chosen = null; list.expand(c.id, !list.isOpen(c.id)); } }],
    ['delete', () => { if (get().selection.length > 12) return; chosen = null; void act.remove(act.selected()); }], ['undo', () => { chosen = null; void act.undo(); }],
    ['read', () => { act.toggleRead(act.selected()); }], ['flag', () => { act.cycleFlag(act.selected()); }], ['category', () => { void act.categorize(act.selected(), some(['Red category', 'Blue category'])!); }],
    ['a missing link', () => { const f = get().focused, id = f !== null && ids.has(f) && rnd(4) ? f : some([...ids.keys()].filter(i => engine.store.message(i)))!; if (engine.store.message(id)) link(id); }],
    ['mail', () => { deliver(); }], ['a sent answer', () => { deliver(folder('sent'), true); }],
    ['elsewhere it goes', () => { const id = some([...ids.keys()].filter(i => engine.store.message(i)?.folderId === inbox)); if (id) void engine.call('messages.move', [[id], folder('archive')]); }],
    ['elsewhere it is read', () => { const id = some([...ids.keys()].filter(i => engine.store.message(i)?.folderId === inbox)); if (id) void engine.call('messages.setRead', [[id], true]); }],
    ['scroll', () => { list.top = Math.max(0, Math.min(rnd(list.geo.height + 1), list.geo.height - list.viewH)); list.ensure(); }],
    ['filter', () => { chosen = null; const q = { ...get().query, filter: some(['all', 'all', 'unread', 'flagged'] as const)!, desc: rnd(3) > 0 }; set({ query: q }); void list.open(q); }],
    ['the view', () => { if (!conversations || rnd(3)) return; chosen = null; const s = { ...get().settings, ...(rnd(2) ? { conversations: !get().settings.conversations } : { conversationsElsewhere: !get().settings.conversationsElsewhere }) }; set({ settings: s }); void list.open(get().query); }],
    ['put together again', () => { if (conversations && !rnd(3)) regroup(); }],
    ['shown by name', () => { if (rnd(3)) return; const id = some([...ids.keys()].filter(i => engine.store.message(i)?.folderId === inbox)); if (!id) return; chosen = null; asked = true; void list.showMessage(id).then(() => { void list.open(get().query); }); }],
  ];
  const rounds = Number(process.env.OUTLOOKOUT_ROUNDS ?? 25), from = Number(process.env.OUTLOOKOUT_SEED ?? 1);
  for (let round = from; round < from + rounds; round++) {
    random = round * 7919 + 1; slow = some([1, 6, 25])!; asked = false; done = `round ${round}:`;
    try {
      for (let i = 2 + rnd(9); i; i--) {
        const [name, step] = some(steps)!; done += ` ${name},`; step(); await pause(some([0, 0, 2, 8, 30])!);
        if (asked) chosen = null; // A message asked for by name comes first, whatever is clicked until it is there.
        assert.deepEqual(strays(), [], 'only what was clicked is selected');
      }
      await rest(); await check(done);
      assert.deepEqual(strays(), [], `${done} only what was clicked is selected`);
    } catch (e) { t.diagnostic(`${done} ${get().selection} at ${JSON.stringify(list.cursor)}`); throw e; }
  }
});

/** A mailbox that no other test has touched: 120 messages, and between them a long conversation, which is row `at`. */
async function mailbox(conversations: boolean) {
  const id = engine.store.addAccount({ kind: 'imap', email: `me${++made}@contoso.com`, name: 'Me', config: {} }), box = engine.store.role(id, 'inbox').id, query: MessageQuery = { folder: box, filter: 'all', sort: 'date', desc: true };
  const mail = (key: string, received: number, subject: string, inReplyTo: string | null = null): RemoteMessage => ({ remoteId: key, messageId: `<${key}@contoso.com>`, inReplyTo, subject, from: { name: 'Ann', address: 'ann@contoso.com' }, to: [], received, size: 1, isRead: true, flag: 0, hasAttachments: false, preview: '' });
  engine.store.upsert(box, [...Array.from({ length: 120 }, (_, i) => mail(`s${i}`, START + i * 60_000, `Single ${i}`)), ...Array.from({ length: 60 }, (_, i) => mail(`t${i}`, START + 60 * 60_000 + i, 'A long talk', i ? `<t${i - 1}@contoso.com>` : null))]);
  const settings = { ...get().settings, conversations, conversationsElsewhere: true }; await engine.call('settings.set', [settings]); await grouped();
  slow = 1; set({ settings, folders: engine.store.folders(), query }); void list.open(query); await rest();
  const rows = engine.store.page({ ...query, conversations: true, others: true, open: [] }, 0, 1000), at = rows.findIndex(r => r.conversation); assert.equal(rows.length, 121);
  return { query, rows, at, row: rows[at]!, talk: rows[at]!.conversation! };
}

for (const conversations of [false, true]) test(`in a list of unread mail a message stays and looks read while it is being read, and leaves for the next one, however quickly that is${conversations ? ', with conversations' : ''}`, async () => {
  const { query } = await mailbox(conversations), unread: MessageQuery = { ...query, filter: 'unread' }, all = engine.store.ids(query, 0, 9), call = (globalThis as unknown as { window: { outlookout: { call(m: string, a: unknown[]): Promise<unknown> } } }).window.outlookout.call;
  // The engine says a moment later what has changed, so that comes before, while or after the next message is chosen.
  for (const [i, gap] of [0, 15, 60, 110, 125, 140, 250].entries()) {
    slow = [1, 6, 25][i % 3]!; await call('messages.setRead', [all, false]); set({ query: unread }); void list.open(unread); await rest(); assert.equal(list.total, all.length); let last = 0;
    for (const id of all.slice(2, 7)) {
      const row = list.layout!.total && Array.from({ length: list.total }, (_, n) => n).find(n => list.row(n)?.id === id)!; void list.pick({ row }, 'only', id); await pause(1);
      list.patch([id], { isRead: true }); void call('messages.setRead', [[id], true, true]); last = id;
      for (const end = Date.now() + gap; ; await pause(2)) { const r = list.byId(id), c = list.cursor; assert.equal(r?.isRead, true, `${gap}: still there, and read`); assert.ok(c && 'row' in c && list.row(c.row)?.id === id, `${gap}: and the arrow keys go on from it`); if (Date.now() >= end) break; }
    }
    await rest(); await check(`${gap}`); assert.deepEqual(Array.from({ length: list.total }, (_, n) => list.row(n)?.id), [all[0], all[1], last, all[7], all[8]], `${gap}: the others are gone`);
    const mail = deliver(query.folder as number, false); engine.store.setRead([mail], false); await rest(); assert.deepEqual([list.total, list.byId(last)?.isRead], [6, true], `${gap}: new mail is there at once, and what is being read stays`); await call('messages.delete', [[mail], true]); await call('messages.setRead', [all, true]); set({ query }); void list.open(query); await rest();
  }
});

test('opening and closing conversations keeps the place in the list', async () => {
  const { rows, at, talk: { id } } = await mailbox(true), y = (n: number) => list.geo.yOf(engine.store.locate(list.q, rows[n]!.id, true)) - list.top; slow = 6;
  list.top = list.geo.yOf(at) - 200; list.ensure(); await rest();
  const was = y(at - 3); list.expand(id, true); await rest(); assert.equal(list.total, rows.length + 60); assert.deepEqual([y(at - 3), y(at), y(at + 1)], [was, 200, 200 + 62 + 60 * 26], 'what is above stays where it is, and what is below makes room');
  // Read on until its own row is out of sight, pick a message, and close it from there.
  const row = engine.store.locate(list.q, rows[at]!.id, true); list.top = list.geo.yOf(row + 30); list.ensure(); await rest(); await list.pick({ row: row + 35 }); assert.equal(get().selection.length, 1);
  list.expand(id, false); assert.equal(get().selection.length, 60, 'the message goes out of sight, so now its conversation is selected'); assert.equal(list.auto, true, 'which is not asking to read it'); await rest(); assert.equal(list.total, rows.length); assert.equal(y(at), 0, 'its own row takes the place of its messages');
});

test('keys pressed on a conversation that is still opening or closing are about its messages', async () => {
  const { rows, at, talk } = await mailbox(true), below = [rows[at + 1]!.id]; slow = 25; list.top = list.geo.yOf(at) - 200; list.ensure(); await rest();
  const from = async (keys: Parameters<typeof press>[0][], open = false) => { list.expand(talk.id, open); await rest(); await list.pick({ row: at }); list.reveal(); await rest(); for (const k of keys) press(k); };
  const is = async (want: number[], what: string) => { await rest(); assert.deepEqual(get().selection, want, what); assert.equal(list.auto, false, what); };
  await from(['Right', 'Right']); assert.deepEqual(get().selection, [], 'until they are here nothing is selected, so that Delete has nothing to take'); await is([talk.ids[0]!], 'Right twice: the first of them');
  await from(['Right', 'Right', 'Down']); await is([talk.ids[1]!], 'and one further');
  await from(['Right', 'Down', 'Down', 'Down', 'Up']); await is([talk.ids[1]!], 'and back up');
  await from(['Right', 'Right', 'Left']); await is(talk.ids, 'Left: the conversation'); assert.ok(list.isOpen(talk.id));
  await from(['Right', 'Right']); await list.pick({ row: at + 1 }); await is(below, 'whatever is clicked meanwhile comes first');
  await from(['Left', 'Down'], true); await is(below, 'closing: Down goes past its messages'); assert.ok(!list.isOpen(talk.id));
  await from(['Left', 'Right'], true); await is(talk.ids, 'closed and opened again'); assert.ok(list.isOpen(talk.id));
  list.top = list.geo.height; list.ensure(); list.changed(); await rest(); assert.equal(list.row(at), undefined); assert.equal(list.side(at, false), true, 'out of sight'); assert.ok(list.isOpen(talk.id)); await rest(); assert.ok(list.row(at), 'the first press only leads back to it');
  press('Left'); await is(talk.ids, 'and the next one closes it'); assert.ok(!list.isOpen(talk.id));
});

for (const conversations of [false, true]) test(`several that were chosen stay just those, whatever is moved or arrives meanwhile${conversations ? ', with conversations' : ''}`, async () => {
  const { query } = await mailbox(conversations), box = query.folder as number, archive = store.role(store.folder(box).accountId, 'archive').id, all = () => store.ids({ ...list.q, open: [] }, 0, 1e6);
  const at = (id: number) => store.locate(list.q, id), choose = async (...rows: number[]) => { const picked: number[] = []; for (const [i, row] of rows.entries()) { await list.pick({ row }, i ? 'toggle' : 'only'); picked.push(get().focused!); } return picked; };
  const is = async (want: number[], focused: number, what: string) => { await rest(); assert.deepEqual([...get().selection].sort(), [...want].sort(), what); assert.equal(get().focused, focused, what); const c = list.cursor; assert.ok(c && 'row' in c && at(focused) === c.row, `${what}: the cursor is there too`); };
  // Moved by a rule or on another device, one after the other.
  const [a, b, c, d] = await choose(5, 9, 20, 12) as [number, number, number, number]; slow = 10;
  store.move([b], archive); await is([a, c, d], d, 'one of them'); store.move([d], archive); await is([a, c], a, 'the last one clicked: the focus goes to the nearest of the others');
  await list.pick({ row: at(a) }, 'toggle'); assert.deepEqual(get().selection, [c]); store.move([a], archive); await is([c], c, 'the one with the focus wasn’t selected any more'); store.move([c], archive); await rest(); assert.equal(get().selection.length, 1); assert.equal(store.message(get().selection[0]!)!.folderId, box, 'the last of them: the next message, as always');
  const [e, f] = await choose(3, 4) as [number, number]; store.move([e, f], archive); await rest(); assert.deepEqual([get().selection.length, store.message(get().focused!)!.folderId], [1, box], 'all at once');
  // Read ones leave a list of unread ones, but not what was chosen.
  await engine.call('messages.setRead', [all(), false]); set({ query: { ...query, filter: 'unread' } }); void list.open(get().query); await rest(); const [g, h, i] = await choose(2, 3, 4) as [number, number, number]; await engine.call('messages.setRead', [[g, h], true]); await rest(); assert.deepEqual(get().selection, [g, h, i]); store.move([h], archive); await rest(); assert.deepEqual(get().selection, [g, i], 'moved is moved, though');
  set({ query }); void list.open(query); await rest();
  // Shift and a click far away, while mail arrives.
  await list.pick({ row: 1 }); const from = get().focused!; list.top = list.geo.height; list.ensure(); await rest(); (list as unknown as { pages: Map<number, unknown> }).pages.delete(0); const row = list.total - 2, to = list.row(row)!.id;
  slow = 30; const done = list.pick({ row }, 'range', to); assert.deepEqual(get().selection, [], 'until it is known which those are, no key can touch any'); store.upsert(box, ['x', 'y'].map((k, n) => ({ remoteId: `${k}${made}`, messageId: `<${k}${made}@contoso.com>`, subject: k, from: { name: 'Ann', address: 'ann@contoso.com' }, to: [], received: Date.now() + n, size: 1, isRead: true, flag: 0 as const, hasAttachments: false })));
  await done; const now = all(), want = now.slice(now.indexOf(from), now.indexOf(to) + 1); assert.deepEqual([...get().selection].sort(), [...want].sort(), 'from the one to the other, with none of the new ones'); await rest(); assert.deepEqual([...get().selection].sort(), [...want].sort());
  // The end of a long list, and Delete at once.
  list.top = 0; list.ensure(); await rest(); await list.pick({ row: 0 }); (list as unknown as { pages: Map<number, unknown> }).pages.delete(1); void list.go('end'); assert.deepEqual([get().selection, get().focused], [[], null], 'nothing is selected until the last one is here'); await rest(); assert.deepEqual(get().selection, [all().at(-1)]);
});

test('mail that comes in elsewhere is no reason to read the list again and again, however much is selected', async () => {
  const { query } = await mailbox(true), other = store.addAccount({ kind: 'imap', email: `busy${++made}@contoso.com`, name: 'Busy', config: {} }), there = store.role(other, 'inbox').id;
  for (const search of [undefined, 'Single']) for (const many of [1, 3]) {
    set({ query: { ...query, ...(search ? { search, scope: 'folder' as const } : {}) } }); void list.open(get().query); await rest(); for (let i = 0; i < many; i++) await list.pick({ row: i * 2 }, i ? 'toggle' : 'only'); await rest(); slow = 25;
    const chosen = get().selection; const before = asked; store.setRead([chosen[0]!], !store.message(chosen[0]!)!.isRead); for (let i = 0; i < 150; i++) { deliver(there, false); await pause(12); } await rest();
    assert.ok(asked > before && asked - before < 6, `${search ?? 'the folder'}, ${many} selected: read ${asked - before} times`); assert.deepEqual(get().selection, chosen);
  }
});

test('one message that was chosen is all that is selected, also when it is the newest of a conversation', async () => {
  const { query, row: newest } = await mailbox(false); slow = 25;
  // Clicked in the list of single messages, while the one with conversations is on its way.
  set({ settings: { ...get().settings, conversations: true } }); void list.open(query); await pause(5); await list.pick({ row: engine.store.locate(query, newest.id) }, 'only', newest.id); await rest();
  assert.deepEqual(get().selection, [newest.id]); assert.ok(list.isOpen(newest.conversation!.id), 'its conversation is open around it');
  void list.open({ ...query, filter: 'unread' }); await rest(); void list.showMessage(newest.id).then(() => { void list.open(get().query); }); await rest(); assert.deepEqual(get().selection, [newest.id], 'the same when it is asked for by name');
});

/** Two conversations about the same thing, A smaller than B, and the message between them, which isn't here. */
async function apart() {
  const m = await mailbox(true), box = m.query.folder as number, me = engine.store.folder(box).accountId, sent = engine.store.role(me, 'sent').id;
  const mail = (key: string, n: number, inReplyTo: string | null): RemoteMessage => ({ remoteId: key, messageId: `<${key}@contoso.com>`, inReplyTo, subject: inReplyTo ? 'RE: Fence' : 'Fence', from: { name: 'Bo', address: 'bo@contoso.com' }, to: [], received: Date.now() - 1e6 + n * 60_000, size: 1, isRead: true, flag: 0, hasAttachments: false, preview: '' });
  const a = engine.store.upsert(box, [mail('a1', 1, null), mail('a2', 2, '<a1@contoso.com>')]), b = engine.store.upsert(box, ['b1', 'b2', 'b3', 'b4'].map((k, i) => mail(k, 3 + i, '<link@contoso.com>'))); await rest();
  return { ...m, box, a, b, mail, conversation: (id: number) => engine.store.threads.of(id)!, link: () => engine.store.upsert(sent, [mail('link', 2.5, '<a2@contoso.com>')])[0]!, answer: () => engine.store.upsert(box, [mail('a3', 9, '<a2@contoso.com>')])[0]! };
}

test('one message that is selected stays the only one when its conversation turns out to be part of another', async () => {
  for (const pace of [1, 25]) for (const which of ['here', 'in Sent Items'] as const) {
    const t = await apart(), old = t.conversation(t.a[1]!), sent = which === 'here' ? null : engine.store.upsert(engine.store.role(engine.store.folder(t.box).accountId, 'sent').id, [t.mail('mine', 2.2, '<a1@contoso.com>')])[0]!, one = sent ?? t.a[0]!; await rest();
    list.expand(old, true); await rest(); await list.pick({ row: engine.store.locate(list.q, one) }, 'only', one); assert.deepEqual(get().selection, [one]);
    slow = pace; t.link(); await rest(); const now = t.conversation(one); assert.notEqual(now, old, 'it has another number'); assert.equal(now, t.conversation(t.b[0]!));
    assert.deepEqual(get().selection, [one], which); assert.equal(get().focused, one); assert.ok(list.isOpen(now), 'the conversation it is in now is open around it'); assert.equal(list.row((list.cursor as { row: number }).row)?.id, one); assert.ok(list.row((list.cursor as { row: number }).row)?.within);
    // Closing it is what selects all of it.
    if (!sent) { list.expand(now, false); await rest(); assert.deepEqual([...get().selection].sort(), [...t.a, ...t.b].sort()); }
    // Unless a message in it was clicked while it was still closing.
    list.expand(now, true); await rest(); list.expand(now, false); void list.pick({ row: engine.store.locate(list.q, t.b[0]!) }, 'only', t.b[0]!); await rest(); assert.deepEqual(get().selection, [t.b[0]!]); assert.ok(list.isOpen(now));
  }
});

test('keys on a conversation that turns out to be part of another while it is opening go to its messages', async () => {
  const t = await apart(), old = t.conversation(t.a[1]!), head = engine.store.locate(list.q, t.a[1]!, true); await list.pick({ row: head }); assert.equal(get().selection.length, 2);
  slow = 25; list.expand(old, true); press('Right'); assert.deepEqual(get().selection, []); t.link(); await rest(); assert.deepEqual(get().selection, [t.b[3]!], 'the first message of what it is now'); assert.ok(list.isOpen(t.conversation(t.b[3]!)));
});

test('what is selected is known as well when the list has no row for it', async () => {
  const t = await apart(), whole = [t.a[1]!, t.a[0]!]; await list.pick({ row: engine.store.locate(list.q, t.a[1]!, true) }); assert.deepEqual(get().selection, whole);
  const flags = () => t.a.map(i => engine.store.message(i)!.flag), is = (what: string) => {
    const s = act.selected(); assert.deepEqual(s.ids, whole); assert.equal(s.one, t.a[1]!); assert.deepEqual(s.rows.map(r => [r.id, r.conversation?.ids, r.fromName, r.folderId]), [[t.a[1]!, whole, 'Bo', t.box]], what);
    assert.equal(act.accountOf(s), engine.store.folder(t.box).accountId); assert.match((act.ruleItems(s)[0] as { label: string }).label, /from Bo/, 'a rule can be made from it');
  };
  is('before'); t.answer(); await rest(); is('an answer has come, which nobody has chosen');
  act.cycleFlag(act.selected()); assert.deepEqual(act.selected().rows[0]!.conversation!.flagged, [t.a[1]!], 'seen at once'); await rest(); assert.deepEqual(flags(), [0, 1], 'Insert flags the newest of those'); is('flagged');
  act.cycleFlag(act.selected()); await rest(); assert.deepEqual(flags(), [0, 2], 'and then completes it');
  // Changed somewhere else meanwhile: what is known of it isn't what was known when it was selected.
  await engine.call('messages.setRead', [t.a, false]); await rest(); assert.equal(act.anyUnread(act.selected()), true); assert.equal(act.selected().rows[0]!.conversation!.unread, 2); act.toggleRead(act.selected()); assert.equal(act.anyUnread(act.selected()), false); await rest(); assert.deepEqual(t.a.map(i => engine.store.message(i)!.isRead), [true, true]);
  await act.categorize(act.selected(), 'Red category'); await rest(); await act.categorize(act.selected(), 'Red category'); await rest(); assert.deepEqual(engine.store.message(t.a[0]!)!.categories, [], 'on, and off again');
  // A single message that is far out of sight, in a list without conversations, when mail comes in.
  await mailbox(false); await list.pick({ row: 0 }); const id = get().focused!; list.top = list.geo.height; list.ensure(); await rest(); list.changed(); await rest(); assert.equal(list.row(0), undefined);
  assert.deepEqual(act.selected().rows.map(r => r.id), [id]); act.cycleFlag(act.selected()); await rest(); assert.equal(engine.store.message(id)!.flag, 1);
});

for (const conversations of [false, true]) test(`what was just done is not undone for a moment by an answer from before${conversations ? ', with conversations' : ''}`, async () => {
  const m = await mailbox(conversations), row = conversations ? m.at : 5; await list.pick({ row }); await rest(); const { id } = list.row(row)!, look = () => { const r = list.row(row)!, c = r.conversation; return [c ? c.flagged.includes(id) : r.flag === 1, c ? c.done.includes(id) : r.flag === 2, c ? c.unread : Number(!r.isRead), Object.keys(c ? c.categories : Object.fromEntries(r.categories.map(x => [x, 1]))).length].join(); };
  const all = conversations ? 60 : 1, steps: [what: string, run: () => unknown, then: string][] = [['flag', () => act.cycleFlag(act.selected()), 'true,false,0,0'], ['done', () => act.cycleFlag(act.selected()), 'false,true,0,0'], ['unread', () => act.toggleRead(act.selected()), `false,true,${all},0`], ['category', () => act.categorize(act.selected(), 'Red category'), `false,true,${all},1`], ['read', () => act.toggleRead(act.selected()), 'false,true,0,1']];
  for (const early of [0, 2, 5]) {
    for (const [what, run, then] of steps) {
      // The list is being read again, and some of the answers are there already.
      slow = 12; void list.refresh(); for (let i = 0; i < early; i++) await pause(4); void run(); assert.equal(look(), then, `${what}, at once`);
      const seen = new Set<string>(), stop = list.subscribe(() => { seen.add(look()); }); await rest(); stop(); assert.deepEqual([...seen].filter(x => x !== then), [], `${what}, ${early}`); assert.equal(look(), then); assert.deepEqual([engine.store.message(id)!.flag, engine.store.message(id)!.isRead], [what === 'flag' ? 1 : 2, !/^(unread|category)$/.test(what)]);
    }
    act.setFlag(act.selected(), 0); await rest(); await act.categorize(act.selected(), 'Red category'); await rest(); assert.equal(look(), 'false,false,0,0');
  }
});

test('until conversations are together, the list, the button and a note say so', async () => {
  const { query, talk } = await mailbox(false), { conversations } = await import('../../src/renderer/mail/tabs.ts'), step = store.gather; listeners.add(e => { if (e.type === 'grouping') set({ grouping: { ready: e.ready, share: e.share } }); });
  store.setSettings({ conversations: false }); while (gather()); store.gather = () => { gather(0); return true; }; set({ toasts: [], grouping: { ready: false, share: 0 } });
  try {
    conversations().run(); void list.open(query); await pause(1100); for (const at = Date.now(); !list.layout && Date.now() - at < 30_000;) await pause(50); assert.equal(store.grouping.on, true); assert.deepEqual([list.q.conversations, list.layout!.conversations, list.total], [true, undefined, 180], 'a row for each message');
    assert.match(conversations().tip, /^Conversations are being put together\. /); assert.deepEqual(get().toasts.map(t => t.text), [conversations().tip]);
  } finally { store.gather = step; }
  await rest(); assert.equal(list.layout!.conversations, 121); assert.match(conversations().tip, /^Show messages that belong together/); assert.ok(list.row(engine.store.locate(list.q, talk.ids[0]!, true))!.conversation);
});
