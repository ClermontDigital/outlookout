import { useEffect, useMemo, useRef, useState } from 'react';
import type { RibbonTab } from '../mail/ribbon-types.ts';
import type { Task } from '../../shared/types.ts';
import '../styles/modules.css';
import '../styles/tasks.css';
import { on, shortcut } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { useGlide } from '../lib/motion.ts';
import { get as app, saveSettings, useStore } from '../lib/store.ts';
import { Button, focusAfter, openMenu } from '../lib/ui.tsx';
import * as L from '../calendar/layout.ts';
import { MonthNavigator, Popup } from '../calendar/pickers.tsx';
import { useNow } from '../calendar/store.ts';
import { TaskDetail } from './TaskDetail.tsx';
import { followUps } from '../mail/followup.ts';
import { age } from '../lib/rows.ts';
import { VIEWS, add, change, complete, dueChoices, dueMenu, dueText, follow, followMenu, inView, openMessage, remove, setView, taskMenu, tasks, todo, type TaskView } from './store.ts';

const GROUPS: [L.DueGroup, string][] = [['overdue', 'Overdue'], ['today', 'Today'], ['tomorrow', 'Tomorrow'], ['week', 'This week'], ['later', 'Later'], ['none', 'No date']];
const ROW = { compact: 34, normal: 40, roomy: 48 }, HEAD = 32, STEP = 200;
const EMPTY: Record<TaskView, [string, string]> = {
  today: ['Nothing due today', 'Tasks due today or earlier show here. Type above to add one for today.'],
  flagged: ['No flagged email', 'Flag a message to follow it up, and it shows here until you complete it.'],
  all: ['All done', 'You have no tasks waiting. Type above to add one.'],
  done: ['Nothing completed yet', 'Tasks you tick off are kept here.'],
};

/** To the box for a new task, in a list that has one. */
const newTask = () => focusAfter(() => { if (todo.get().view === 'done' || todo.get().view === 'flagged') setView('all'); }, () => document.querySelector<HTMLElement>('.quick-task input'));

