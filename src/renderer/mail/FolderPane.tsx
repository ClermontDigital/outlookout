import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { accountName, isShared, opensShared, ownAccounts } from '../../shared/accounts.ts';
import type { Account, Folder } from '../../shared/types.ts';
import { call, isMac } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, openDialog, saveSettings, toast, useStore } from '../lib/store.ts';
import { focusAfter, openMenu, type MenuItem } from '../lib/ui.tsx';
import * as act from './actions.ts';
import { badge, below, folderIcon, inTrash, isMailbox, tree, type Node } from './folders.ts';
import { count } from './format.ts';
import { openFolder } from './list.ts';
import { openReplies } from './replies.ts';
import { canEmpty, deleteFolder, emptyFolder, markAllRead, moveFolder, newFolder, putFolder, renameFolder } from './tabs.ts';
import { getUi, recall, remember, setUi, useUi } from './ui-state.ts';

const FOLDER = 'application/x-outlookout-folder';
/** One visible line of the tree. */
type Line = { key: string; depth: number; label: string; icon?: string; open?: boolean; count?: number; folder?: Folder; account?: Account; all?: boolean; naming?: 'new' | 'rename' | 'mailbox' };

export function FolderPane() {
  const accounts = useStore(s => s.accounts), folders = useStore(s => s.folders), current = useStore(s => s.query.folder), searching = useStore(s => !!s.query.search);
  const naming = useUi(u => u.naming);
  const [closed, setClosed] = useState(() => new Set(recall<string[]>('closed-folders', [])));
  const [focus, setFocus] = useState<string | null>(null), [over, setOver] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const dragged = useRef<Folder | null>(null), box = useRef<HTMLDivElement>(null), timers = useRef({ open: 0, go: 0, type: 0, typed: '' });
  const toggle = (key: string, open?: boolean) => setClosed(c => { const n = new Set(c); if (open ?? n.has(key)) n.delete(key); else n.add(key); remember('closed-folders', [...n]); return n; });

  const lines = useMemo(() => {
    const out: Line[] = [], open = (k: string) => !closed.has(k);
    const favs = folders.filter(f => f.favorite), real = accounts.filter(isMailbox), own = ownAccounts(real);
    const inboxes = folders.filter(f => f.role === 'inbox' && own.some(a => a.id === f.accountId));
    if (favs.length || own.length > 1) {
      out.push({ key: 'favs', depth: 0, label: 'Favorites', open: open('favs') });
      if (open('favs')) {
        if (own.length > 1) out.push({ key: 'all', depth: 1, label: 'All Inboxes', icon: 'mail_multiple', all: true, count: inboxes.reduce((n, f) => n + f.unread, 0) });
        for (const f of favs) { const a = accounts.find(x => x.id === f.accountId); out.push({ key: `fav:${f.id}`, depth: 1, label: real.length > 1 && f.role && a ? `${f.name} – ${accountName(a)}` : f.name, icon: folderIcon(f), folder: f, count: badge(f) }); }
      }
    }
    for (const a of [...accounts].sort((x, y) => x.position - y.position)) {
      const key = `acc:${a.id}`;
      out.push({ key, depth: 0, label: accountName(a), open: open(key), account: a, naming: naming?.kind === 'mailbox' && naming.id === a.id ? 'mailbox' : undefined });
      if (!open(key)) continue;
      const add = (nodes: Node[], depth: number) => { for (const { folder: f, children } of nodes) {
        const k = `f:${f.id}`, adding = naming?.kind === 'new' && naming.parentId === f.id;
        out.push({ key: k, depth, label: f.name, icon: folderIcon(f), folder: f, count: badge(f), open: children.length || adding ? open(k) || adding : undefined, naming: naming?.kind === 'rename' && naming.id === f.id ? 'rename' : undefined });
        if (adding) out.push({ key: 'new', depth: depth + 1, label: '', icon: 'folder', naming: 'new' });
        if (open(k) || adding) add(children, depth + 1);
      } };
      add(tree(folders, a.id), 1);
      if (naming?.kind === 'new' && naming.accountId === a.id && naming.parentId === null) out.push({ key: 'new', depth: 1, label: '', icon: 'folder', naming: 'new' });
    }
    return out;
  }, [accounts, folders, closed, naming]);

  const isCurrent = (l: Line) => l.all ? current === 'inboxes' : !!l.folder && l.folder.id === current;
  // A favourite and its folder are the same place; highlight the one that was clicked.
  const active = (lines.find(l => l.key === chosen && isCurrent(l)) ?? lines.find(l => isCurrent(l) && !l.key.startsWith('fav')) ?? lines.find(isCurrent))?.key;
  const tabStop = lines.some(l => l.key === focus) ? focus : active ?? lines[0]?.key;
  // A folder that was opened from somewhere else, such as a mailbox that is new here, can be further down.
  useEffect(() => { if (active) box.current?.querySelector(`[data-key="${active}"]`)?.scrollIntoView({ block: 'nearest' }); }, [active]);

  const go = (l: Line) => {
    clearTimeout(timers.current.go); setChosen(l.key);
    if (isCurrent(l) && !searching) return;
    if (l.all) openFolder('inboxes'); else if (l.folder) openFolder(l.folder.id);
  };
  const focusLine = (l?: Line, follow = true) => {
    if (!l) return;
    focusAfter(() => setFocus(l.key), () => box.current?.querySelector<HTMLElement>(`[data-key="${l.key}"]`));
    // The list follows the arrow keys, once they pause.
    clearTimeout(timers.current.go);
    if (follow && (l.folder || l.all)) timers.current.go = window.setTimeout(() => go(l), 180);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = lines.findIndex(l => l.key === tabStop), l = lines[i]; if (!l || l.naming || (e.target as HTMLElement).tagName === 'INPUT') return;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey, k = e.key;
    if (!plain) return;
    if (k === 'ArrowDown') focusLine(lines[i + 1]); else if (k === 'ArrowUp') focusLine(lines[i - 1]);
    else if (k === 'Home') focusLine(lines[0]); else if (k === 'End') focusLine(lines.at(-1));
    else if (k === 'ArrowRight') { if (l.open === false) toggle(l.key, true); else if (l.open) focusLine(lines[i + 1]); }
    else if (k === 'ArrowLeft') { if (l.open) toggle(l.key, false); else focusLine(lines.slice(0, i).findLast(p => p.depth < l.depth)); }
    else if (k === 'Enter' || k === ' ') { if (l.folder || l.all) go(l); else toggle(l.key); }
    else if (k === 'F2' && l.folder && !l.folder.role) renameFolder(l.folder.id); else if (k === 'F2' && isShared(l.account)) setUi({ naming: { kind: 'mailbox', id: l.account!.id } });
    else if (k === 'Delete') { if (l.folder) void deleteFolder(l.folder.id); /* and never the message in the list */ }
    else if (k === 'Backspace') { /* must not archive the message in the list */ }
    else if (k.length === 1) {
      const t = timers.current; clearTimeout(t.type); t.typed += k.toLowerCase(); t.type = window.setTimeout(() => { t.typed = ''; }, 700);
      const from = t.typed.length === 1 ? i + 1 : i; focusLine([...lines.slice(from), ...lines.slice(0, from)].find(x => x.label.toLowerCase().startsWith(t.typed)));
    } else return;
    e.preventDefault(); e.stopPropagation();
  };

  const menu = (l: Line): MenuItem[] => {
    const f = l.folder, a = l.account;
    if (a) return [{ label: 'New folder…', icon: 'folder_add', run: () => newFolder(a.id, null) }, ...(isMailbox(a) ? [{ label: 'Automatic replies…', icon: 'mail_arrow_double_back', run: () => openReplies(a) }] : []), ...(a.kind === 'local' ? [] : ['separator' as const, { label: 'Send/receive this account', icon: 'arrow_sync', run: () => void attempt(call('sync.now', a.id)) }, { label: 'Account settings…', icon: 'settings', run: () => openDialog('options', { page: 'accounts', accountId: a.id }) }]),
      ...(isShared(a) ? ['separator' as const, { label: 'Rename', icon: 'edit', shortcut: 'F2', run: () => setUi({ naming: { kind: 'mailbox', id: a.id } }) }, { label: 'Close this mailbox…', icon: 'dismiss', run: () => void import('../dialogs/Accounts.tsx').then(m => m.removeAccount(a)) }] : []),
      ...(opensShared(a) ? ['separator' as const, { label: 'Open shared mailbox…', icon: 'people_team', run: () => openDialog('shared-mailbox', { accountId: a.id }) }] : [])];
    if (!f) return [];
    return [
      { label: 'New folder…', icon: 'folder_add', run: () => { toggle(`f:${f.id}`, true); newFolder(f.accountId, f.id); } },
      { label: 'Rename folder', icon: 'edit', shortcut: 'F2', disabled: !!f.role, run: () => { setClosed(c => { const n = new Set(c); n.delete(`acc:${f.accountId}`); return n; }); renameFolder(f.id); } },
      { label: 'Move folder…', icon: 'folder_arrow_right', disabled: !!f.role, run: () => moveFolder(f.id) },
      { label: 'Delete folder', icon: 'delete', disabled: !!f.role, danger: true, run: () => void deleteFolder(f.id) }, 'separator',
      { label: 'Mark all as read', icon: 'mail_all_read', disabled: !f.unread, run: () => markAllRead(f.id) },
      { label: 'Empty folder', icon: 'broom', disabled: !canEmpty(f), run: () => void emptyFolder(f.id) }, 'separator',
      { label: f.favorite ? 'Remove from Favorites' : 'Add to Favorites', icon: f.favorite ? 'star_off' : 'star', run: () => void attempt(call('folders.favorite', f.id, !f.favorite)) }];
  };
  const droppable = (l: Line, e: React.DragEvent) => {
    if (e.dataTransfer.types.includes('application/x-outlookout-messages')) return !!l.folder && l.folder.role !== 'outbox' && l.folder.id !== current;
    // A folder goes into another one, or on an account's name to be in none.
    const f = dragged.current; if (!f || !e.dataTransfer.types.includes(FOLDER)) return false;
    return l.account ? l.account.id !== f.accountId || f.parentId !== null : !!l.folder && l.folder.role !== 'outbox' && l.folder.id !== f.parentId && !below(f.id).some(x => x.id === l.folder!.id);
  };
  /** Ctrl, or Option on a Mac, as everywhere else. A folder is always moved. */
  const copying = (e: React.DragEvent) => !e.dataTransfer.types.includes(FOLDER) && (isMac ? e.altKey : e.ctrlKey);
  const drop = (l: Line, e: React.DragEvent) => {
    e.preventDefault(); setOver(null); clearTimeout(timers.current.open);
    if (e.dataTransfer.types.includes(FOLDER)) {
      const f = dragged.current; if (!f) return;
      if ((l.account?.id ?? l.folder?.accountId) !== f.accountId) toast('A folder can only be moved within its own account. Make a folder in the other account and move the mail there instead.', { error: true });
      else void putFolder(f.id, l.folder?.id ?? null);
      return;
    }
    const ids = JSON.parse(e.dataTransfer.getData('application/x-outlookout-messages') || '[]') as number[], s = act.selected();
    const t = s.ids.length === ids.length && s.ids[0] === ids[0] ? s : { ids, rows: [] };
    if (copying(e)) void act.copy(t, l.folder!.id); else if (l.folder!.role === 'trash' && !inTrash(t.rows[0]?.folderId ?? current)) void act.remove(t); else void act.move(t, l.folder!.id);
  };

  return <nav className="mw-folder-pane" aria-label="Folders">
    <div className="mw-folder-head"><button type="button" className="icon-btn" aria-label="Collapse the folder pane" title="Collapse the folder pane" onClick={() => void saveSettings({ folderPaneOpen: false })}><Icon name="chevron_left" size={14} /></button></div>
    <div className="mw-folder-tree" role="tree" aria-label="Mail folders" ref={box} data-pane="folders" onKeyDown={onKeyDown}>
      {lines.map(l => l.naming ? <NameBox key={l.key} line={l} /> :
        <div key={l.key} data-key={l.key} role="treeitem" aria-level={l.depth + 1} aria-expanded={l.open} aria-selected={l.key === active} tabIndex={l.key === tabStop ? 0 : -1}
          aria-label={l.count ? `${l.label}, ${count(l.count)} ${l.folder && (l.folder.role === 'drafts' || l.folder.role === 'outbox') ? 'items' : 'unread'}` : l.label} title={l.account ? `${l.label}${isShared(l.account) ? `\n${l.account.email}` : ''}${l.account.status.message ? `\n${l.account.status.message}` : ''}` : undefined}
          className={`mw-line${l.depth === 0 ? ' mw-top' : ''}${l.count ? ' mw-has-unread' : ''}${over === l.key ? ' mw-over' : ''}`} style={{ paddingLeft: l.depth === 0 ? 4 : 4 + l.depth * 14 }}
          draggable={!!l.folder && !l.folder.role} onDragStart={e => { dragged.current = l.folder!; e.dataTransfer.setData(FOLDER, String(l.folder!.id)); e.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => { dragged.current = null; setOver(null); }}
          onMouseMove={l.account ? undefined : e => { const n = e.currentTarget.querySelector<HTMLElement>('.mw-name'); e.currentTarget.title = n && n.scrollWidth > n.clientWidth ? l.label : ''; }}
          onFocus={() => setFocus(l.key)} onClick={() => { if (l.folder || l.all) go(l); else toggle(l.key); }}
          onContextMenu={e => { e.preventDefault(); const m = menu(l); if (m.length) openMenu({ x: e.clientX, y: e.clientY }, m); }}
          onDragOver={e => { if (droppable(l, e)) { e.preventDefault(); e.dataTransfer.dropEffect = copying(e) ? 'copy' : 'move'; } if (over !== l.key) { setOver(droppable(l, e) ? l.key : null); clearTimeout(timers.current.open); if (l.open === false) timers.current.open = window.setTimeout(() => toggle(l.key, true), 700); } }}
          onDragLeave={() => { setOver(o => o === l.key ? null : o); clearTimeout(timers.current.open); }} onDrop={e => { if (droppable(l, e)) drop(l, e); }}>
          <span className="mw-twist" onClick={e => { if (l.open === undefined) return; e.stopPropagation(); toggle(l.key); }}>{l.open !== undefined && <Icon name="chevron_right" size={12} />}</span>
          {l.icon && <Icon name={l.icon} size={18} filled={l.key === active} />}
          <span className="mw-name">{l.label}</span>{l.account && (l.account.status.state === 'auth' || l.account.status.state === 'error' && isShared(l.account)) && <Icon name="warning" size={14} className="mw-warn" />}
          {l.count ? <span className="mw-unread-count mw-num">{count(l.count)}</span> : null}
        </div>)}
      {!accounts.length && <Fragment><p className="mw-hint">No accounts yet.</p><button type="button" className="btn" onClick={() => openDialog('add-account', { firstRun: true })}>Add account</button></Fragment>}
    </div>
  </nav>;
}

/** Type a name in place. Enter saves, Escape cancels, and clicking away saves too. */
function NameBox({ line }: { line: Line }) {
  const [name, setName] = useState(line.label), ref = useRef<HTMLInputElement>(null), done = useRef(false);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); ref.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const finish = async (save: boolean) => {
    if (done.current) return; done.current = true;
    const n = name.trim(), was = getUi().naming;
    setUi({ naming: null });
    if (!save || !n || n === line.label) return;
    if (was?.kind === 'mailbox') await attempt(call('accounts.update', was.id, { name: n }));
    else if (was?.kind === 'rename') await attempt(call('folders.rename', was.id, n));
    else if (was) await attempt(call('folders.create', was.accountId, was.parentId, n));
  };
  return <div className="mw-line mw-naming" style={{ paddingLeft: 4 + line.depth * 14 }}><span className="mw-twist" />{line.icon && <Icon name={line.icon} size={18} />}
    <input ref={ref} value={name} aria-label={{ new: 'New folder name', rename: 'Folder name', mailbox: 'Mailbox name' }[line.naming!]} maxLength={200} onChange={e => setName(e.target.value)} onBlur={() => void finish(true)}
      onKeyDown={e => {
        e.stopPropagation(); if (e.key !== 'Enter' && e.key !== 'Escape') return;
        const tree = e.currentTarget.closest('[role=tree]');
        focusAfter(() => void finish(e.key === 'Enter'), () => tree?.querySelector<HTMLElement>('[tabindex="0"]'));
      }} /></div>;
}
