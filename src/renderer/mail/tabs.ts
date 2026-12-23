import { useMemo } from 'react';
import { accountName, ownAccounts } from '../../shared/accounts.ts';
import type { Folder, MessageFilter, Settings } from '../../shared/types.ts';
import { SKINS, TEXT_SIZES, THEMES } from '../../shared/themes.ts';
import { call, command, shortcut } from '../lib/api.ts';
import { attempt, get, openDialog, saveSettings, set, toast, useStore, type Module } from '../lib/store.ts';
import type { MenuItem } from '../lib/ui.tsx';
import { offerUndo } from '../lib/undo.ts';
import * as act from './actions.ts';
import { below, folderById, inTrash, isMailbox } from './folders.ts';
import { plural } from './format.ts';
import { setQuery, useMailList } from './list.ts';
import type { RibbonGroup, RibbonItem, RibbonTab } from './ribbon-types.ts';
import { setUi } from './ui-state.ts';

const key = (label: string, keys: string) => `${label} (${shortcut(keys)})`;

/** The buttons that act on messages. The main window and a message's own window share them. */
export function messageGroups(t: act.Target, own = false): Record<'delete' | 'respond' | 'move' | 'tags', RibbonGroup> {
  const none = !t.ids.length, one = t.one !== undefined, unread = act.anyUnread(t), size = 'large' as const;
  return {
    delete: { label: 'Delete', items: [
      { id: 'delete', label: 'Delete', icon: 'delete', size, disabled: none, tip: key('Delete', 'Ctrl+D'), run: () => void act.remove(t) },
      { id: 'archive', label: 'Archive', icon: 'archive', size, tone: 'green', disabled: none, tip: 'Move to your Archive folder', run: () => void act.archive(t) },
      { id: 'junk', label: 'Junk', icon: 'mail_prohibited', disabled: none, menu: () => act.junkItems(t) },
      ...(own ? [] : [{ id: 'undo', label: 'Undo', icon: 'arrow_undo', disabled: !get().undo, tip: key(act.undoName(get().undo), 'Ctrl+Z'), run: () => void act.undo() }])] },
    respond: { label: 'Respond', items: [
      { id: 'reply', label: 'Reply', icon: 'arrow_reply', size, tone: 'purple', disabled: !one, tip: key('Reply', 'Ctrl+R'), run: () => act.compose('reply', t) },
      { id: 'reply-all', label: 'Reply All', icon: 'arrow_reply_all', size, tone: 'purple', disabled: !one, tip: key('Reply All', 'Ctrl+Shift+R'), run: () => act.compose('replyAll', t) },
      { id: 'forward', label: 'Forward', icon: 'arrow_forward', size, tone: 'blue', disabled: none, tip: key(one || none ? 'Forward' : 'Forward as attachments', 'Ctrl+F'), run: () => act.compose('forward', t) }] },
    move: { label: 'Move', items: [
      { id: 'move', label: 'Move', icon: 'folder_arrow_right', size, tone: 'blue', disabled: none, tip: key('Move to a folder', 'Ctrl+Shift+V'), menu: () => act.moveMenu(t) },
      { id: 'rules', label: 'Rules', icon: 'mail_settings', size, menu: () => act.ruleItems(t) }] },
    tags: { label: 'Tags', items: [
      { id: 'unread', label: unread ? 'Mark Read' : 'Mark Unread', icon: unread ? 'mail_read' : 'mail_unread', disabled: none, tip: unread ? 'Mark as read' : 'Mark as unread', run: () => act.setRead(t, unread) },
      { id: 'categorize', label: 'Categorize', icon: 'tag', tone: 'orange', disabled: none, menu: () => act.categoryItems(t) },
      { id: 'follow-up', label: 'Follow Up', icon: 'flag', tone: 'red', disabled: none, menu: () => act.flagItems(t) }] },
  };
}

export const FILTERS: { id: MessageFilter; label: string; icon: string }[] = [
  { id: 'all', label: 'All messages', icon: 'mail' }, { id: 'unread', label: 'Unread', icon: 'mail_unread' }, { id: 'flagged', label: 'Flagged', icon: 'flag' },
  { id: 'attachments', label: 'Has attachments', icon: 'attach' }, { id: 'important', label: 'Important', icon: 'important' }];
export const filterItems = (): MenuItem[] => FILTERS.map(f => ({ label: f.label, icon: f.icon, checked: get().query.filter === f.id || undefined, run: () => setQuery({ filter: f.id }) }));

