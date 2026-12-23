import type { SearchObject } from 'imapflow';
import type { FolderRole } from '../../shared/types.ts';
import type { RemoteFolder } from '../store/mailstore.ts';

/** The parts of imapflow's folder listing used here. */
export interface Listed { path: string; name: string; delimiter: string; parentPath: string; flags: Set<string>; specialUse?: string; specialUseSource?: string }
export interface FolderPlan extends RemoteFolder {
  /** False for names that only hold other folders. */
  selectable: boolean;
  /** Set when only part of the server's folder is shown. */
  only?: SearchObject;
}

const ROLES: Record<string, FolderRole> = { '\\inbox': 'inbox', '\\sent': 'sent', '\\drafts': 'drafts', '\\trash': 'trash', '\\junk': 'junk', '\\archive': 'archive' };
/** Names to use when the account has no such folder yet and one has to be made. */
export const NEW_NAMES: Partial<Record<FolderRole, string>> = { sent: 'Sent', drafts: 'Drafts', trash: 'Trash', junk: 'Junk', archive: 'Archive' };
/** Nobody files mail this deep. A server that lists such folders would only make Outlookout spend its time on them. */
const DEEPEST = 50, LONGEST = 1000;
const GMAIL = /^\[(gmail|google ?mail)\]$/i;
/** Archived Gmail with no label is in none of the other folders. This leaves out everything that is, so nothing is stored twice. */
const GMAIL_ARCHIVED: SearchObject = { gmailraw: 'has:nouserlabels -in:inbox -in:sent -in:drafts -in:chats -in:spam -in:trash' };

/** Decide which of the server's folders to show, where, and what each one is for. */
export function planFolders(list: Listed[], opts: { prefix?: string; gmail?: boolean } = {}): FolderPlan[] {
  const home = (opts.prefix ?? '').replace(/[^\p{L}\p{N}\]]$/u, ''), seen = new Map<string, FolderPlan>(), has = (l: Listed, flag: string) => [...l.flags].some(f => f.toLowerCase() === flag);
  // Folders kept under INBOX. or [Gmail]/ by the server's layout belong at the top, as people expect.
  const parentOf = (path: string, delimiter: string) => { const i = delimiter ? path.lastIndexOf(delimiter) : -1, p = i > 0 ? path.slice(0, i) : ''; return !p || p === home || GMAIL.test(p) ? null : p; };
  for (const l of list) {
    if (!l.path || l.path.length > LONGEST || l.delimiter && l.path.split(l.delimiter, DEEPEST + 1).length > DEEPEST || seen.has(l.path) || GMAIL.test(l.path)) continue;
    const parent = parentOf(l.path, l.delimiter), selectable = !has(l, '\\noselect') && !has(l, '\\nonexistent');
    let role = selectable ? ROLES[(l.specialUse ?? '').toLowerCase()] ?? null : null;
    // A name alone isn't enough deep inside someone's own folders: "Clients/Archive" is just a folder.
    if (role && role !== 'inbox' && l.specialUseSource === 'name' && parent !== null && parent.toUpperCase() !== 'INBOX') role = null;
    const plan: FolderPlan = { remoteId: l.path, parentRemoteId: parent, name: role === 'inbox' ? 'Inbox' : l.name || l.path, role, position: seen.size, selectable };
    if (has(l, '\\all')) { if (!opts.gmail) continue; Object.assign(plan, { name: 'Archive', role: 'archive', only: GMAIL_ARCHIVED }); }
    else if (has(l, '\\flagged') || has(l, '\\important')) continue; // the same messages again, picked out from other folders
    seen.set(l.path, plan);
  }
  if (opts.gmail && [...seen.values()].some(p => p.only)) for (const p of seen.values()) if (p.role === 'archive' && !p.only) p.role = null;
  // Some servers list "a/b/c" without ever mentioning "a/b".
  for (const l of list) {
    for (let p = seen.get(l.path); p?.parentRemoteId && !seen.has(p.parentRemoteId);) {
      const path: string = p.parentRemoteId, d = l.delimiter;
      p = { remoteId: path, parentRemoteId: parentOf(path, d), name: path.slice(path.lastIndexOf(d) + 1), role: null, position: seen.size, selectable: false };
      seen.set(path, p);
    }
  }
  return [...seen.values()];
}

const ORDER: (FolderRole | null)[] = ['inbox', 'sent', 'drafts', null, 'archive', 'trash', 'junk'];
/** The order to download in: what people look at first comes first. */
export const importance = (role: FolderRole | null) => ORDER.indexOf(role);
