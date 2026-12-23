import { useEffect } from 'react';
import { command, isMac, mod, on } from '../lib/api.ts';
import { get, openDialog, set, type Module } from '../lib/store.ts';
import * as act from './actions.ts';
import { folderById } from './folders.ts';
import { list, openFolder } from './list.ts';
import { newFolder } from './tabs.ts';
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
    else return false;
    return true;
  }
  if (k === 'r') act.compose(shift ? 'replyAll' : 'reply', t);
  else if (shift && k === 'v') act.pickMove(t);
  else if (isMac && k === 't') act.setRead(t, !shift);
  else if (shift) return false;
  else if (k === 'f') act.compose('forward', t);
  else if (k === 'd') void act.remove(t);
  else if (k === 'q' && !isMac) act.setRead(t, true);
  else if (k === 'u') act.setRead(t, false);
  else if (k === 'p') void act.print(t);
  else if (k === 'o' && t.rows[0]) act.openInWindow(t.rows[0]);
  else return false;
  return true;
}

/** As in Outlook: a new message in Mail, a new appointment in Calendar, a new contact in People, a new task in Tasks. */
function createHere() { if (get().module === 'mail') act.compose('new'); else command('new-item'); }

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
    if (k === ',') { openDialog('options'); return true; }
    if (!mail) return false;
    const f = folderById(get().query.folder);
    if (k === 'z' && !shift) { void act.undo(); return true; }
    if (k === 'e') { newFolder(f?.accountId, f?.id ?? null); return true; }
    if (k === 'i' && shift) { const i = get().folders.find(x => x.role === 'inbox' && (!f || x.accountId === f.accountId)); if (i) openFolder(i.id); return true; }
  }
  return mail && messageKey(p, act.selected());
}

/** F6 moves between the main areas, as in every Office program. */
function cyclePane(d: 1 | -1) {
  const panes = [...document.querySelectorAll<HTMLElement>('[data-pane]')].filter(p => p.offsetParent), i = panes.findIndex(p => p.contains(document.activeElement));
  const next = panes[(i + d + panes.length) % panes.length];
  (next?.matches('[tabindex="0"]') ? next : next?.querySelector<HTMLElement>('[tabindex="0"], input, button:not([tabindex="-1"])'))?.focus();
}

/** Listen for keys pressed in this window, wherever the focus is, except while someone is typing. */
export function useKeys(handle: (p: Press) => boolean) {
  useEffect(() => {
    const busy = () => !!document.querySelector('dialog[open]');
    const down = (e: KeyboardEvent) => {
      if (e.defaultPrevented || busy() || (isTyping(e.target) && !/^F\d+$/.test(e.key))) return;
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
    if (c.startsWith('go-')) set({ module: c.slice(3) as Module });
    else if (c === 'new-mail') createHere();
    else if (c === 'sync') act.sync();
    else if (c === 'print') { if (get().module === 'mail') void act.print(act.selected()); }
    else if (c === 'options') { setUi({ backstage: false }); openDialog('options'); }
  }), []);
}

/** Keys while the message list has the focus. */
export function listKey(e: React.KeyboardEvent): boolean {
  const how = e.shiftKey ? (mod(e) ? 'add' : 'range') : mod(e) ? 'focus' : 'only', c = list.cursor;
  const nav = { ArrowUp: 'up', ArrowDown: 'down', PageUp: 'pageup', PageDown: 'pagedown', Home: 'home', End: 'end' } as const;
  if (e.key in nav) void list.go(nav[e.key as keyof typeof nav], how);
  else if (e.key.toLowerCase() === 'a' && mod(e)) void list.all();
  else if (e.key === ' ' && mod(e) && c && 'row' in c) void list.pick(c, 'toggle');
  else if (c && 'head' in c && (e.key === 'Enter' || e.key === 'ArrowRight')) { list.toggleGroup(c.head, true); void list.pick({ row: list.geo.blocks[c.head]!.start }).then(() => list.reveal()); }
  else if (c && 'row' in c && e.key === 'ArrowLeft') { const g = list.geo.groupOf(c.row); if (!list.geo.blocks[g]?.head) return false; list.toggleGroup(g, false); void list.pick({ head: g }); list.reveal(); }
  else if (c && 'row' in c && e.key === 'Enter' && !mod(e)) { const r = list.row(c.row); if (r) act.openInWindow(r); }
  else return false;
  e.preventDefault();
  return true;
}