export default function TasksModule() {
  const view = todo.use(s => s.view), selected = todo.use(s => s.selected), leaving = todo.use(s => s.leaving), picking = todo.use(s => s.picking);
  const { items, loaded, loading, error } = tasks.use(s => s);
  const paneOpen = useStore(s => s.settings.folderPaneOpen), weekStart = useStore(s => s.settings.weekStart), now = useNow(), today = L.startOfDay(now);
  const quick = useRef<HTMLInputElement>(null);
  const [folded, setFolded] = useState<string[]>([]);
  // Years of finished tasks can come in with an Outlook file, so long groups are shown a step at a time.
  const [most, setMost] = useState(STEP);
  useEffect(() => {
    void tasks.reload();
    // Flags change along with messages, which can arrive in bursts while mail is syncing.
    let timer = 0;
    const soon = () => { clearTimeout(timer); timer = window.setTimeout(() => void tasks.reload(), 250); };
    const off = [on('tasks', () => void tasks.reload()), on('messages', soon), on('command', e => { if (e.command === 'new-item') newTask(); })];
    return () => { clearTimeout(timer); for (const f of off) f(); };
  }, []);

  const groups = useMemo(() => {
    const shown = items.filter(t => inView(t, view, today) || (leaving.includes(t.id) && inView({ ...t, done: false }, view, today)));
    const order = (a: Task, b: Task) => (a.due ?? 0) - (b.due ?? 0) || b.importance - a.importance || age(b.id) - age(a.id);
    if (view === 'done') return shown.length ? [{ id: 'done', label: 'Completed', rows: shown.sort((a, b) => age(b.id) - age(a.id)) }] : [];
    return GROUPS.map(([id, label]) => ({ id, label, rows: shown.filter(t => L.dueGroup(t.due, today, weekStart) === id).sort(order) })).filter(g => g.rows.length);
  }, [items, view, today, weekStart, leaving]);
  const open = (g: { id: string; rows: Task[] }) => folded.includes(g.id) ? [] : g.rows.slice(0, most), rows = groups.flatMap(open);
  const current = items.find(t => t.id === selected), stop = rows.some(t => t.id === selected) ? selected : rows[0]?.id;
  const counts = useMemo(() => Object.fromEntries(VIEWS.map(v => [v.id, items.filter(t => inView(t, v.id, today)).length])), [items, today]);

  // Rows and headings close up when a task leaves or a group is folded. Very long lists just change.
  const row = ROW[useStore(s => s.settings.density)];
  let y = 0;
  useGlide(rows.length > 300 ? [] : groups.flatMap(g => [...(view === 'done' ? [] : [{ id: `tasks-${g.id}`, y: (y += HEAD) - HEAD }]), ...open(g).map(t => ({ id: `task-${tasks.keyOf(t.id)}`, y: (y += row) - row }))]), `${view} ${row}`);

  const grid = useRef<HTMLDivElement>(null);
  const focusRow = (id?: number) => { if (id !== undefined) focusAfter(() => todo.set({ selected: id }), () => grid.current?.querySelector<HTMLElement>(`[data-task="${id}"]`)); };
  const key = (e: React.KeyboardEvent, t: Task) => {
    const onRow = e.target === e.currentTarget, i = rows.indexOf(t);
    if (e.key === 'ArrowDown') focusRow(rows[Math.min(rows.length - 1, i + 1)]?.id);
    else if (e.key === 'ArrowUp') focusRow(rows[Math.max(0, i - 1)]?.id);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const stops = [e.currentTarget as HTMLElement, ...e.currentTarget.querySelectorAll<HTMLElement>('button')], at = stops.indexOf(e.target as HTMLElement);
      stops[Math.max(0, Math.min(stops.length - 1, at + (e.key === 'ArrowRight' ? 1 : -1)))]?.focus();
    } else if (!onRow) return;
    else if (e.key === 'Home') focusRow(rows[0]?.id);
    else if (e.key === 'End') focusRow(rows.at(-1)?.id);
    else if (e.key === ' ') void complete(t);
    else if (e.key === 'Enter') { if (t.messageId !== null) openMessage(t); else focusAfter(() => todo.set({ selected: t.id }), () => document.querySelector<HTMLElement>('.detail-name')); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { focusRow(rows[i + 1]?.id ?? rows[i - 1]?.id); void remove(t); }
    else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { const r = e.currentTarget.getBoundingClientRect(); openMenu({ x: r.left + 40, y: r.bottom }, taskMenu(t, e.currentTarget)); }
    else return;
    e.preventDefault(); e.stopPropagation();
  };

  return <div className="mod tasks">
    {paneOpen && <aside className="mod-pane" data-pane aria-label="Task lists">
      <h2 className="mod-title">My tasks</h2>
      <nav aria-label="Task lists">{VIEWS.map(v => <button key={v.id} className="mod-nav" aria-current={view === v.id ? 'page' : undefined} onClick={() => setView(v.id)}><Icon name={v.icon} filled={view === v.id} /><span>{v.label}</span>{v.id !== 'done' && counts[v.id]! > 0 && <span className="mod-count">{counts[v.id]!.toLocaleString()}</span>}</button>)}</nav>
    </aside>}
    <section className="mod-card task-list" data-pane aria-label="Tasks">
      <header className="task-head"><h1>{VIEWS.find(v => v.id === view)!.label}</h1>{view === 'today' && <span>{new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' }).format(today)}</span>}
        {!paneOpen && <Button className="task-view" aria-haspopup="menu" onClick={e => openMenu(e.currentTarget, VIEWS.map(v => ({ label: v.label, checked: v.id === view, run: () => setView(v.id) })))}>Change list<Icon name="chevron_down" size={12} /></Button>}</header>
      {view !== 'flagged' && view !== 'done' && <form className="quick-task" onSubmit={e => { e.preventDefault(); const el = quick.current!; if (el.value.trim()) { add(el.value.trim()); el.value = ''; } }}>
        <Icon name="add" /><input ref={quick} aria-label={view === 'today' ? 'Type a new task for today' : 'Type a new task'} placeholder={view === 'today' ? 'Type a new task for today' : 'Type a new task'} maxLength={255} onKeyDown={e => { if (e.key === 'ArrowDown' && rows[0]) { e.preventDefault(); focusRow(rows[0].id); } else if (e.key === 'Escape') { e.currentTarget.value = ''; } }} />
      </form>}
      {loading && !loaded && <div className="loading-line" />}
      {error && !loaded ? <div className="mod-blank"><Icon name="error_circle" size={48} /><h2>Your tasks couldn’t be opened</h2><p>{error}</p><Button onClick={() => void tasks.reload()}>Try again</Button></div>
        : !loaded ? <div className="mod-blank" />
        : !groups.length ? <div className="mod-blank"><Icon name={view === 'flagged' ? 'flag' : view === 'today' ? 'weather_sunny' : 'checkmark_circle'} size={48} /><h2>{EMPTY[view][0]}</h2><p>{EMPTY[view][1]}</p></div>
        : <div ref={grid} role="grid" aria-label="Tasks" className="task-grid">{groups.map(g => {
          const unfolded = !folded.includes(g.id), rest = g.rows.length - most;
          return <div role="rowgroup" key={g.id}>
            {view !== 'done' && <div role="row" id={`tasks-${g.id}`}><div role="gridcell" aria-colspan={4}><button className={'task-group ' + g.id} aria-expanded={unfolded} onClick={() => setFolded(f => unfolded ? [...f, g.id] : f.filter(x => x !== g.id))}><Icon name={unfolded ? 'chevron_down' : 'chevron_right'} size={12} />{g.label}<span className="mod-count">{g.rows.length}</span></button></div></div>}
            {open(g).map(t => {
              const mail = t.messageId !== null, tab = t.id === stop ? 0 : -1, name = t.subject || (mail ? '(No subject)' : 'Untitled task');
              return <div key={tasks.keyOf(t.id)} id={`task-${tasks.keyOf(t.id)}`} role="row" data-task={t.id} style={{ height: row }} tabIndex={tab} aria-selected={t.id === selected} className={'task' + (t.done ? ' done' : '') + (t.done && leaving.includes(t.id) ? ' leaving' : '')} onClick={() => todo.set({ selected: t.id })} onDoubleClick={() => openMessage(t)} onKeyDown={e => key(e, t)}
                onContextMenu={e => { e.preventDefault(); todo.set({ selected: t.id }); openMenu({ x: e.clientX, y: e.clientY }, taskMenu(t, e.currentTarget)); }}>
                <span role="gridcell"><button tabIndex={tab} role="checkbox" aria-checked={t.done} aria-label={`Complete ${name}`} className="tick" onClick={e => { e.stopPropagation(); void complete(t); }}><Icon name={t.done ? 'checkmark_circle' : 'circle'} filled={t.done} /></button></span>
                <span role="gridcell" className="task-name"><b>{name}</b>{mail ? <small><Icon name="mail" size={12} /><span>{t.notes || 'Flagged email'}</span></small> : t.notes.trim() && <small><Icon name="note" size={12} /><span>{t.notes.trim().split('\n')[0]}</span></small>}</span>
                <span role="gridcell"><button tabIndex={tab} className={'due ' + (t.done ? '' : L.dueGroup(t.due, today, weekStart))} aria-haspopup="menu" aria-label={t.due === null ? 'Set a due date' : `Due ${dueText(t.due, today)}. Change the due date`} onClick={e => { e.stopPropagation(); todo.set({ selected: t.id }); openMenu(e.currentTarget, mail ? followMenu(t) : dueMenu(t, e.currentTarget)); }}>{t.due === null ? <Icon name="calendar_month" size={16} /> : dueText(t.due, today)}</button></span>
                <span role="gridcell">{mail ? <button tabIndex={tab} className="icon-btn" aria-label="Open the message" title="Open the message" onClick={e => { e.stopPropagation(); openMessage(t); }}><Icon name="open" size={16} /></button>
                  : <button tabIndex={tab} className={'icon-btn star' + (t.importance === 2 ? ' on' : '')} aria-pressed={t.importance === 2} aria-label="High importance" title="High importance" onClick={e => { e.stopPropagation(); void change(t, { importance: t.importance === 2 ? 1 : 2 }); }}><Icon name="star" filled={t.importance === 2} size={16} /></button>}</span>
              </div>;
            })}
            {unfolded && rest > 0 && <div role="row"><div role="gridcell" aria-colspan={4}><button className="task-more" onClick={() => setMost(n => n + STEP)}>Show {Math.min(rest, STEP).toLocaleString()} more{rest > STEP && <span className="mod-count">{rest.toLocaleString()} not shown</span>}</button></div></div>}
          </div>;
        })}</div>}
    </section>
    <section className={'mod-card task-detail' + (current ? '' : ' empty')} data-pane aria-label="Task details">
      {current ? <TaskDetail key={tasks.keyOf(current.id)} task={current} now={today} /> : <div className="mod-blank"><Icon name="task_list_ltr" size={48} /><h2>Choose a task to see its details</h2></div>}
    </section>
    {picking?.anchor.isConnected && <Popup anchor={picking.anchor} label="Due date" className="date-popup" onClose={() => todo.set({ picking: null })}><MonthNavigator value={picking.task.due ?? Date.now()} onPick={d => { void change(picking.task, { due: d }); todo.set({ picking: null }); }} /></Popup>}
  </div>;
}

/** The ribbon while Tasks is open. */
export function useTasksRibbon(): RibbonTab[] {
  const view = todo.use(s => s.view), selected = todo.use(s => s.selected), task = tasks.use(s => s.items.find(t => t.id === selected));
  const pane = useStore(s => s.settings.folderPaneOpen);
  const own = task && task.messageId === null ? task : undefined;
  const views = VIEWS.map(v => ({ id: `view-${v.id}`, label: v.label, icon: v.icon, active: v.id === view, run: () => setView(v.id) }));
  return [{ id: 'home', label: 'Home', groups: [
    { label: 'New', items: [{ id: 'new-task', label: 'New Task', icon: 'task_list_add', size: 'large', tone: 'blue', tip: `New task (${shortcut('Ctrl+N')})`, run: newTask }] },
    { label: 'Manage Task', items: [
      { id: 'complete', label: task?.done ? 'Not Complete' : 'Mark Complete', icon: 'checkmark_circle', size: 'large', tone: 'green', disabled: !task, run: () => { if (task) void complete(task); } },
      { id: 'delete', label: task && !own ? 'Remove Flag' : 'Delete', icon: task && !own ? 'flag_off' : 'delete', size: 'large', disabled: !task, run: () => { if (task) void remove(task); } },
      { id: 'open', label: 'Open Message', icon: 'mail_read', disabled: !task || Boolean(own), run: () => { if (task) openMessage(task); } },
      { id: 'important', label: 'High Importance', icon: 'important', tone: 'red', disabled: !own, active: own?.importance === 2, run: () => { if (own) void change(own, { importance: own.importance === 2 ? 1 : 2 }); } },
    ] },
    { label: 'Follow Up', items: dueChoices().map((c, i) => {
      const { when } = followUps()[i]!, due = task && !own ? when.flagDue : c.due;
      return { id: c.id, label: c.label, icon: c.icon, disabled: !task, active: Boolean(task && task.due === due), run: () => { if (own) void change(own, { due }); else if (task) void follow(task, when); } };
    }) },
    { label: 'Current View', items: views },
  ] }, { id: 'view', label: 'View', groups: [{ label: 'Current View', items: views }, { label: 'Layout', items: [
    { id: 'pane', label: 'Folder Pane', icon: 'panel_left', size: 'large', active: pane, run: () => void saveSettings({ folderPaneOpen: !app().settings.folderPaneOpen }) },
  ] }] }];
}
