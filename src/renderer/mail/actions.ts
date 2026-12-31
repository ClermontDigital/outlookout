import { isShared } from '../../shared/accounts.ts';
import type { ComposeMode, FlagState, FollowUp, Folder, MessageRow } from '../../shared/types.ts';
import { call, command, shortcut } from '../lib/api.ts';
import { attempt, get, openDialog, set, toast } from '../lib/store.ts';
import type { MenuItem } from '../lib/ui.tsx';
import { offerUndo, undo, undoName } from '../lib/undo.ts';
import { byRole, folderById, inTrash, isMailbox, moveItems, noteRecent } from './folders.ts';
import { followUps } from './followup.ts';
import { plural, senderOf, topicOf } from './format.ts';
import { list, setQuery } from './list.ts';
import { setUi } from './ui-state.ts';

/** What a command acts on: the list's selection, or the one message in its own window. */
export interface Target {
  ids: number[]; /** What is at hand of them. A conversation that is among them as a whole is one row. */ rows: MessageRow[];
  /** The one message that is meant where there can only be one, as for a reply: the only one, or the newest of the conversation. */ one?: number;
  /** Runs once the messages have left the folder. */ gone?: () => void;
}
export const selected = (): Target => { const ids = get().selection; return { ids, rows: list.known(ids), one: list.shown(ids) ?? undefined }; };
export const only = (row: MessageRow): Target => ({ ids: row.conversation?.ids ?? [row.id], rows: [row], one: row.id });
const single = (t: Target) => t.one === undefined ? undefined : t.rows.find(r => r.id === t.one) ?? list.byId(t.one);
/** Whether the rows tell about every one of the messages. */
const complete = (t: Target) => t.rows.reduce((n, r) => n + (r.conversation?.ids.length ?? 1), 0) === t.ids.length;

const items = (t: Target) => plural(t.ids.length, 'message');
const folderOf = (t: Target): Folder | undefined => folderById(t.rows[0]?.folderId ?? get().query.folder);
export const accountOf = (t: Target) => t.rows[0]?.accountId ?? folderOf(t)?.accountId;

export { undo, undoName };

/** Take messages out of the list: move on to the next one straight away, as Outlook does. */
async function leave(t: Target, work: () => Promise<number | null>, done: string) {
  if (!t.ids.length) return;
  const next = await list.after(t.ids).catch(() => undefined);
  if (next) { await list.pick({ row: next.row }, 'only', next.id); }
  else if (next === null) set({ selection: [], focused: null });
  else { const out = new Set(t.ids); set(s => s.selection.some(i => out.has(i)) ? { selection: s.selection.filter(i => !out.has(i)) } : {}); }
  try { offerUndo(done, await work()); t.gone?.(); }
  catch (e) { toast((e as Error).message, { error: true }); }
}

