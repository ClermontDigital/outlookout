import { ownAccounts } from '../../shared/accounts.ts';
import type { FollowUp, Task } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { attempt, get as app, toast } from '../lib/store.ts';
import type { MenuItem } from '../lib/ui.tsx';
import { offerUndo } from '../lib/undo.ts';
import { createRows, createStore } from '../lib/rows.ts';
import * as L from '../calendar/layout.ts';
import { followItems } from '../mail/actions.ts';

export { dueText } from '../mail/followup.ts';

export type TaskView = 'today' | 'flagged' | 'all' | 'done';
interface TasksState {
  view: TaskView; selected: number | null;
  /** Ticked a moment ago: they stay where they were, struck through, before moving to Completed. */
  leaving: number[];
  picking: { task: Task; anchor: Element } | null;
}
export const todo = createStore<TasksState>({ view: 'all', selected: null, leaving: [], picking: null });
// Flagged messages aren't stored as tasks, so they are listed under their message's number, below zero to keep them apart.
export const tasks = createRows<Task>(async () => (await call('tasks.list')).map(t => t.messageId === null ? t : { ...t, id: -t.messageId }),
  (from, to) => { const { selected, leaving } = todo.get(); todo.set({ selected: selected === from ? to : selected, leaving: leaving.map(id => id === from ? to : id) }); });

export const VIEWS: { id: TaskView; label: string; icon: string }[] = [
  { id: 'today', label: 'Today', icon: 'weather_sunny' }, { id: 'flagged', label: 'Flagged email', icon: 'flag' },
  { id: 'all', label: 'All tasks', icon: 'task_list_ltr' }, { id: 'done', label: 'Completed', icon: 'checkmark_circle' },
];
export const setView = (view: TaskView) => todo.set({ view, selected: null, leaving: [] });
export const inView = (t: Task, view: TaskView, now: number) => view === 'done' ? t.done : !t.done && (view === 'all' || (view === 'flagged' ? t.messageId !== null : t.due !== null && L.daysBetween(now, t.due) <= 0));

const update = (next: Task) => tasks.save(next, ({ messageId: _, ...input }) => call('tasks.save', input));
export const change = (t: Task, patch: Partial<Task>) => t.messageId === null ? update({ ...t, ...patch }) : undefined;

export function add(subject: string) {
  const account = ownAccounts(app().accounts)[0], { view } = todo.get();
  if (!account) { toast('Add an account first, so there is somewhere to keep the task.', { error: true }); return; }
  const input = { accountId: account.id, subject, notes: '', due: view === 'today' ? L.startOfDay(Date.now()) : null, done: false, importance: 1 as const };
  if (view === 'done' || view === 'flagged') setView('all');
  void tasks.save({ ...input, id: 0, messageId: null }, () => call('tasks.save', input));
}
/** A flagged message keeps its days with the message, not in a task. */
export const follow = (t: Task, when: Partial<FollowUp> = {}) => { const next = { ...t, done: false, due: when.flagDue === undefined ? t.due : when.flagDue }; return tasks.save(next, async () => { await call('messages.setFlag', [t.messageId!], 1, when); return next; }); };
export const followMenu = (t: Task): MenuItem[] => followItems((flag, when) => void (flag === 1 ? follow(t, when) : flag ? complete(t, true) : remove(t)), () => call('messages.get', t.messageId!), true);
export async function complete(t: Task, done = !t.done) {
  const others = () => todo.get().leaving.filter(id => tasks.keyOf(id) !== tasks.keyOf(t.id));
  if (done) { todo.set({ leaving: [...todo.get().leaving, t.id] }); setTimeout(() => todo.set({ leaving: others() }), 2500); }
  else todo.set({ leaving: others() });
  const next = { ...t, done };
  await (t.messageId === null ? update(next) : tasks.save(next, async () => { await call('messages.setFlag', [t.messageId!], done ? 2 : 1); return next; }));
}
export async function remove(t: Task) {
  const { messageId, id: _, ...input } = t;
  if (messageId !== null) {
    let flag: number | null = null;
    if (!await tasks.remove(t.id, async () => { flag = await call('messages.setFlag', [messageId], 0); })) return;
    if (todo.get().selected === t.id) todo.set({ selected: null });
    offerUndo('Flag removed. The message is still in your mailbox.', flag); return;
  }
  const undo = () => void tasks.save({ ...t, id: 0 }, () => call('tasks.save', input));
  let gone = t.id;
  if (!await tasks.remove(t.id, id => call('tasks.delete', gone = id))) return;
  if (todo.get().selected === gone) todo.set({ selected: null });
  toast(`Deleted ${t.subject || 'the task'}`, { action: { label: 'Undo', run: undo } });
}
export const openMessage = (t: Task) => { if (t.messageId !== null) void attempt(call('host.openMessage', t.messageId)); };

// ---- due dates ------------------------------------------------------------------------------------
export function dueChoices(now = Date.now()): { id: string; label: string; due: number | null; icon: string }[] {
  const today = L.startOfDay(now), monday = L.startOfWeek(now, 1), friday = L.addDays(monday, 4);
  return [
    { id: 'today', label: 'Today', due: today, icon: 'calendar_today' }, { id: 'tomorrow', label: 'Tomorrow', due: L.addDays(today, 1), icon: 'calendar_day' },
    { id: 'this-week', label: 'This Week', due: Math.max(friday, today), icon: 'calendar_work_week' }, { id: 'next-week', label: 'Next Week', due: L.addDays(monday, 7), icon: 'calendar_arrow_right' },
    { id: 'no-date', label: 'No Date', due: null, icon: 'dismiss' },
  ];
}
export function dueMenu(t: Task, anchor: Element): MenuItem[] {
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const [none, ...rest] = dueChoices().reverse();
  return [...rest.reverse().map(c => ({ label: c.label, icon: c.icon, shortcut: day.format(c.due!), run: () => void change(t, { due: c.due }) })),
    { label: 'Choose a date…', icon: 'calendar_month', run: () => todo.set({ picking: { task: t, anchor } }) }, 'separator', { label: none!.label, icon: 'dismiss', disabled: t.due === null, run: () => void change(t, { due: null }) }];
}
export function taskMenu(t: Task, anchor: Element): MenuItem[] {
  const own = t.messageId === null;
  return [
    ...(own ? [] : [{ label: 'Open message', icon: 'mail_read', run: () => openMessage(t) }]),
    { label: t.done ? 'Mark as not complete' : 'Mark complete', icon: 'checkmark_circle', run: () => void complete(t) },
    ...(own ? [{ label: 'Due', icon: 'calendar_month', items: dueMenu(t, anchor) }, { label: 'High importance', icon: 'star', checked: t.importance === 2, run: () => void change(t, { importance: t.importance === 2 ? 1 : 2 }) }] : [{ label: 'Follow up', icon: 'calendar_month', items: followMenu(t).slice(0, 8) }]),
    'separator', own ? { label: 'Delete', icon: 'delete', danger: true, run: () => void remove(t) } : { label: 'Remove flag', icon: 'flag_off', run: () => void remove(t) },
  ];
}
