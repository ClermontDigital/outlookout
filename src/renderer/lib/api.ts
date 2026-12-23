import type { Args, Method, Result } from '../../shared/api.ts';
import type { OutlookoutEvent } from '../../shared/types.ts';

declare global {
  interface Window { outlookout: { call(method: string, args: unknown[]): Promise<unknown>; on(fn: (e: OutlookoutEvent) => void): () => void; platform: string } }
}

/** Call the engine or the host. Rejects with a message that is fit to show to a person. */
export async function call<M extends Method>(method: M, ...args: Args<M>): Promise<Result<M>> {
  try { return await window.outlookout.call(method, args) as Result<M>; }
  catch (e) { throw new Error((e as Error).message.replace(/^Error invoking remote method 'call': (Error: )?/, '')); }
}
export const isMac = window.outlookout?.platform === 'darwin';
export const isWindows = window.outlookout?.platform === 'win32';
/** Ctrl on Windows, Cmd on macOS. */
export const mod = (e: { ctrlKey: boolean; metaKey: boolean }) => isMac ? e.metaKey : e.ctrlKey;
export const shortcut = (keys: string) => isMac ? keys.replace('Ctrl+', '⌘').replace('Shift+', '⇧').replace('Alt+', '⌥') : keys;

type Handler<K extends OutlookoutEvent['type']> = (e: Extract<OutlookoutEvent, { type: K }>) => void;
const handlers = new Map<string, Set<(e: never) => void>>();
export function on<K extends OutlookoutEvent['type']>(type: K, fn: Handler<K>): () => void {
  const set = handlers.get(type) ?? new Set();
  handlers.set(type, set); set.add(fn as (e: never) => void);
  return () => { set.delete(fn as (e: never) => void); };
}
window.outlookout?.on(e => { for (const fn of handlers.get(e.type) ?? []) (fn as (e: OutlookoutEvent) => void)(e); });
/** Send a command to this window, as the Mac menu does. */
export function command(name: string) { for (const fn of handlers.get('command') ?? []) (fn as (e: OutlookoutEvent) => void)({ type: 'command', command: name }); }