const save = (s: Partial<Settings>) => void saveSettings(s);
/** While the engine is still putting conversations together. */
export const ONE_BY_ONE = "Until that's done, each message has its own row.";
const TOGETHER = `Conversations are being put together. ${ONE_BY_ONE}`;
/** The tick for one row for each conversation. That goes by date, so choosing it sorts by date, as in Outlook. */
export function conversations() {
  const { query: q, settings: { conversations: on }, grouping: { ready } } = get(), dated = q.sort === 'date', search = !!q.search;
  return { label: 'Show as Conversations', icon: 'mail_multiple', active: on && (dated || search), disabled: search,
    tip: search ? 'Search results are always shown one by one' : dated && on && !ready ? TOGETHER : dated ? 'Show messages that belong together as one, wherever they are in the list' : 'Conversations are for mail that is sorted by date. This sorts it by date.',
    run: () => { if (!dated) setQuery({ sort: 'date', desc: true }); save({ conversations: !dated || !on });
      // A small mailbox is done before anyone could read this.
      if (!dated || !on) setTimeout(() => { const s = get(); if (s.settings.conversations && !s.grouping.ready) toast(TOGETHER); }, 1000); } };
}
const choice = <K extends keyof Settings>(k: K, options: [Settings[K], string, string?][]): MenuItem[] =>
  options.map(([v, label, swatch]) => ({ label, swatch, checked: get().settings[k] === v, run: () => void saveSettings({ [k]: v }) }));
export const themeItems = (): MenuItem[] => [...choice('theme', [...THEMES, ...get().settings.customThemes].map(t => [t.id, t.name, t.colors.titleBg])), 'separator', { label: 'More appearance options…', icon: 'paint_brush', run: () => openDialog('options', { page: 'appearance' }) }];

