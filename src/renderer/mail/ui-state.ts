import { createStore } from '../lib/rows.ts';

/** Things only the mail window cares about, kept out of the shared store. */
export interface Ui {
  tab: string; backstage: boolean; about: boolean; shortcuts: boolean;
  /** Folder picker: what it's for, and what to do with the choice. */
  picker: { title: string; ok: string; accountId?: string; pick: (folderId: number) => void } | null;
  /** Folder being named in the folder pane. */
  naming: { kind: 'new'; accountId: string; parentId: number | null } | { kind: 'rename'; id: number } | null;
}
const store = createStore<Ui>({ tab: 'home', backstage: false, about: false, shortcuts: false, picker: null, naming: null });
export const { get: getUi, set: setUi, use: useUi } = store;

export function recall<T>(key: string, or: T): T { try { return JSON.parse(localStorage.getItem(`lookout.${key}`) ?? '') as T; } catch { return or; } }
export function remember(key: string, value: unknown) { try { localStorage.setItem(`lookout.${key}`, JSON.stringify(value)); } catch { /* only a convenience */ } }