export async function remove(t: Target, permanent = false) {
  if (!t.ids.length) return;
  // Where they are decides what to ask. The list may not have all of them at hand, and may be showing another folder by now, so then the engine is asked.
  const places = complete(t) ? t.rows.map(r => r.folderId) : await attempt(call('messages.folders', t.ids)); if (!places?.length) return;
  // From the Outbox it's for good as well. Search results can hold some of each.
  const roleOf = (id: number | 'inboxes' | undefined) => inTrash(id) ? 'trash' : folderById(id ?? null)?.role;
  const roles = places.map(roleOf), unsent = roles.includes('outbox'), some = permanent || unsent || roles.includes('trash'), forGood = permanent || some && roles.every(r => r === 'trash' || r === 'outbox');
  const one = t.ids.length === 1, lost = unsent ? one ? "It hasn't been sent, and you" : 'Some of it hasn\'t been sent, and you' : 'You';
  const keep = unsent && one ? ' To keep it, open it and choose Stop and edit.' : '';
  if (some && !await call('host.confirm', { message: `${forGood && !unsent ? 'Permanently delete' : 'Delete'} ${one ? 'this message' : items(t)}${roles.every(r => r === 'outbox') ? ' without sending' : ''}?`, detail: forGood ? `${lost} won't be able to get ${one ? 'it' : 'them'} back.${keep}` : `${lost} won't be able to get back what is in ${unsent ? 'the Outbox or Deleted Items' : 'Deleted Items'} now.`, ok: 'Delete', danger: true })) return;
  await leave(t, () => call('messages.delete', t.ids, forGood || (some && 'needed')), forGood ? `${items(t)} permanently deleted` : some ? `${items(t)} deleted` : `${items(t)} moved to Deleted Items`);
}
export const archive = (t: Target) => leave(t, () => call('messages.archive', t.ids), `${items(t)} archived`);
export const junk = (t: Target, on: boolean) => leave(t, () => call('messages.junk', t.ids, on), on ? `${items(t)} moved to Junk Email` : `${items(t)} moved to Inbox`);
export const move = (t: Target, folderId: number) => leave(t, () => call('messages.move', t.ids, folderId), `${items(t)} moved to ${folderById(folderId)?.name ?? 'the folder'}`);
/** The originals stay where they are, and so does the selection. */
export async function copy(t: Target, folderId: number) {
  const undo = t.ids.length ? await attempt(call('messages.copy', t.ids, folderId)) : undefined;
  if (undo !== undefined) offerUndo(`${items(t)} copied to ${folderById(folderId)?.name ?? 'the folder'}`, undo);
}
export const pickCopy = (t: Target) => { const from = new Set(t.rows.map(r => r.folderId)); if (t.ids.length) setUi({ picker: { title: t.ids.length === 1 ? 'Copy message' : `Copy ${items(t)}`, ok: 'Copy', accountId: accountOf(t), exclude: from.size === 1 && complete(t) ? [...from] : [], pick: id => { noteRecent(id); void copy(t, id); } } }); };
export const pickMove = (t: Target) => { if (t.ids.length) setUi({ picker: { title: t.ids.length === 1 ? 'Move message' : `Move ${items(t)}`, ok: 'Move', accountId: accountOf(t), pick: id => void move(t, id) } }); };

/** A change that was shown before it was made, and then wasn't made: the list goes back to what is so. */
const back = (e: unknown) => { list.changed(); throw e; };
export function setRead(t: Target, isRead: boolean) { if (t.ids.length) { if (!isRead && t.one !== undefined) list.keepUnread = t.one; list.patch(t.ids, { isRead }); void attempt(call('messages.setRead', t.ids, isRead).catch(back)); } }
export const anyUnread = (t: Target) => t.rows.some(r => r.conversation ? r.conversation.unread > 0 : !r.isRead);
export const toggleRead = (t: Target) => setRead(t, anyUnread(t));
/** As Outlook does it: a flag on a conversation goes on its newest message, and what is done to that flag is done to the message that has it. */
function flagged(t: Target, flag: FlagState) {
  const all = t.rows.flatMap(r => r.conversation ?? []), inOne = new Set(all.flatMap(c => c.ids));
  return [...t.ids.filter(i => !inOne.has(i)), ...all.flatMap(c => { const has = flag === 0 ? [...c.flagged, ...c.done] : c.flagged; return has.length ? has : [c.ids[0]!]; })];
}
export function setFlag(t: Target, flag: FlagState, when?: Partial<FollowUp>) {
  const ids = flagged(t, flag); if (!ids.length) return;
  list.patch(ids, { flag, ...(flag === 0 ? { flagStart: null, flagDue: null, remindAt: null } : flag === 2 ? { remindAt: null } : when) });
  void attempt(call('messages.setFlag', ids, flag, when).catch(back));
}
/** One click flags; the next marks it done; the next flags it again. */
export const cycleFlag = (t: Target) => setFlag(t, !t.rows.length || t.rows.some(r => r.conversation ? !r.conversation.flagged.length : r.flag !== 1) ? 1 : 2);

const isAll = (r: MessageRow, name: string) => r.conversation ? r.conversation.categories[name] === r.conversation.ids.length : r.categories.includes(name);
const hasAny = (r: MessageRow) => r.conversation ? Object.keys(r.conversation.categories).length > 0 : r.categories.length > 0;
export async function categorize(t: Target, name: string | null) {
  if (!t.ids.length) return;
  // Shown straight away if everything it takes to know the outcome is here.
  if (complete(t)) list.patch(t.ids, {}, { name, on: name !== null && t.rows.some(r => !isAll(r, name)) });
  await attempt(call('messages.categorize', t.ids, name).catch(back));
}