export function useMailTabs(): RibbonTab[] {
  const list = useMailList(), selection = useStore(s => s.selection), folders = useStore(s => s.folders), categories = useStore(s => s.categories), settings = useStore(s => s.settings), query = useStore(s => s.query), accounts = useStore(s => s.accounts), last = useStore(s => s.undo), together = useStore(s => s.grouping.ready);
  const t = act.selected(), state = t.rows.slice(0, 400).map(r => { const c = r.conversation; return c ? JSON.stringify(c) : `${r.id}${r.isRead ? 1 : 0}${r.flag}${r.categories.length}`; }).join();
  // Rebuilt only when something a button shows has changed, not on every scroll.
  return useMemo(() => {
    const g = messageGroups(t), f = folderById(query.folder), size = 'large' as const;
    const newItems = (): MenuItem[] => [
      { label: 'Email message', icon: 'mail', shortcut: shortcut('Ctrl+N'), run: () => act.compose('new') }, 'separator',
      { label: 'Appointment', icon: 'calendar_add', shortcut: shortcut('Ctrl+Shift+A'), run: () => createIn('calendar') },
      { label: 'Contact', icon: 'person_add', shortcut: shortcut('Ctrl+Shift+C'), run: () => createIn('people') },
      { label: 'Task', icon: 'task_list_ltr', shortcut: shortcut('Ctrl+Shift+K'), run: () => createIn('tasks') }];
    const pane: RibbonItem = { id: 'pane', label: 'Reading Pane', icon: settings.readingPane === 'bottom' ? 'panel_bottom' : 'panel_right', size, tone: 'blue', menu: () => choice('readingPane', [['right', 'Right'], ['bottom', 'Bottom'], ['off', 'Off']]) };
    return [
      { id: 'home', label: 'Home', groups: [
        { label: 'New', items: [{ id: 'new', label: 'New Email', icon: 'mail_add', size, tone: 'blue', tip: key('New Email', 'Ctrl+N'), run: () => act.compose('new') }, { id: 'new-items', label: 'New Items', icon: 'add', size, menu: newItems }] },
        g.delete, g.respond, g.move, g.tags,
        { label: 'Find', items: [{ id: 'filter', label: 'Filter Email', icon: 'filter', active: query.filter !== 'all' || undefined, menu: filterItems }, { id: 'address-book', label: 'Address Book', icon: 'book_contacts', tip: 'Address Book: look up your contacts and the people in your organisation', run: () => openDialog('recipients') }, { id: 'search', label: 'Search', icon: 'search', tip: key('Search', 'Ctrl+E'), run: () => command('search') }] }] },
      { id: 'send', label: 'Send / Receive', groups: [
        { label: 'Send & Receive', items: [{ id: 'sync', label: 'Send/Receive All Folders', icon: 'arrow_sync', size, tone: 'blue', tip: 'Send/Receive All Folders (F9)', run: act.sync },
          ...(accounts.filter(a => a.kind !== 'local').length > 1 ? [{ id: 'sync-one', label: 'One Account', icon: 'mail_inbox', size, menu: () => accounts.filter(a => a.kind !== 'local').map(a => ({ label: accountName(a), icon: 'arrow_sync', run: () => void attempt(call('sync.now', a.id)) })) } satisfies RibbonItem] : [])] },
        { label: 'Accounts', items: [{ id: 'add-account', label: 'Add Account', icon: 'person_add', size, tone: 'green', run: () => openDialog('add-account') }, { id: 'health', label: 'Mailbox Health', icon: 'heart_pulse', size, tone: 'red', run: () => openDialog('health') }] }] },
      { id: 'folder', label: 'Folder', groups: [
        { label: 'New', items: [{ id: 'new-folder', label: 'New Folder', icon: 'folder_add', size, tone: 'orange', disabled: !accounts.length, run: () => newFolder(f?.accountId, f?.id ?? null) }] },
        { label: 'Actions', items: [{ id: 'rename-folder', label: 'Rename Folder', icon: 'edit', size, disabled: !f || !!f.role, run: () => renameFolder(f!.id) },
          { id: 'move-folder', label: 'Move Folder', icon: 'folder_arrow_right', size, tone: 'blue', disabled: !f || !!f.role, run: () => moveFolder(f!.id) },
          { id: 'delete-folder', label: 'Delete Folder', icon: 'delete', size, disabled: !f || !!f.role, run: () => void deleteFolder(f!.id) }] },
        { label: 'Clean Up', items: [{ id: 'mark-all', label: 'Mark All as Read', icon: 'mail_all_read', size, tone: 'blue', disabled: !f?.unread, run: () => markAllRead(f!.id) },
          { id: 'empty', label: 'Empty Folder', icon: 'broom', size, disabled: !f || !canEmpty(f), run: () => void emptyFolder(f!.id) }] },
        { label: 'Favorites', items: [{ id: 'favorite', label: f?.favorite ? 'Remove from Favorites' : 'Add to Favorites', icon: f?.favorite ? 'star_off' : 'star', size, tone: 'orange', disabled: !f, run: () => void attempt(call('folders.favorite', f!.id, !f!.favorite)) }] }] },
      { id: 'view', label: 'View', groups: [
        { label: 'Layout', items: [pane, { id: 'folder-pane', label: 'Folder Pane', icon: 'panel_left', size, tone: 'blue', active: settings.folderPaneOpen, run: () => void saveSettings({ folderPaneOpen: !get().settings.folderPaneOpen }) },
          { id: 'density', label: 'Spacing', icon: 'text_density', size, menu: () => choice('density', [['compact', 'Compact'], ['normal', 'Normal'], ['roomy', 'Roomy']]) },
          { id: 'text-size', label: 'Text Size', icon: 'text_font_size', size, menu: () => choice('textSize', TEXT_SIZES.map(n => [n, n === 100 ? '100% (normal)' : `${n}%`])) }] },
        { label: 'Messages', items: [{ id: 'conversations', ...conversations() },
          { id: 'conversation-settings', label: 'Conversation Settings', icon: 'options', disabled: !settings.conversations, menu: () => [{ label: 'Show messages from other folders', checked: get().settings.conversationsElsewhere, run: () => save({ conversationsElsewhere: !get().settings.conversationsElsewhere }) }] }] },
        { label: 'Arrangement', items: [{ id: 'expand', label: 'Expand All Groups', icon: 'chevron_down', disabled: query.sort === 'size', run: () => list.toggleAllGroups(true) }, { id: 'collapse', label: 'Collapse All Groups', icon: 'chevron_right', disabled: query.sort === 'size', run: () => list.toggleAllGroups(false) }] },
        { label: 'Appearance', items: [{ id: 'theme', label: 'Theme', icon: 'color', size, tone: 'purple', menu: themeItems }, { id: 'skin', label: 'Skin', icon: 'paint_brush', size, tone: 'orange', menu: () => choice('skin', SKINS.map(s => [s.id, s.name])) },
          { id: 'ribbon-style', label: 'Ribbon Style', icon: 'layout_row_two', size, menu: () => choice('ribbon', [['classic', 'Classic ribbon'], ['simplified', 'Simplified ribbon']]) }] }] },
      { id: 'help', label: 'Help', groups: [{ label: 'Help', items: [{ id: 'shortcuts', label: 'Keyboard Shortcuts', icon: 'keyboard', size, tone: 'blue', run: () => openDialog('shortcuts') },
        { id: 'health', label: 'Mailbox Health', icon: 'heart_pulse', size, tone: 'red', run: () => openDialog('health') }, { id: 'about', label: 'About Outlookout', icon: 'info', size, run: () => openDialog('about') }] }] },
    ];
  }, [selection, state, folders, categories, settings, query, accounts, last, together]);
}
/** Open a module with something new in it. It loads on demand, so this waits until it is there. */
export function createIn(module: Module, tries = 200) {
  if (get().module !== module) set({ module });
  const look = () => { if (get().module !== module) return; if (document.querySelector(`.mod.${module}`)) setTimeout(() => command('new-item'), 30); else if (tries-- > 0) setTimeout(look, 30); };
  setTimeout(look, 0);
}
/** Ctrl+Shift with these makes something new from anywhere, also from a message's own window. */
export const CREATE: Record<string, Module> = { a: 'calendar', c: 'people', k: 'tasks' };

