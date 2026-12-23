import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { direction } from '../../shared/direction.ts';
import type { Category, MessageRow, MessageSort } from '../../shared/types.ts';
import { mod } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { useArrive, useGlide } from '../lib/motion.ts';
import { get, openDialog, useStore } from '../lib/store.ts';
import { Avatar, openMenu, type MenuItem } from '../lib/ui.tsx';
import * as act from './actions.ts';
import { badge, isMailbox } from './folders.ts';
import { dueText, isOverdue } from './followup.ts';
import { bytes, count, fullTime, listTime, senderOf, subjectOf, whenText, wideTime } from './format.ts';
import { ScrollMap } from './geometry.ts';
import { listKey } from './keys.ts';
import { list, setQuery, useMailList } from './list.ts';
import { filterItems } from './tabs.ts';

const ROW = { compact: 50, normal: 62, roomy: 76 }, LINE = { compact: 26, normal: 32, roomy: 40 };
const WIDE = 760;
const SORTS: { id: MessageSort; label: string; down: string; up: string }[] = [
  { id: 'date', label: 'Date', down: 'Newest on top', up: 'Oldest on top' }, { id: 'from', label: 'From', down: 'Z to A', up: 'A to Z' },
  { id: 'subject', label: 'Subject', down: 'Z to A', up: 'A to Z' }, { id: 'size', label: 'Size', down: 'Largest on top', up: 'Smallest on top' }];
export const Chip = ({ c, name }: { c?: Category; name: string }) => <span className="mw-chip" title={name} style={{ '--chip': c?.color ?? 'var(--text3)' } as React.CSSProperties}>{name}</span>;

function sortItems(): MenuItem[] {
  const q = get().query, now = SORTS.find(s => s.id === q.sort)!;
  return [...SORTS.map(s => ({ label: s.label, checked: s.id === q.sort, run: () => setQuery({ sort: s.id, desc: s.id === 'date' || s.id === 'size' }) })), 'separator',
    { label: now.down, checked: q.desc, run: () => setQuery({ desc: true }) }, { label: now.up, checked: !q.desc, run: () => setQuery({ desc: false }) }, 'separator', { label: 'Filter', icon: 'filter', items: filterItems() }];
}

const quick = (label: string, icon: string, run: () => void, filled = false, cls = '') =>
  <button type="button" tabIndex={-1} className={`icon-btn ${cls}`} aria-label={label} title={label} onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }} onClick={e => { e.stopPropagation(); run(); }} onDoubleClick={e => e.stopPropagation()}><Icon name={icon} filled={filled} size={16} /></button>;

