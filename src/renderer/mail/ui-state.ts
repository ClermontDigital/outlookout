import { createStore } from '../lib/rows.ts';

/** Things only the mail window cares about, kept out of the shared store. */
export interface Ui {
  tab: string; backstage: boolean;
  /** Folder picker: what it's for, and what to do with the choice. */
  picker: { title: string; ok: string; accountId?: string; /** Folders that can't be chosen. */ exclude?: number[]; /** What to call "in no other folder", if that is a choice. It comes back as 0. */ top?: string; pick: (folderId: number) => void } | null;
  /** Folder being named in the folder pane. */
  naming: { kind: 'new'; accountId: string; parentId: number | null } | { kind: 'rename'; id: number } | { kind: 'mailbox'; id: string } | null;
}
const store = createStore<Ui>({ tab: 'home', backstage: false, picker: null, naming: null });
export const { get: getUi, set: setUi, use: useUi } = store;

export function recall<T>(key: string, or: T): T { try { return JSON.parse(localStorage.getItem(`outlookout.${key}`) ?? '') as T; } catch { return or; } }
export function remember(key: string, value: unknown) { try { localStorage.setItem(`outlookout.${key}`, JSON.stringify(value)); } catch { /* only a convenience */ } }
/** Up to 0.2.0 recent searches were kept here, where they aren't encrypted. */
export function forgetSearches() { try { localStorage.removeItem('outlookout.searches'); } catch { /* there are none */ } }
