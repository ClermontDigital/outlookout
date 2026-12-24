import { ownAccounts } from '../../shared/accounts.ts';
import type { Account, Folder, FolderRole } from '../../shared/types.ts';
import { get } from '../lib/store.ts';
import type { MenuItem } from '../lib/ui.tsx';
import { recall, remember, setUi } from './ui-state.ts';

// Outlook's order: the everyday folders first, your own in the middle, the ones you rarely open last.
const FIRST: FolderRole[] = ['inbox', 'drafts', 'sent', 'trash', 'archive'], LAST: FolderRole[] = ['junk', 'outbox'];
const rank = (f: Folder) => f.role && FIRST.includes(f.role) ? FIRST.indexOf(f.role) : f.role && LAST.includes(f.role) ? 100 + LAST.indexOf(f.role) : 50;
export const inOrder = (a: Folder, b: Folder) => rank(a) - rank(b) || a.position - b.position || a.name.localeCompare(b.name, undefined, { numeric: true });

const ICONS: Record<FolderRole, string> = { inbox: 'mail_inbox', drafts: 'drafts', sent: 'send', trash: 'delete', junk: 'mail_prohibited', archive: 'archive', outbox: 'mail_clock' };
export const folderIcon = (f: Folder) => f.role ? ICONS[f.role] : 'folder';
/** Drafts and Outbox show how many are in them; everything else shows how many are unread. */
export const badge = (f: Folder) => f.role === 'drafts' || f.role === 'outbox' ? f.total : f.unread;

/** Accounts with a mailbox of their own, as opposed to the folders kept only on this computer. */
export const isMailbox = (a: Account) => a.kind !== 'local' || !!a.email;

/** What All Inboxes shows and the number on the app's icon counts: the person's own. */
export const isOwnInbox = (f: Folder) => f.role === 'inbox' && ownAccounts(get().accounts).some(a => a.id === f.accountId);
/** Where someone starts: in their own inbox if they have one mailbox, as in Outlook, and in all of them otherwise. The mailboxes they share with others don't count. */
export function home(): number | 'inboxes' { const [mine, more] = get().folders.filter(f => isOwnInbox(f) && get().accounts.some(a => a.id === f.accountId && isMailbox(a))); return mine && !more ? mine.id : 'inboxes'; }

export const folderById = (id: number | 'inboxes' | null) => get().folders.find(f => f.id === id);
export const byRole = (accountId: string, role: FolderRole) => get().folders.find(f => f.accountId === accountId && f.role === role);
/** A folder and everything below it. */
export function below(id: number): Folder[] { const all = new Set([id]); for (const x of all) for (const f of get().folders) if (f.parentId === x) all.add(f.id); return get().folders.filter(f => all.has(f.id)); }
/** Whether a folder is Deleted Items or somewhere below it, so that whatever is deleted from it is gone for good. */
export function inTrash(id: number | 'inboxes' | null | undefined): boolean { let f = folderById(id ?? null); for (let n = 0; f && n < 50; n++) { if (f.role === 'trash') return true; f = folderById(f.parentId); } return false; }
/** A folder somebody has deleted, whether or not it is still in Deleted Items. */
export const isDeleted = (id: number) => { const f = folderById(id); return !f || f.role !== 'trash' && inTrash(id); };
export interface Node { folder: Folder; children: Node[] }
export function tree(folders: Folder[], accountId: string): Node[] {
  const kids = new Map<number | null, Folder[]>();
  const mine = folders.filter(f => f.accountId === accountId), known = new Set(mine.map(f => f.id));
  for (const f of mine) { const p = f.parentId !== null && known.has(f.parentId) ? f.parentId : null; kids.set(p, [...kids.get(p) ?? [], f]); }
  const build = (p: number | null): Node[] => (kids.get(p) ?? []).sort(inOrder).map(folder => ({ folder, children: build(folder.id) }));
  return build(null);
}
export const flat = (nodes: Node[], depth = 0): { folder: Folder; depth: number }[] => nodes.flatMap(n => [{ folder: n.folder, depth }, ...flat(n.children, depth + 1)]);

export const noteRecent = (id: number) => remember('recent-folders', [id, ...recall<number[]>('recent-folders', []).filter(x => x !== id)].slice(0, 6));
/** Folder choices for the Move menu: recent ones, the account's own folders, then the full picker. */
export function moveItems(accountId: string | undefined, from: number | undefined, pick: (id: number) => void, title = 'Move to folder', ok = 'Move'): MenuItem[] {
  const usable = (f: Folder) => f.id !== from && f.role !== 'outbox' && f.role !== 'drafts' && !isDeleted(f.id);
  const recent = recall<number[]>('recent-folders', []).map(folderById).filter((f): f is Folder => !!f && usable(f) && f.accountId === accountId).slice(0, 5);
  const seen = new Set(recent.map(f => f.id));
  const mine = accountId ? tree(get().folders, accountId).map(n => n.folder).filter(f => usable(f) && !seen.has(f.id)).slice(0, 14) : [];
  const item = (f: Folder): MenuItem => ({ label: f.name, icon: folderIcon(f), run: () => { noteRecent(f.id); pick(f.id); } });
  return [...recent.map(item), ...(recent.length && mine.length ? ['separator' as const] : []), ...mine.map(item), ...(recent.length || mine.length ? ['separator' as const] : []),
    { label: 'Other folder…', icon: 'folder_arrow_right', shortcut: undefined, run: () => setUi({ picker: { title, ok, accountId, pick: id => { noteRecent(id); pick(id); } } }) }];
}
