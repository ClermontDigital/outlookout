import { useEffect } from 'react';
import { call, command, isMac, mod, on } from '../lib/api.ts';
import { get, openDialog, set, type Module } from '../lib/store.ts';
import * as act from './actions.ts';
import { folderById } from './folders.ts';
import { list, openFolder } from './list.ts';
import { personCommand } from './person.tsx';
import { CREATE, createIn, newFolder } from './tabs.ts';
import { setUi } from './ui-state.ts';

/** A key press, from our own page or passed on by the main process from inside a message body. */
export interface Press { key: string; mod: boolean; shift: boolean; alt: boolean; ctrl?: boolean }
const press = (e: KeyboardEvent): Press => ({ key: e.key.length === 1 ? e.key.toLowerCase() : e.key, mod: mod(e), shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey });
export const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(TEXTAREA|SELECT)$/.test(t.tagName) || (t instanceof HTMLInputElement && !/^(checkbox|radio|range|button)$/.test(t.type)));
const MODULES: Module[] = ['mail', 'calendar', 'people', 'tasks'];

/** Outlook's shortcuts for a set of messages. Returns true when the key was one of them. */
export function messageKey({ key: k, mod, shift, alt, ctrl }: Press, t: act.Target): boolean {
  if (alt) return false;
  if (!mod) {
    // A Mac's delete key is Backspace, so there it deletes, as in Outlook for Mac.
    if (k === 'Delete' || (isMac && k === 'Backspace')) void act.remove(t, shift);
    else if ((k === 'Backspace' && !shift) || (isMac && ctrl && k === 'e')) void act.archive(t);
    else if (k === 'Insert') act.cycleFlag(t);
    else if (k === 'F4') command(shift ? 'find-next' : 'find');
    else return false;
    return true;
  }
  if (k === 'r') act.compose(shift ? 'replyAll' : 'reply', t);
  else if (shift && k === 'v') act.pickMove(t);
  else if (shift && k === 'y') act.pickCopy(t);
  else if (isMac && k === 't') act.setRead(t, !shift);
  else if (shift) return false;
  else if (k === 'f') act.compose('forward', t);
  else if (k === 'd') void act.remove(t);
  else if (k === 'q' && !isMac) act.setRead(t, true);
  else if (k === 'u') act.setRead(t, false);
  else if (k === 'p') void act.print(t);
  else if (k === 'o' && t.rows[0]) act.openInWindow(t.rows.find(r => r.id === t.one) ?? t.rows[0]);
  else return false;
  return true;
}

/** As in Outlook: a new message in Mail, a new appointment in Calendar, a new contact in People, a new task in Tasks. */
function createHere() { if (get().module === 'mail') act.compose('new'); else command('new-item'); }

const goToFolder = () => setUi({ picker: { title: 'Go to folder', ok: 'Open', pick: id => { set({ module: 'mail' }); openFolder(id); focusList(); } } });

function mainKey(p: Press): boolean {
  const { key: k, shift } = p, mail = get().module === 'mail';
  if (k === 'F9') { act.sync(); return true; }
  if (k === 'F6') { cyclePane(shift ? -1 : 1); return true; }
  if ((mail || get().module === 'calendar') && k === 'F3') { command('search'); return true; }
  if (p.mod && !p.alt) {
    if (!shift && /^[1-4]$/.test(k)) { set({ module: MODULES[Number(k) - 1]! }); return true; }
    if (k === 'e' && !shift) { if (get().module !== 'calendar') set({ module: 'mail' }); command('search'); return true; }
    if (k === 'n' && !shift) { createHere(); return true; }
    if (k === 'm' && shift) { act.compose('new'); return true; }
    if (shift && CREATE[k]) { createIn(CREATE[k]); return true; }
    if (k === 'y' && !shift) { goToFolder(); return true; }
    if (k === ',') { openDialog('options'); return true; }
    if (!mail) return false;
    const f = folderById(get().query.folder);
    if (k === 'z' && !shift) { void act.undo(); return true; }
    if (k === 'e') { newFolder(f?.accountId, f?.id ?? null); return true; }
    if (k === 'i' && shift) { const i = get().folders.find(x => x.role === 'inbox' && (!f || x.accountId === f.accountId)); if (i) openFolder(i.id); return true; }
  }
  if (mail && k === ' ' && !p.mod && !p.alt) { void readOn(shift ? -1 : 1); return true; }
  return mail && messageKey(p, act.selected());
}