export function compose(mode: ComposeMode, t?: Target) {
  const from = (id?: string) => get().accounts.find(a => a.id === id && isMailbox(a))?.id;
  if (mode === 'new') void attempt(call('host.compose', { mode, accountId: from(folderById(get().query.folder)?.accountId) }));
  else if (t?.one !== undefined) void attempt(call('host.compose', { mode, sourceId: t.one }));
  else if (mode === 'forward' && t?.ids.length) {
    const slow = setTimeout(() => toast('Downloading these messages first. The new message opens when they’re here.'), 1500);
    void attempt(call('host.compose', { mode, attach: t.ids, accountId: from(accountOf(t)) })).finally(() => clearTimeout(slow));
  }
}
export function openInWindow(row: MessageRow) { void attempt(call(row.isDraft ? 'host.openCompose' : 'host.openMessage', row.id)); }
export async function print(t: Target) {
  const ids = t.one !== undefined ? [t.one] : t.ids, n = ids.length; if (!n) return;
  if (n > 200) { toast('That’s a lot of paper. Choose up to 200 messages to print at a time.'); return; }
  if (n > 20 && !await call('host.confirm', { message: `Print ${n} messages?`, detail: 'Each one starts on a new sheet of paper.', ok: 'Print' })) return;
  void attempt(call('host.print', ids));
}
export async function saveAs(row: MessageRow) {
  const text = await attempt(call('messages.source', row.id));
  if (text) { const p = await attempt(call('host.saveText', `${row.subject || 'Message'}.eml`, text)); if (p) toast(`Saved to ${p}`); }
}
export const sync = () => void attempt(call('sync.now'));

/** Always send this person's mail to a folder, and do it now for what's here already. */
export function ruleFor(t: Target) {
  const m = t.rows[0]; if (!m) return;
  setUi({ picker: { title: `Always move messages from ${senderOf(m)}`, ok: 'Create rule', accountId: m.accountId, pick: id => void attempt((async () => {
    const rule = await call('rules.save', { name: senderOf(m), enabled: true, stop: false, conditions: { from: m.fromAddr }, actions: { moveTo: id } });
    const n = await call('rules.run', rule.id, m.folderId);
    toast(`Rule created. ${plural(n, 'message')} moved to ${folderById(id)?.name ?? 'the folder'}.`);
  })()) } });
}

// ---- menus --------------------------------------------------------------------------------------
export function categoryItems(t: Target): MenuItem[] {
  const none = !t.ids.length;
  return [{ label: 'Clear all categories', icon: 'dismiss', disabled: none || !t.rows.some(hasAny), run: () => void categorize(t, null) }, 'separator',
    ...get().categories.map(c => ({ label: c.name, swatch: c.color, disabled: none, checked: t.rows.length && t.rows.every(r => isAll(r, c.name)) ? true : undefined, run: () => void categorize(t, c.name) })),
    'separator', { label: 'Manage categories…', icon: 'tag', run: () => openDialog('categories') }];
}
/** The follow-up menu, for messages here and in Tasks. now: the days a flagged one has. */
export function followItems(set: (flag: FlagState, when?: Partial<FollowUp>) => void, now: () => FollowUp | null | Promise<FollowUp | null>, flagged: boolean, none = false): MenuItem[] {
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const own = async (remind: boolean) => openDialog('follow-up', { now: await attempt(Promise.resolve(now())), remind, onSave: (when: FollowUp) => set(1, when) });
  return [...followUps().map(c => ({ label: c.label, icon: 'flag', disabled: none, shortcut: c.when.flagDue === null ? undefined : day.format(c.when.flagDue), run: () => set(1, c.when) })),
    { label: 'Custom…', icon: 'calendar_month', disabled: none, run: () => void own(false) }, 'separator', { label: 'Add reminder…', icon: 'alert', disabled: none, run: () => void own(true) },
    { label: 'Mark complete', icon: 'checkmark', disabled: none, run: () => set(2) }, { label: 'Clear flag', icon: 'flag_off', disabled: none || !flagged, run: () => set(0) }];
}
export function flagItems(t: Target): MenuItem[] {
  const id = t.rows.flatMap(r => r.conversation ? [...r.conversation.flagged, ...r.conversation.done] : r.flag ? r.id : [])[0];
  return followItems((flag, when) => setFlag(t, flag, when), () => id === undefined ? null : t.rows.find(r => r.id === id) ?? list.byId(id) ?? call('messages.get', id), id !== undefined, !t.ids.length);
}
export const inJunk = (t: Target) => folderOf(t)?.role === 'junk';
export function junkItems(t: Target): MenuItem[] {
  const none = !t.ids.length, j = inJunk(t);
  return [{ label: 'Mark as junk', icon: 'mail_prohibited', disabled: none || j, run: () => void junk(t, true) }, { label: 'Not junk', icon: 'mail_inbox', disabled: none || !j, run: () => void junk(t, false) }];
}
export function ruleItems(t: Target): MenuItem[] {
  const m = t.rows[0], theirs = isShared(get().accounts.find(a => a.id === accountOf(t))); // rules only sort one's own mail
  return [{ label: m ? `Always move messages from ${senderOf(m)}…` : 'Always move messages from this sender…', icon: 'folder_arrow_right', disabled: !m || theirs, run: () => ruleFor(t) }, 'separator', { label: 'Manage rules…', icon: 'mail_settings', run: () => openDialog('rules') }];
}
export const moveMenu = (t: Target): MenuItem[] => t.ids.length ? [...moveItems(accountOf(t), folderOf(t)?.id, id => void move(t, id)), { label: 'Copy to folder…', icon: 'copy', shortcut: shortcut('Ctrl+Shift+Y'), run: () => pickCopy(t) }] : [{ label: 'Select a message first', disabled: true }];