const Row = memo(function Row({ m, index, total, y, h, wide, selected, cursor, avatar, toMe, cats }: { m: MessageRow; index: number; total: number; y: number; h: number; wide: boolean; selected: boolean; cursor: boolean; avatar: boolean; toMe: boolean; cats: Category[] }) {
  const t = act.only(m), who = toMe ? m.to || '(No recipient)' : senderOf(m), goes = m.sendAt && m.sendAt > Date.now() ? `Goes ${whenText(m.sendAt)}` : '';
  const line = goes ? <span className="mw-goes"><Icon name="mail_clock" size={14} /><span>{goes}</span></span> : m.preview;
  const marks = <>
    {m.importance === 2 && <Icon name="important" filled size={14} className="mw-is-high" />}{m.importance === 0 && <Icon name="arrow_down" size={14} className="mw-is-low" />}
    {(m.isAnswered || m.isForwarded) && <Icon name={m.isForwarded && !m.isAnswered ? 'arrow_forward' : 'arrow_reply'} size={14} className="mw-is-replied" />}
    {m.hasAttachments && <Icon name="attach" size={14} />}
  </>;
  const now = Date.now(), late = isOverdue(m, now), due = m.flag === 1 && m.flagDue !== null ? dueText(m.flagDue, now) : '';
  const flag = m.flag === 1 ? <Icon name="flag" filled size={14} className="mw-is-flag" /> : m.flag === 2 ? <Icon name="checkmark" size={14} className="mw-is-done" /> : null;
  const chips = m.categories.slice(0, wide ? 2 : 3).map(n => wide ? <Chip key={n} name={n} c={cats.find(c => c.name === n)} /> : <i key={n} className="mw-dot" title={n} style={{ background: cats.find(c => c.name === n)?.color ?? 'var(--text3)' }} />);
  const label = [m.isRead ? '' : 'Unread', m.flag === 1 ? due ? `Flagged, ${late ? 'overdue' : 'due'}: ${due}` : 'Flagged' : m.flag === 2 ? 'Follow-up complete' : '', m.importance === 2 ? 'High importance' : '', who, subjectOf(m), goes, m.hasAttachments ? 'Has attachments' : '', m.isAnswered ? 'Replied' : m.isForwarded ? 'Forwarded' : '', fullTime(m.received), ...m.categories].filter(Boolean).join(', ');
  return <div id={`m-${m.id}`} data-index={index} role="option" aria-selected={selected} aria-posinset={index + 1} aria-setsize={total} aria-label={label}
    className={`mw-row${wide ? ' mw-wide' : ''}${m.isRead ? '' : ' mw-unread'}${selected ? ' mw-sel' : ''}${cursor ? ' mw-cursor' : ''}`} style={{ top: y, height: h }} draggable>
    {wide ? <>
      <span className="mw-c-marks">{marks}</span><span className="mw-c-from" dir={direction(who)}>{who}</span><span className="mw-c-subject"><span dir={direction(m.subject)}><b>{subjectOf(m)}</b> <bdi className="mw-preview">{line}</bdi></span><span className="mw-c-cats">{due && <span className={late ? 'mw-due mw-late' : 'mw-due'}>{late ? `Overdue: ${due}` : `Due: ${due}`}</span>}{chips}</span></span>
      <span className="mw-c-date mw-num">{wideTime(m.received)}</span><span className="mw-c-size mw-num">{bytes(m.size)}</span><span className="mw-c-flag">{flag}</span>
    </> : <>
      {avatar && <Avatar name={who} address={toMe ? m.to : m.fromAddr} size={34} />}
      <span className="mw-lines">
        <span className="mw-l1"><span className="mw-from" dir={direction(who)}>{who}</span><span className="mw-marks">{marks}{due && <span className={late ? 'mw-due mw-late' : 'mw-due'} title={late ? `Overdue since ${due}` : `Due: ${due}`}>{due}</span>}{flag}</span></span>
        <span className="mw-l2"><span className="mw-subject" dir={direction(m.subject)}>{m.isDraft && <em>[Draft] </em>}{subjectOf(m)}</span>{chips.length > 0 && <span className="mw-dots">{chips}</span>}<time className="mw-num" title={fullTime(m.received)}>{listTime(m.received)}</time></span>
        <span className="mw-l3 mw-preview" dir={direction(goes ? '' : m.preview)}>{line || <>&nbsp;</>}</span>
      </span></>}
    <span className="mw-quick">{quick(m.isRead ? 'Mark as unread' : 'Mark as read', m.isRead ? 'mail_unread' : 'mail_read', () => act.setRead(t, !m.isRead))}
      {quick(m.flag === 1 ? 'Mark complete' : 'Flag this message', 'flag', () => act.cycleFlag(t), m.flag === 1, m.flag === 1 ? 'mw-is-flag' : '')}{quick('Delete', 'delete', () => void act.remove(t))}</span>
  </div>;
});