// ---- folder commands, shared by the ribbon and the folder pane's right-click menu --------------
export function newFolder(accountId: string | undefined, parentId: number | null) {
  const a = accountId ?? ownAccounts(get().accounts).find(isMailbox)?.id ?? get().accounts[0]?.id;
  if (!a) return;
  if (!get().settings.folderPaneOpen) void saveSettings({ folderPaneOpen: true });
  setUi({ naming: { kind: 'new', accountId: a, parentId } });
}
export function renameFolder(id: number) { if (!get().settings.folderPaneOpen) void saveSettings({ folderPaneOpen: true }); setUi({ naming: { kind: 'rename', id } }); }
/** "2 subfolders and 86 messages", as far as there are any. */
const contents = (all: Folder[], what = 'subfolder') => { const f = all.length - 1, m = all.reduce((n, x) => n + x.total, 0); return [f && plural(f, what), m && plural(m, 'message')].filter(Boolean).join(' and '); };
/** The folders as they are now. This window hears of changes a moment later, and a question about deleting has to have it right. */
const freshFolders = async () => { const folders = await call('folders.list').catch(() => null); if (folders) set({ folders }); };
export async function deleteFolder(id: number) {
  await freshFolders(); const f = folderById(id); if (!f || f.role) return;
  const all = below(id), ids = new Set(all.map(x => x.id)), inside = contents(all), gone = inTrash(id), flat = get().folders.some(x => x.accountId === f.accountId && x.role === 'trash' && x.flat);
  const rules = gone ? [] : (await call('rules.list').catch(() => [])).filter(r => r.enabled && r.actions.moveTo && ids.has(r.actions.moveTo));
  const detail = gone ? inside ? `The folder and the ${inside} in it will be gone for good.` : 'It is empty, and will be gone for good.'
    : [flat ? inside ? `The mail in it goes to Deleted Items. The ${all.length > 1 ? 'folders are' : 'folder is'} removed, as this account keeps no folders in there.` : '' : `It goes to Deleted Items${inside ? ` with the ${inside} in it` : ''}, and you can move it back from there.`,
      rules.length ? `The ${rules.length > 1 ? 'rules' : 'rule'} ${rules.map(r => `“${r.name}”`).join(', ')} will stop sorting mail into it.` : ''].filter(Boolean).join(' ');
  if (!await call('host.confirm', { message: `${gone ? 'Permanently delete' : 'Delete'} the folder "${f.name}"?`, detail: detail || undefined, ok: 'Delete folder', danger: true })) return;
  const inboxId = get().folders.find(x => x.accountId === f.accountId && x.role === 'inbox')?.id;
  if (ids.has(get().query.folder as number)) setQuery({ folder: inboxId ?? 'inboxes', search: undefined, filter: 'all' });
  const undo = await attempt(call('folders.delete', id));
  if (undo !== undefined) offerUndo(gone ? `“${f.name}” is gone.` : `“${f.name}” ${flat ? 'is deleted' : 'is in Deleted Items now'}`, undo);
}
/** Into another folder of the same account; null is the top level. */
export async function putFolder(id: number, parentId: number | null) {
  const f = folderById(id), to = folderById(parentId); if (!f || f.parentId === parentId) return;
  // Dropping it on Deleted Items is another way to delete it. If it's in there already, it only moves.
  const undo = await attempt(to?.role === 'trash' && !inTrash(id) ? call('folders.delete', id) : call('folders.move', id, parentId));
  if (undo !== undefined) offerUndo(`“${f.name}” is ${to ? `in ${to.name}` : 'at the top level'} now`, undo);
}
export function moveFolder(id: number) {
  const f = folderById(id); if (!f || f.role) return;
  setUi({ picker: { title: `Move the folder “${f.name}”`, ok: 'Move', accountId: f.accountId, exclude: [...below(id).map(x => x.id), f.parentId ?? 0], top: 'Not in another folder', pick: to => void putFolder(id, to || null) } });
}
export function markAllRead(id: number) { void attempt(call('folders.markAllRead', id)); }
/** Deleted Items is emptied with the folders in it; of any other folder only its own mail goes. */
export const canEmpty = (f: Folder) => f.total > 0 || f.role === 'trash' && below(f.id).length > 1;
export async function emptyFolder(id: number) {
  await freshFolders(); const f = folderById(id); if (!f) return;
  if (await call('host.confirm', { message: `Permanently delete everything in ${f.name}?`, detail: `${f.role === 'trash' ? contents(below(id), 'folder') : plural(f.total, 'message')} will be gone for good.`, ok: 'Empty folder', danger: true }) && await attempt(call('folders.empty', id).then(() => true))) toast(`${f.name} is empty.`);
}
