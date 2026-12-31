import type { Origin } from '../store/content.ts';
import { sha256 } from '../store/content.ts';
import type { MailStore, RemoteMessage } from '../store/mailstore.ts';

export type Meta = Omit<RemoteMessage, 'remoteId'>;
export interface Incoming { folderId: number; raw: Uint8Array; meta: Meta; /** raw, already gzipped */ gz?: Uint8Array }

/** Store messages that exist only on this computer. Content goes to disk before the rows that point at it. */
export function saveBatch(store: MailStore, accountId: string, items: Incoming[], skipKnown = true): { added: number[]; known: number } {
  const seen = new Set<string>(), fresh = !skipKnown ? items : items.filter(i => {
    const hash = sha256(i.raw), key = `${i.folderId}:${hash}`;
    if (seen.has(key) || store.db.get('SELECT 1 FROM messages WHERE content_hash=? AND folder_id=?', hash, i.folderId)) return false;
    return seen.add(key);
  });
  if (!fresh.length) return { added: [], known: items.length };
  const folders = new Map([...new Set(fresh.map(i => i.folderId))].map(id => [id, store.folder(id)]));
  const paths = new Map([...folders.keys()].map(id => [id, store.folderPath(id)]));
  const refs = store.content.put(fresh.map(({ raw, gz, folderId, meta }) => {
    const f = folders.get(folderId)!;
    const origin: Origin = { account: accountId, folderId, folder: f.remoteId ?? f.name, path: f.remoteId ? undefined : paths.get(folderId), role: f.role, remoteId: null, received: meta.received, isRead: meta.isRead, flag: meta.flag };
    return { raw, gz, origin };
  }));
  const added = store.db.tx(() => fresh.map((i, n) => store.insert(accountId, i.folderId, { ...i.meta, size: i.raw.length, content: refs[n]! })));
  // The same message in a second folder shares what is stored with the first. Its label has to name both, or a rebuild knows only one.
  const twins = added.filter((id, n) => store.db.get('SELECT 1 FROM messages WHERE content_hash=? AND id<>?', refs[n]!.hash, id));
  if (twins.length) store.relabel(twins);
  return { added, known: items.length - fresh.length };
}