export function MessageList() {
  const l = useMailList();
  const query = useStore(s => s.query), selection = useStore(s => s.selection), density = useStore(s => s.settings.density), cats = useStore(s => s.categories), folders = useStore(s => s.folders), accounts = useStore(s => s.accounts);
  const box = useRef<HTMLDivElement>(null), pane = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 330, h: 600 });
  const [, redraw] = useState(0);
  const wide = size.w >= WIDE, rowH = (wide ? LINE : ROW)[density], headH = wide ? 28 : 30;
  const view = l.viewH, map = useMemo(() => new ScrollMap(l.geo.height, view), [l.geo, view]);
  // `last` is where the scrollbar is; `shift` turns list positions into positions inside the scrolled element.
  const at = useRef({ last: 0, shift: 0, idle: 0, first: -1, end: -1 });

  useEffect(() => { void list.open(query); }, [query]);
  useLayoutEffect(() => {
    const o = new ResizeObserver(() => { const el = box.current!; if (el.clientHeight) setSize(s => { const n = { w: pane.current!.clientWidth, h: el.clientHeight }; return n.w === s.w && n.h === s.h ? s : n; }); });
    o.observe(box.current!); return () => o.disconnect();
  }, []);
  useLayoutEffect(() => { list.resize(size.h, rowH, headH); }, [size.h, rowH, headH]);

  const place = useCallback(() => {
    const el = box.current!, to = map.toScroll(list.top), a = at.current;
    a.last = to; a.shift = to - list.top;
    flushSync(() => redraw(n => n + 1));
    el.scrollTop = to; a.last = el.scrollTop;
  }, [map]);
  // The app moved the list, or its length changed: put the scrollbar where it belongs.
  useLayoutEffect(() => {
    const el = box.current!, to = map.toScroll(list.top), a = at.current;
    if (Math.abs(to - list.top - a.shift) > 0.5) { a.shift = to - list.top; redraw(n => n + 1); }
    if (Math.abs(el.scrollTop - to) >= 1) el.scrollTop = to;
    a.last = el.scrollTop;
  }, [map, l.jump]);
  useEffect(() => {
    const el = box.current!, a = at.current;
    const onScroll = () => {
      const s = el.scrollTop, d = s - a.last;
      if (!d) return;
      a.last = s;
      // Small moves are exact. A dragged scrollbar jumps, and lands on the matching part of the list.
      const top = map.scaled && Math.abs(d) < list.viewH * 1.5 ? list.top + d : map.toReal(s);
      list.top = Math.max(0, Math.min(top, map.end)); a.shift = s - list.top;
      const spots = list.geo.spots(list.top - 240, list.top + list.viewH + 240), first = spots[0]?.y ?? -1, end = spots.at(-1)?.y ?? -1;
      if (first !== a.first || end !== a.end || Math.abs(d) > list.viewH) { a.first = first; a.end = end; flushSync(() => redraw(n => n + 1)); list.ensure(); }
      if (map.scaled) { clearTimeout(a.idle); a.idle = window.setTimeout(() => { if (Math.abs(map.toScroll(list.top) - el.scrollTop) >= 1) place(); }, 160); }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => { el.removeEventListener('scroll', onScroll); clearTimeout(a.idle); };
  }, [map, place]);
  useEffect(() => { const t = setInterval(() => redraw(n => n + 1), 60_000); return () => clearInterval(t); }, []);

  const picked = useMemo(() => new Set(selection), [selection]);
  const folder = folders.find(f => f.id === query.folder), role = folder?.role, toMe = role === 'sent' || role === 'drafts' || role === 'outbox';
  const spots = l.geo.spots(l.top - 240, l.top + l.viewH + 240), shift = at.current.shift;
  useArrive(box, `${query.folder} ${query.filter} ${query.sort} ${query.desc}`, el => [el.firstElementChild!]);
  useGlide(spots.flatMap(s => { const m = s.kind === 'head' ? undefined : l.row(s.index); return m ? [{ id: `m-${m.id}`, y: s.y + shift }] : []; }), `${l.top} ${l.viewH} ${rowH} ${JSON.stringify(query)}`);
  const cur = l.cursor, curId = cur && 'row' in cur ? l.row(cur.row)?.id : undefined;

  const hit = (e: { target: EventTarget }) => { const el = (e.target as HTMLElement).closest<HTMLElement>('[data-index]'); return el ? Number(el.dataset.index) : -1; };
  const down = (e: React.PointerEvent) => {
    const i = hit(e); if (i < 0) return;
    const id = l.row(i)?.id;
    // A plain press on something already selected waits for the click, so a group of messages can be dragged.
    if (id !== undefined && picked.has(id) && !mod(e) && !e.shiftKey) { if (l.auto) void l.pick({ row: i }, picked.size > 1 ? 'focus' : 'only', id); return; }
    if (e.button === 2) { void l.pick({ row: i }, 'only', id); return; }
    if (e.button === 0) void l.pick({ row: i }, e.shiftKey ? (mod(e) ? 'add' : 'range') : mod(e) ? 'toggle' : 'only', id).then(() => l.reveal());
  };
  const click = (e: React.MouseEvent) => { const i = hit(e), id = i < 0 ? undefined : l.row(i)?.id; if (id !== undefined && picked.size > 1 && picked.has(id) && !mod(e) && !e.shiftKey) void l.pick({ row: i }, 'only', id); };
  const menu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (e.type === 'contextmenu' && hit(e) < 0 && !(e.target as HTMLElement).matches('[role=listbox]')) return;
    const t = act.selected(); if (!t.ids.length) return;
    let point = { x: e.clientX, y: e.clientY };
    if (hit(e) < 0) { const r = document.getElementById(`m-${get().focused}`)?.getBoundingClientRect(); if (r) point = { x: r.left + 24, y: r.top + r.height / 2 }; }
    openMenu(point, act.messageMenu(t));
  };
  const drag = (e: React.DragEvent) => {
    const i = hit(e), m = i < 0 ? undefined : l.row(i); if (!m) { e.preventDefault(); return; }
    const t = picked.has(m.id) ? act.selected() : act.only(m);
    e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('application/x-lookout-messages', JSON.stringify(t.ids));
    const ghost = document.createElement('div'); ghost.className = 'mw-drag-ghost'; ghost.textContent = t.ids.length === 1 ? subjectOf(m) : `${count(t.ids.length)} messages`;
    document.body.append(ghost); e.dataTransfer.setDragImage(ghost, 12, 12); setTimeout(() => ghost.remove());
  };

  const sort = SORTS.find(s => s.id === query.sort)!, setSort = (id: MessageSort) => setQuery(query.sort === id ? { desc: !query.desc } : { sort: id, desc: id === 'date' || id === 'size' });
  const col = (id: MessageSort, cls: string, label = SORTS.find(s => s.id === id)!.label) => <button type="button" className={cls} aria-label={`Sort by ${label}`} onClick={() => setSort(id)}>{label}{query.sort === id && <Icon name={query.desc ? 'arrow_sort_down' : 'arrow_sort_up'} size={12} />}</button>;
  const other = query.filter !== 'all' && query.filter !== 'unread';
  return <section className="mw-list-pane" ref={pane} aria-label="Message list">
    <div className="mw-list-head">
      <div role="group" aria-label="Show" className="mw-list-tabs">
        <button type="button" aria-pressed={!other && query.filter === 'all'} onClick={() => setQuery({ filter: 'all' })}>All</button>
        <button type="button" aria-pressed={query.filter === 'unread'} onClick={() => setQuery({ filter: 'unread' })}>Unread</button>
        {other && <button type="button" aria-pressed onClick={() => setQuery({ filter: 'all' })} title="Clear this filter">{filterItems().map(f => f !== 'separator' && f.checked && f.label)}<Icon name="dismiss" size={12} /></button>}
      </div>
      <button type="button" className="mw-list-sort" aria-haspopup="menu" onClick={e => openMenu(e.currentTarget, sortItems())}><span>By {sort.label}</span> <Icon name={query.desc ? 'arrow_down' : 'arrow_up'} size={14} /></button>
    </div>
    {wide && <div className="mw-cols" aria-hidden={!l.total}><span className="mw-c-marks" />{col('from', 'mw-c-from')}{col('subject', 'mw-c-subject')}{col('date', 'mw-c-date', 'Received')}{col('size', 'mw-c-size')}<span className="mw-c-flag"><Icon name="flag" size={12} /></span></div>}
    <div className="mw-list-scroll" ref={box} data-pane="list" role="listbox" aria-multiselectable tabIndex={0} aria-label={query.search ? 'Search results' : `Messages in ${folder?.name ?? 'All Inboxes'}`} aria-activedescendant={curId !== undefined ? `m-${curId}` : cur && 'head' in cur ? `g-${cur.head}` : undefined} aria-busy={!l.layout}
      onKeyDown={e => { if (listKey(e)) e.stopPropagation(); }} onPointerDown={down} onClick={click} onDoubleClick={e => { const m = l.row(hit(e)); if (m) act.openInWindow(m); }} onContextMenu={menu} onDragStart={drag}>
      <div className="mw-list-inner" style={{ height: map.height }}>
        {spots.map(s => {
          if (s.kind === 'head') { const b = l.geo.blocks[s.group]!; return <div key={`g${b.key}`} id={`g-${s.group}`} role="option" aria-selected={!!cur && 'head' in cur && cur.head === s.group} aria-expanded={b.open} aria-label={`${b.label}, ${count(b.count)}`} className={`mw-group${cur && 'head' in cur && cur.head === s.group ? ' mw-cursor' : ''}`} style={{ top: s.y + shift, height: headH }} onClick={() => l.toggleGroup(s.group)}>
            <Icon name="chevron_right" size={12} /><span>{b.label}</span>{!b.open && <span className="mw-num"> ({count(b.count)})</span>}</div>; }
          const m = l.row(s.index), y = s.y + shift;
          return m ? <Row key={m.id} m={m} index={s.index} total={l.total} y={y} h={rowH} wide={wide} selected={picked.has(m.id)} cursor={m.id === curId} avatar={density === 'roomy' && !wide} toMe={toMe} cats={cats} />
            : <div key={`s${s.index}`} className="mw-row mw-skeleton" style={{ top: y, height: rowH }} aria-hidden="true"><i /><i /><i /></div>;
        })}
        {!l.layout && Array.from({ length: Math.ceil(l.viewH / rowH) }, (_, i) => <div key={i} className="mw-row mw-skeleton" style={{ top: headH + i * rowH, height: rowH }} aria-hidden="true"><i /><i /><i /></div>)}
      </div>
      {l.layout && !l.total && <Empty error={l.error} syncing={accounts.some(a => a.status.state === 'syncing') && !!folder && !badge(folder) && !folder.total} role={role ?? (query.folder === 'inboxes' ? 'inbox' : null)} />}
    </div>
    <span className="sr" role="status">{l.layout && l.q.search ? `${count(l.total)} results` : ''}</span>
  </section>;
}

