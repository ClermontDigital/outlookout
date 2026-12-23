import { useSyncExternalStore } from 'react';
import { toast } from './store.ts';

/** A small piece of state for one module, readable from anywhere in the window (the ribbon sits outside the module). */
export function createStore<S extends object>(initial: S) {
  let state = initial;
  const listeners = new Set<() => void>();
  const get = () => state;
  const set = (patch: Partial<S>) => { state = { ...state, ...patch }; for (const l of [...listeners]) l(); };
  const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
  /** The selector must return a stored value, not a new object each time. */
  const use = <T,>(select: (s: S) => T): T => useSyncExternalStore(subscribe, () => select(state));
  return { get, set, use };
}

export interface Rows<T> { items: T[]; loaded: boolean; loading: boolean; error: string }

/** A list kept by the engine. Edits show at once; if the engine refuses one it is put back, with the reason in a toast. */
export function createRows<T extends { id: number }>(fetch: () => Promise<T[]>) {
  const store = createStore<Rows<T>>({ items: [], loaded: false, loading: false, error: '' });
  const pending = new Map<number, { row: T | null }>();
  let base: T[] = [], ticket = 0, newest: Promise<void> = Promise.resolve(), temporary = Number.MIN_SAFE_INTEGER;
  const publish = (patch: Partial<Rows<T>> = {}) => {
    const items = base.flatMap(r => { const p = pending.get(r.id); return p ? p.row ?? [] : r; });
    for (const [id, p] of pending) if (p.row && !base.some(r => r.id === id)) items.push(p.row);
    store.set({ ...patch, items });
  };
  /** Ask again. Resolves once the newest answer is in, also when that turns out to be a later one. */
  const reload = () => newest = load();
  async function load() {
    const mine = ++ticket;
    store.set({ loading: true });
    try { const rows = await fetch(); if (mine === ticket) { base = rows; publish({ loaded: true, loading: false, error: '' }); } else await newest; }
    catch (e) {
      if (mine !== ticket) return newest;
      const error = (e as Error).message;
      store.set({ loading: false, error });
      if (store.get().loaded) toast(error, { error: true });
    }
  }
  /** Put a row the engine has already saved into the list. */
  const put = (row: T, instead = row.id) => {
    const i = base.findIndex(r => r.id === row.id || r.id === instead);
    base = i < 0 ? [...base, row] : base.map((r, n) => n === i ? row : r);
    publish();
  };
  async function change<R>(id: number, row: T | null, run: () => Promise<R>, then: (r: R) => void): Promise<R | undefined> {
    const mark = { row: row && { ...row, id } };
    pending.set(id, mark); publish();
    try { const r = await run(); then(r); return r; }
    catch (e) { toast((e as Error).message, { error: true }); return undefined; }
    finally { if (pending.get(id) === mark) pending.delete(id); publish(); }
  }
  /** Save a row; one without an id is new. Resolves to undefined when it couldn't be saved. */
  const save = (row: T, run: () => Promise<T>) => { const id = row.id || temporary++; return change(id, row, run, saved => put(saved, id)); };
  const remove = (id: number, run: () => Promise<unknown>) => change(id, null, async () => { await run(); return true; }, () => { base = base.filter(r => r.id !== id); });
  return { ...store, reload, put, save, remove };
}