let turning: Promise<unknown> | null = null, waiting = false;
/** One page at a time. Of the keys pressed meanwhile one is kept, so a quick press isn't lost, and a key held down doesn't run on after it's let go. */
async function inTurn(work: () => Promise<unknown>) {
  if (waiting) return;
  if (turning) { waiting = true; await turning; waiting = false; }
  const now = turning = work().catch(() => {}); await now; if (turning === now) turning = null;
}
/** Move the message on screen by so many pages. */
export const turnPage = (id: number, pages: number) => inTurn(() => call('host.turnPage', id, pages));
/** The space bar: down the open message a page at a time, and from its end on to the next message. With Shift, back up. */
const readOn = (d: 1 | -1) => inTurn(async () => {
  const id = list.shown(get().selection), nothing = !document.querySelector('.mw-reading') || document.querySelector('.mw-body-note');
  if (id !== null && (nothing || await call('host.turnPage', id, d) === 'end')) await list.go(d > 0 ? 'down' : 'up');
});
const MOVES: Record<string, number> = { PageDown: 1, PageUp: -1, ArrowDown: .1, ArrowUp: -.1, End: 1e6, Home: -1e6 };
/** The keys that scroll, while the reading pane itself has the keyboard. In the message's text they work by themselves. */
export function readingKey(e: React.KeyboardEvent, id: number) {
  if (e.target !== e.currentTarget || !(e.key in MOVES) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  e.preventDefault(); void turnPage(id, MOVES[e.key]!);
}

/** Where the keyboard goes in each area: the area itself, its one stop for the Tab key, what is current, or else its first field or button. */
const STOPS = ['[tabindex="0"]', '[aria-current]', 'input', 'button:not([tabindex="-1"])'];
/** F6 moves between the main areas, as in every Office program. Areas that are hidden, or have nothing to use, are skipped. */
export function cyclePane(d: 1 | -1) {
  const usable = (e: HTMLElement) => !e.matches(':disabled') && e.checkVisibility({ visibilityProperty: true });
  // The search box belongs to Mail and opens it, so from another module F6 passes it by.
  const areas = [...document.querySelectorAll<HTMLElement>(get().module === 'mail' ? '[data-pane]' : '[data-pane]:not([data-pane=search])')].flatMap(pane => {
    const all = [pane, ...pane.querySelectorAll<HTMLElement>(STOPS.join())].filter(usable), stop = STOPS.map(s => all.find(e => e.matches(s))).find(Boolean);
    return stop ? [{ pane, stop }] : [];
  });
  const i = areas.findIndex(a => a.pane.contains(document.activeElement));
  areas[i < 0 ? (d > 0 ? 0 : areas.length - 1) : (i + d + areas.length) % areas.length]?.stop.focus();
}
/** Put the keyboard in the message list, unless it is already somewhere useful. */
export function focusList() { if (document.activeElement === document.body && !document.querySelector('dialog[open]')) document.querySelector<HTMLElement>('.mw-list-scroll')?.focus({ preventScroll: true }); }

/** Listen for keys pressed in this window, wherever the focus is. While someone is typing, only those that never belong to a text field. */
export function useKeys(handle: (p: Press) => boolean) {
  useEffect(() => {
    const busy = () => !!document.querySelector('dialog[open]');
    const down = (e: KeyboardEvent) => {
      if (e.defaultPrevented || busy() || (isTyping(e.target) && !/^F\d+$/.test(e.key) && !(mod(e) && !e.altKey && (e.shiftKey ? /^[ack]$/i : /^[1-4]$/).test(e.key)))) return;
      // On a button or a folder the space bar means that button or folder.
      if (e.key === ' ' && e.target !== document.body && !(e.target as Element).matches('.mw-reading')) return;
      if (handle(press(e))) e.preventDefault();
    };
    addEventListener('keydown', down);
    const off = on('key', e => { if (!busy()) handle(e); });
    return () => { removeEventListener('keydown', down); off(); };
  }, [handle]);
}

/** Keys and Mac menu commands for the main window. */
export function useMainKeys() {
  useKeys(mainKey);
  useEffect(() => on('command', ({ command: c }) => {
    if (personCommand(c)) return;
    if (c.startsWith('create-')) createIn(c.slice(7) as Module);
    else if (c.startsWith('go-')) set({ module: c.slice(3) as Module });
    else if (c === 'new-mail') createHere();
    else if (c === 'sync') act.sync();
    else if (c === 'print') { if (get().module === 'mail') void act.print(act.selected()); }
    else if (c === 'options') { setUi({ backstage: false }); openDialog('options'); }
  }), []);
}

/** Right opens a conversation and then goes to its first message. Left goes back to the conversation and then closes it. */
function inConversation(row: number, right: boolean): boolean {
  const m = list.row(row), id = m?.conversation?.id, to = right ? id !== undefined && m!.conversation!.open ? row + 1 : -1 : list.headAbove(row);
  if (to >= 0 && (right || m?.within)) { void list.pick({ row: to }); list.reveal(); return true; }
  if (id === undefined || !right && !list.isOpen(id)) return false;
  list.expand(id, right); return true;
}

/** Keys while the message list has the focus. */
export function listKey(e: React.KeyboardEvent): boolean {
  const how = e.shiftKey ? (mod(e) ? 'add' : 'range') : mod(e) ? 'focus' : 'only', c = list.cursor;
  const nav = { ArrowUp: 'up', ArrowDown: 'down', PageUp: 'pageup', PageDown: 'pagedown', Home: 'home', End: 'end' } as const;
  if (e.key in nav) void list.go(nav[e.key as keyof typeof nav], how);
  else if (e.key.toLowerCase() === 'a' && mod(e)) void list.all();
  else if (e.key === ' ' && mod(e) && c && 'row' in c) void list.pick(c, 'toggle');
  else if (e.key === ' ' && !mod(e) && !e.altKey && !(c && 'head' in c)) void readOn(e.shiftKey ? -1 : 1);
  else if (c && 'head' in c && (e.key === 'Enter' || e.key === 'ArrowRight' || e.key === ' ')) { list.toggleGroup(c.head, true); void list.pick({ row: list.geo.blocks[c.head]!.start }).then(() => list.reveal()); }
  else if (c && 'row' in c && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') && inConversation(c.row, e.key === 'ArrowRight')) { /* done */ }
  else if (c && 'row' in c && e.key === 'ArrowLeft') { const g = list.geo.headOf(c.row); if (g < 0) return false; list.toggleGroup(g, false); void list.pick({ head: g }); list.reveal(); }
  else if (c && 'row' in c && e.key === 'Enter' && !mod(e)) { const r = list.row(c.row); if (r) act.openInWindow(r); }
  else return false;
  e.preventDefault();
  return true;
}
