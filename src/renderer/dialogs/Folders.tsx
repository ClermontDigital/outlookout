import { useMemo, useRef, useState } from 'react';
import type { Folder } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, toast, useStore } from '../lib/store.ts';
import { Button, Field } from '../lib/ui.tsx';
import { accountLabel } from './Accounts.tsx';
import { Dialog } from './Frame.tsx';
import { plural } from '../mail/format.ts';

const ICONS: Record<string, string> = { inbox: 'mail_inbox', drafts: 'drafts', sent: 'send', trash: 'delete', junk: 'mail_prohibited', archive: 'archive', outbox: 'arrow_exit' };
export const folderIcon = (f: Folder) => ICONS[f.role ?? ''] ?? 'folder';
type Node = { folder: Folder; depth: number; path: string };

/** Every folder of an account in the order the folder list shows, with its depth. */
export function flatten(folders: Folder[], accountId: string): Node[] {
  const kids = (parent: number | null, depth: number, path: string): Node[] => folders.filter(f => f.accountId === accountId && f.parentId === parent).sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
    .flatMap(f => { const p = path ? `${path} / ${f.name}` : f.name; return [{ folder: f, depth, path: p }, ...kids(f.id, depth + 1, p)]; });
  return kids(null, 0, '');
}

/** Searchable list of folders. Arrow keys work from the search box. */
export function FolderPicker({ value, onChange, onChoose, accountId, exclude = [], top }: { value: number | null; onChange: (id: number) => void; onChoose?: () => void; accountId?: string; exclude?: number[]; /** A first choice with the number 0, for no folder at all. */ top?: string }) {
  const folders = useStore(s => s.folders), accounts = useStore(s => s.accounts);
  const [q, setQ] = useState('');
  const list = useRef<HTMLUListElement>(null);
  const groups = useMemo(() => accounts.filter(a => !accountId || a.id === accountId).map(a => ({ account: a, nodes: [...(top ? [{ folder: { id: 0, accountId: a.id, parentId: null, name: top, role: null, total: 0, unread: 0, favorite: false, position: 0 }, depth: 0, path: top }] : []), ...flatten(folders, a.id)].filter(n => n.folder.role !== 'outbox' && (!q || n.path.toLowerCase().includes(q.toLowerCase()))) })).filter(g => g.nodes.length), [folders, accounts, accountId, q, top]);
  const all = groups.flatMap(g => g.nodes).filter(n => !exclude.includes(n.folder.id));
  const step = (d: number) => { const i = all.findIndex(n => n.folder.id === value), n = all[Math.max(0, Math.min(all.length - 1, i < 0 ? 0 : i + d))]; if (n) { onChange(n.folder.id); list.current?.querySelector(`[data-id="${n.folder.id}"]`)?.scrollIntoView({ block: 'nearest' }); } };
  return <div className="picker" onKeyDown={e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); step(e.key === 'ArrowDown' ? 1 : -1); }
    else if (e.key === 'Enter' && value !== null) { e.preventDefault(); onChoose?.(); }
  }}>
    <input type="search" autoFocus placeholder="Search folders" aria-label="Search folders" value={q} role="combobox" aria-expanded="true" aria-controls="folder-list" aria-activedescendant={value !== null ? `pick-${value}` : undefined}
      onChange={e => { setQ(e.target.value); const s = e.target.value.toLowerCase(), hit = accounts.flatMap(a => flatten(folders, a.id)).find(n => (!accountId || n.folder.accountId === accountId) && n.folder.role !== 'outbox' && !exclude.includes(n.folder.id) && n.folder.name.toLowerCase().includes(s)); if (s && hit) onChange(hit.folder.id); }} />
    <ul ref={list} id="folder-list" role="listbox" aria-label="Folders" className="pick-list">
      {groups.map(g => <li key={g.account.id} role="presentation">
        <div className="pick-head">{accountLabel(g.account)}</div>
        <ul role="group" aria-label={g.account.email}>{g.nodes.map(({ folder: f, depth, path }) => <li key={f.id} id={`pick-${f.id}`} data-id={f.id} role="option" aria-selected={f.id === value} aria-disabled={exclude.includes(f.id)} title={path} style={{ paddingLeft: 10 + (q ? 0 : depth * 18) }}
          onClick={() => { if (!exclude.includes(f.id)) onChange(f.id); }} onDoubleClick={() => { if (!exclude.includes(f.id)) onChoose?.(); }}><Icon name={folderIcon(f)} size={18} />{q ? path : f.name}</li>)}</ul>
      </li>)}
      {!groups.length && <li className="pick-none">No folder matches “{q}”.</li>}
    </ul>
  </div>;
}

export function MoveTo({ ids, onClose }: { ids: number[]; onClose: () => void }) {
  const [to, setTo] = useState<number | null>(null);
  const folders = useStore(s => s.folders);
  const move = async () => {
    if (to === null) return;
    onClose();
    if (await attempt(call('messages.move', ids, to).then(() => true))) toast(`${plural(ids.length, 'message')} moved to ${folders.find(f => f.id === to)?.name}.`, { action: { label: 'Undo', run: () => void attempt(call('messages.undo')) } });
  };
  return <Dialog title={ids.length === 1 ? 'Move message' : `Move ${plural(ids.length, 'message')}`} width={440} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button primary disabled={to === null} onClick={() => void move()}>Move</Button></>}>
    <FolderPicker value={to} onChange={setTo} onChoose={() => void move()} />
  </Dialog>;
}

function NameForm({ title, label, ok, start, onSave, onClose, hint }: { title: string; label: string; ok: string; start: string; hint?: string; onSave: (name: string) => Promise<unknown>; onClose: () => void }) {
  const [name, setName] = useState(start), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const save = async () => {
    if (!name.trim()) { setError('Type a name for the folder.'); return; }
    if (name.trim() === start) { onClose(); return; }
    setBusy(true);
    try { await onSave(name.trim()); onClose(); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return <Dialog title={title} width={420} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button primary type="submit" form="folder-name" disabled={busy}>{ok}</Button></>}>
    <form id="folder-name" onSubmit={e => { e.preventDefault(); void save(); }}><Field label={label} error={error} hint={hint}><input autoFocus value={name} maxLength={200} onFocus={e => e.target.select()} onChange={e => { setName(e.target.value); setError(''); }} /></Field></form>
  </Dialog>;
}
export function NewFolder({ accountId, parentId = null, onClose }: { accountId: string; parentId?: number | null; onClose: () => void }) {
  const parent = useStore(s => s.folders).find(f => f.id === parentId);
  return <NameForm title="New folder" label="Name" ok="Create" start="" hint={parent ? `It will be created inside ${parent.name}.` : undefined} onSave={n => call('folders.create', accountId, parentId, n)} onClose={onClose} />;
}
export function RenameFolder({ id, onClose }: { id: number; onClose: () => void }) {
  const folder = useStore(s => s.folders).find(f => f.id === id);
  return <NameForm title="Rename folder" label="New name" ok="Rename" start={folder?.name ?? ''} onSave={n => call('folders.rename', id, n)} onClose={onClose} />;
}