/** The message list's right-click menu, in Outlook's order. */
export function messageMenu(t: Target): MenuItem[] {
  const one = single(t), unread = anyUnread(t), several = t.ids.length > 1 && t.one === undefined;
  return [
    ...(one ? [{ label: 'Open', icon: 'mail_read', run: () => openInWindow(one) }, { label: 'Quick print', icon: 'print', shortcut: shortcut('Ctrl+P'), run: () => void print(t) },
      ...(document.querySelector('.mw-msg-body > iframe') ? [{ label: 'Find in this message', icon: 'search', shortcut: 'F4', run: () => command('find') }] : []), 'separator' as const,
      { label: 'Reply', icon: 'arrow_reply', shortcut: shortcut('Ctrl+R'), run: () => compose('reply', t) }, { label: 'Reply all', icon: 'arrow_reply_all', shortcut: shortcut('Ctrl+Shift+R'), run: () => compose('replyAll', t) },
      { label: 'Forward', icon: 'arrow_forward', shortcut: shortcut('Ctrl+F'), run: () => compose('forward', t) }, 'separator' as const] : []),
    ...(several ? [{ label: 'Forward as attachments', icon: 'arrow_forward', shortcut: shortcut('Ctrl+F'), run: () => compose('forward', t) }, { label: 'Print', icon: 'print', shortcut: shortcut('Ctrl+P'), run: () => void print(t) }, 'separator' as const] : []),
    { label: unread ? 'Mark as read' : 'Mark as unread', icon: unread ? 'mail_read' : 'mail_unread', run: () => setRead(t, unread) },
    { label: 'Categorize', icon: 'tag', items: categoryItems(t) }, { label: 'Follow up', icon: 'flag', items: flagItems(t) }, 'separator',
    ...(one ? [{ label: 'Find related', icon: 'search', items: [
      { label: 'Messages in this conversation', run: () => setQuery({ search: `subject:"${topicOf(one).replace(/"/g, '')}"`, scope: 'account' }) },
      { label: 'Messages from this sender', run: () => setQuery({ search: `from:${one.fromAddr}`, scope: 'account' }) }] as MenuItem[] }] : []),
    { label: 'Rules', icon: 'mail_settings', items: ruleItems(t) }, { label: 'Move', icon: 'folder_arrow_right', items: moveMenu(t) }, { label: 'Junk', icon: 'mail_prohibited', items: junkItems(t) }, 'separator',
    ...(one ? [{ label: 'Save as…', icon: 'save', run: () => void saveAs(one) }] : []),
    { label: 'Archive', icon: 'archive', run: () => void archive(t) }, { label: 'Delete', icon: 'delete', danger: true, shortcut: 'Del', run: () => void remove(t) },
  ];
}
export const inbox = (accountId: string) => byRole(accountId, 'inbox');