function Empty({ error, syncing, role }: { error: string; syncing: boolean; role: string | null }) {
  const q = useStore(s => s.query), nobody = useStore(s => !s.accounts.some(isMailbox));
  if (nobody && !error && !q.search) return <div className="mw-empty"><Icon name="mail_add" size={48} /><strong>No email account yet</strong><p>Add your email address, and your mail shows up here.</p><button type="button" className="btn primary" onClick={() => openDialog('add-account')}>Add account</button></div>;
  const [icon, title, text] = error ? ['warning', "The list couldn't be loaded", error]
    : q.search ? ['search', 'No results', q.scope === 'all' ? 'Try fewer words, or check the spelling.' : 'Try fewer words, or search all mailboxes.']
    : syncing ? ['arrow_sync', 'Getting your mail…', 'Messages will appear here as they arrive.']
    : q.filter === 'unread' ? ['mail_read', 'Nothing unread', "You're up to date here."]
    : q.filter !== 'all' ? ['filter', 'No matching messages', 'Nothing in this folder fits the filter.']
    : role === 'inbox' ? ['checkmark_circle', 'All done for the day', 'Your inbox is empty.']
    : ['folder_open', "There's nothing here", 'This folder is empty.'];
  return <div className="mw-empty"><Icon name={icon!} size={48} /><strong>{title}</strong><p>{text}</p>
    {error ? <button type="button" className="btn" onClick={() => void list.open(get().query)}>Try again</button> : q.filter !== 'all' && !q.search ? <button type="button" className="btn" onClick={() => setQuery({ filter: 'all' })}>Show all messages</button> : q.search && q.scope !== 'all' ? <button type="button" className="btn" onClick={() => setQuery({ scope: 'all' })}>Search all mailboxes</button> : null}</div>;
}
