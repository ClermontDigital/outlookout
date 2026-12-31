import { useSyncExternalStore } from 'react';
import type { Account, Category, EngineState, Folder, MessageQuery, Settings } from '../../shared/types.ts';
import { DEFAULT_SETTINGS } from '../../shared/settings.ts';
import { call, on } from './api.ts';
import { applyTheme } from './theme.ts';

export type Module = 'mail' | 'calendar' | 'people' | 'tasks';
export interface State {
  ready: boolean; module: Module;
  settings: Settings; accounts: Account[]; folders: Folder[]; categories: Category[];
  /** What the message list shows. */
  query: MessageQuery;
  selection: number[]; focused: number | null;
  dialog: { name: string; props?: Record<string, unknown> } | null;
  toasts: { id: number; text: string; action?: { label: string; run: () => void }; error?: boolean; leaving?: boolean }[];
  engine: { state: EngineState; message?: string };
  linkHover: string;
  /** How far the engine is with putting conversations together. */
  grouping: { ready: boolean; share: number };
  /** What Undo would take back in mail, as in "Delete 2 messages". */
  undo: string | null;
}
let state = {
  ready: false, module: 'mail', accounts: [], folders: [], categories: [],
  query: { folder: 'inboxes', filter: 'all', sort: 'date', desc: true }, selection: [], focused: null,
  dialog: null, toasts: [], engine: { state: 'ready' }, linkHover: '', undo: null, grouping: { ready: false, share: 0 },
} as unknown as State;
const listeners = new Set<() => void>();

export const get = () => state;
/** Forms that can hold work nobody has saved. Each is asked before the window shows something else. */
export const unsaved = new Set<{ dirty(): boolean; /** Ask the person. True: it may go. */ leave(): Promise<boolean> }>();
/** False when the person would rather keep what they were typing. */
export async function leave(): Promise<boolean> { for (const f of unsaved) if (f.dirty() && !await f.leave()) return false; return true; }
export function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const next = typeof patch === 'function' ? patch(state) : patch;
  // Going to another module takes a half-filled form off the screen, so it asks first.
  if (next.module !== undefined && next.module !== state.module && [...unsaved].some(f => f.dirty())) { void leave().then(ok => { if (ok) put(next); }); return; }
  put(next);
}
function put(next: Partial<State>) {
  state = { ...state, ...next };
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
/** Read part of the state. The selector must return a stored value, not a new object each time. */
export function useStore<T>(select: (s: State) => T): T { return useSyncExternalStore(subscribe, () => select(state)); }

let toastId = 1;
export function toast(text: string, opts: { action?: { label: string; run: () => void }; error?: boolean; ms?: number } = {}) {
  const id = toastId++;
  set(s => ({ toasts: [...s.toasts.slice(-2), { id, text, action: opts.action, error: opts.error }] }));
  setTimeout(() => dismissToast(id), opts.ms ?? (opts.error ? 8000 : 5000));
  return id;
}
export const dismissToast = (id: number) => {
  set(s => ({ toasts: s.toasts.map(t => t.id === id ? { ...t, leaving: true } : t) }));
  setTimeout(() => set(s => ({ toasts: s.toasts.filter(t => t.id !== id) })), 150);
};
/** Run something and show its failure as a toast instead of losing it. */
export function attempt<T>(p: Promise<T>): Promise<T | undefined> { return p.catch(e => { toast((e as Error).message, { error: true }); return undefined; }); }

export const openDialog = (name: string, props?: Record<string, unknown>) => set({ dialog: { name, props } });
// The main process opens a dialog with "dialog:health", or "dialog:options {"page":"mail"}". Heard here, so that one asked for before the dialogs have loaded isn't lost.
on('command', ({ command: c }) => { const m = /^dialog:([a-z-]+)(?: (\{.*\}))?$/.exec(c); if (m) openDialog(m[1]!, m[2] ? JSON.parse(m[2]) : undefined); });
export const closeDialog = () => set({ dialog: null });
export async function saveSettings(patch: Partial<Settings>) {
  const settings = { ...state.settings, ...patch };
  set({ settings }); applyTheme(settings);
  await attempt(call('settings.set', patch));
}

/**
 * What every window needs before it can show anything. The mail engine may not be able to start at the first try, for instance while
 * another program holds a file of its. Then this goes on as soon as it can; `waiting` is told why in the meantime.
 */
export async function boot(waiting: (why: string) => void = () => {}) {
  for (;;) try { await load(); return; }
  catch (e) {
    waiting((e as Error).message);
    await new Promise<void>(go => { const off = on('engine', e => { if (e.state === 'ready') done(); }), timer = setTimeout(() => done(), 5000), done = () => { off(); clearTimeout(timer); go(); }; });
  }
}
async function load() {
  const [settings, accounts, folders, categories, grouping] = await Promise.all([call('settings.get'), call('accounts.list'), call('folders.list'), call('categories.list'), call('messages.grouping')]);
  applyTheme(settings);
  set({ ready: true, settings, accounts, folders, categories, grouping });
  void undoable();
}
const undoable = () => call('messages.undoable').then(undo => { if (undo !== state.undo) set({ undo }); }, () => {});
on('settings', e => { applyTheme(e.settings); set({ settings: e.settings }); });
on('grouping', ({ ready, share }) => set({ grouping: { ready, share } }));
on('accounts', () => { void call('accounts.list').then(accounts => set({ accounts })); });
on('folders', () => { void call('folders.list').then(folders => set({ folders })); void undoable(); });
// Said before this window was there to hear it.
let heard = false; void call('host.engine').then(engine => { if (!heard && !state.ready) told(engine); }, () => {});
/** The chosen look is in the mail itself, so while that is locked it's the usual one. */
const told = (engine: { state: EngineState; message?: string }) => { if (engine.state === 'locked') applyTheme(DEFAULT_SETTINGS); set({ engine }); };
on('engine', e => { heard = true; told(e); if (e.state === 'ready' && state.ready) void load().catch(() => {}); });
on('link-hover', e => set({ linkHover: e.url }));
