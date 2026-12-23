import type { Origin } from '../store/content.ts';
import { sha256 } from '../store/content.ts';
import type { MailStore, RemoteMessage } from '../store/mailstore.ts';

export type Meta = Omit<RemoteMessage, 'remoteId'>;
export interface Incoming { folderId: number; raw: Uint8Array; meta: Meta }

/** Store messages that exist only on this computer. Content goes to disk before the rows that point at it. */
export function saveBatch(store: MailStore, accountId: string, items: Incoming[], skipKnown = true): { added: number[]; known: number } {
  const seen = new Set<string>(), fresh = !skipKnown ? items : items.filter(i => {
    const hash = sha256(i.raw), key = `${i.folderId}:${hash}`;
    if (seen.has(key) || store.db.get('SELECT 1 FROM messages WHERE content_hash=? AND folder_id=?', hash, i.folderId)) return false;
    return seen.add(key);
  });
  if (!fresh.length) return { added: [], known: items.length };
  const folders = new Map([...new Set(fresh.map(i => i.folderId))].map(id => [id, store.folder(id)]));
  const refs = store.content.put(fresh.map(({ raw, folderId, meta }) => {
    const f = folders.get(folderId)!;
    const origin: Origin = { account: accountId, folder: f.remoteId ?? f.name, role: f.role, remoteId: null, received: meta.received, isRead: meta.isRead, flag: meta.flag };
    return { raw, origin };
  }));
  const added = store.db.tx(() => fresh.map((i, n) => store.insert(accountId, i.folderId, { ...i.meta, size: i.raw.length, content: refs[n]! })));
  return { added, known: items.length - fresh.length };
}
