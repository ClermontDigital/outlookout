import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { direction } from '../../shared/direction.ts';
import { finder, type SearchWord } from '../../shared/found.ts';
import type { Category, MessageRow, MessageSort } from '../../shared/types.ts';
import { mod } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { useArrive, useGlide } from '../lib/motion.ts';
import { get, openDialog, useStore } from '../lib/store.ts';
import { Avatar, openMenu, type MenuItem } from '../lib/ui.tsx';
import * as act from './actions.ts';
import { badge, folderById, isMailbox } from './folders.ts';
import { dueText, isOverdue } from './followup.ts';
import { bytes, count, fullTime, listTime, plural, senderOf, subjectOf, topicOf, whenText, wideTime } from './format.ts';
import { ScrollMap } from './geometry.ts';
import { listKey } from './keys.ts';
import { leaveSearch, list, setQuery, useMailList } from './list.ts';
import { conversations, filterItems } from './tabs.ts';

const ROW = { compact: 50, normal: 62, roomy: 76 }, LINE = { compact: 26, normal: 32, roomy: 40 }, WITHIN = { compact: 22, normal: 26, roomy: 32 };
const WIDE = 760;
const SORTS: { id: MessageSort; label: string; down: string; up: string }[] = [
  { id: 'date', label: 'Date', down: 'Newest on top', up: 'Oldest on top' }, { id: 'from', label: 'From', down: 'Z to A', up: 'A to Z' },
  { id: 'subject', label: 'Subject', down: 'Z to A', up: 'A to Z' }, { id: 'size', label: 'Size', down: 'Largest on top', up: 'Smallest on top' }];
export const Chip = ({ c, name }: { c?: Category; name: string }) => <span className="mw-chip" title={name} style={{ '--chip': c?.color ?? 'var(--text3)' } as React.CSSProperties}>{name}</span>;

function sortItems(): MenuItem[] {
  const q = get().query, now = SORTS.find(s => s.id === q.sort)!, c = conversations();
  return [{ label: q.search ? `${c.label} (not in search results)` : q.sort === 'date' ? c.label : `${c.label} (sorted by date)`, icon: c.icon, checked: c.active, disabled: c.disabled, run: c.run }, 'separator', ...SORTS.map(s => ({ label: s.label, checked: s.id === q.sort, run: () => setQuery({ sort: s.id, desc: s.id === 'date' || s.id === 'size' }) })), 'separator',
    { label: now.down, checked: q.desc, run: () => setQuery({ desc: true }) }, { label: now.up, checked: !q.desc, run: () => setQuery({ desc: false }) }, 'separator', { label: 'Filter', icon: 'filter', items: filterItems() }];
}

const quick = (label: string, icon: string, run: () => void, filled = false, cls = '') =>
  <button type="button" tabIndex={-1} className={`icon-btn ${cls}`} aria-label={label} title={label} onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }} onClick={e => { e.stopPropagation(); run(); }} onDoubleClick={e => e.stopPropagation()}><Icon name={icon} filled={filled} size={16} /></button>;

/** Marks the words that were searched for, in the parts of a message they were looked for in. */
type Marks = Record<'who' | 'subject' | 'preview', ReturnType<typeof finder>>;
const marksFor = (words: SearchWord[], toMe: boolean): Marks => {
  const of = (...fields: SearchWord['field'][]) => finder(words.filter(w => fields.includes(w.field)));
  return { who: of('', toMe ? 'to' : 'from'), subject: of('', 'subject'), preview: of('', 'body') };
};
function marked(text: string, find?: Marks['who']) {
  const spots = find?.(text); if (!spots?.length) return text;
  return [...spots.flatMap(([a, b], i) => [text.slice(i ? spots[i - 1]![1] : 0, a), <mark key={a}>{text.slice(a, b)}</mark>]), text.slice(spots.at(-1)![1])];
}
const pathOf = (id: number) => { const names: string[] = []; for (let f = folderById(id); f && names.length < 50; f = folderById(f.parentId)) names.unshift(f.name); return names.join(' / '); };

/** The element of a row. The newest message of an open conversation is on two of them. */
const domId = (m: MessageRow) => `${m.within ? 'w' : 'm'}-${m.id}`;

const Row = memo(function Row({ m, index, nth, of, level, y, h, wide, selected, cursor, avatar, toMe, cats, marks: k, place, open }: { m: MessageRow; index: number; /** Its place among those at its level, and how many those are. */ nth: number; of: number; /** Among conversations: 2 for one of those, 3 for a message below it. */ level?: number; y: number; h: number; wide: boolean; selected: boolean; cursor: boolean; avatar: boolean; toMe: boolean; cats: Category[]; marks?: Marks; /** The folder it's in, when that isn't clear from the list. */ place?: string; /** For a conversation. */ open?: boolean }) {
  // One row for a whole conversation tells about all of it, and otherwise about its newest message.
  const c = m.conversation, t = act.only(m), sender = toMe && !m.within?.elsewhere ? m.to || '(No recipient)' : senderOf(m), who = c?.people.join('; ') || sender, goes = m.sendAt && m.sendAt > Date.now() ? `Goes ${whenText(m.sendAt)}` : '';
  const all = c ? c.ids.length + c.others : 0, unread = c ? c.unread : m.isRead ? 0 : 1, flagged = c ? c.flagged.length > 0 : m.flag === 1, done = !flagged && (c ? c.done.length > 0 : m.flag === 2), important = c ? c.important > 0 : m.importance === 2, attached = c ? c.attachments > 0 : m.hasAttachments, categories = c ? Object.keys(c.categories) : m.categories;
  const subject = c ? topicOf(m) || '(No subject)' : subjectOf(m);
  const line = goes ? <span className="mw-goes"><Icon name="mail_clock" size={14} /><span>{goes}</span></span> : marked(m.preview, k?.preview);
  const marks = <>
    {important && <Icon name="important" filled size={14} className="mw-is-high" />}{!c && m.importance === 0 && <Icon name="arrow_down" size={14} className="mw-is-low" />}
    {(m.isAnswered || m.isForwarded) && <Icon name={m.isForwarded && !m.isAnswered ? 'arrow_forward' : 'arrow_reply'} size={14} className="mw-is-replied" />}
    {attached && <Icon name="attach" size={14} />}
  </>;
  const now = Date.now(), late = isOverdue(m, now), due = m.flag === 1 && m.flagDue !== null ? dueText(m.flagDue, now) : '';
  const flag = flagged ? <Icon name="flag" filled size={14} className="mw-is-flag" /> : done ? <Icon name="checkmark" size={14} className="mw-is-done" /> : null;
  const chips = categories.slice(0, wide ? 2 : 3).map(n => wide ? <Chip key={n} name={n} c={cats.find(c => c.name === n)} /> : <i key={n} className="mw-dot" title={n} style={{ background: cats.find(c => c.name === n)?.color ?? 'var(--text3)' }} />);
  const label = [c ? `Conversation, ${plural(all, 'message')}` : '', c ? unread ? `${count(unread)} unread` : '' : unread ? 'Unread' : '', flagged ? due ? `Flagged, ${late ? 'overdue' : 'due'}: ${due}` : 'Flagged' : done ? 'Follow-up complete' : '', important ? 'High importance' : '', who, subject, goes, attached ? 'Has attachments' : '', m.isAnswered ? 'Replied' : m.isForwarded ? 'Forwarded' : '', fullTime(m.received), place && `in ${place}`, c?.others ? `${count(c.others)} in other folders` : '', ...categories].filter(Boolean).join(', ');
  const where = place && <span className="mw-in" title={pathOf(m.folderId)}>{place}</span>;
  const size = c && <span className="mw-size mw-num" title={c.others ? `${plural(all, 'message')}, ${count(c.others)} of them in other folders` : plural(all, 'message')}>{count(all)}</span>, news = c && unread > 0 && <span className="mw-news mw-num" title={`${count(unread)} unread`}>({count(unread)})</span>;
  const dues = due && <span className={late ? 'mw-due mw-late' : 'mw-due'} title={late ? `Overdue since ${due}` : `Due: ${due}`}>{due}</span>;
  return <div id={domId(m)} data-index={index} role={level ? 'treeitem' : 'option'} aria-level={level} aria-selected={selected} aria-posinset={nth + 1} aria-setsize={of} aria-label={label} aria-expanded={c ? open : undefined}
    className={`mw-row${wide ? ' mw-wide' : ''}${m.within ? ' mw-within' : ''}${unread ? ' mw-unread' : ''}${selected ? ' mw-sel' : ''}${cursor ? ' mw-cursor' : ''}`} style={{ top: y, height: h }} draggable>
    {c && <span className="mw-twist" title={open ? 'Close this conversation' : 'Show all messages in this conversation'}><Icon name="chevron_right" size={12} /></span>}
    {wide ? <>
      <span className="mw-c-marks">{marks}</span>{c ? <span className="mw-c-from mw-c-all"><span dir={direction(who)}>{who}</span>{size}</span> : <span className="mw-c-from" dir={direction(who)}>{marked(who, k?.who)}</span>}<span className="mw-c-subject"><span dir={direction(m.within ? m.preview : m.subject)}>{!m.within && <><b>{marked(subject, k?.subject)}</b> {news && <>{news} </>}</>}<bdi className="mw-preview">{line}</bdi></span><span className="mw-c-cats">{due && <span className={late ? 'mw-due mw-late' : 'mw-due'}>{late ? `Overdue: ${due}` : `Due: ${due}`}</span>}{chips}</span>{where}</span>
      <span className="mw-c-date mw-num">{wideTime(m.received)}</span><span className="mw-c-size mw-num">{bytes(m.size)}</span><span className="mw-c-flag">{flag}</span>
    </> : m.within ? <>
      <span className="mw-from" dir={direction(who)}>{who}</span><span className="mw-preview" dir={direction(goes ? '' : m.preview)}>{m.isDraft && <em>[Draft] </em>}{line}</span>
      {chips.length > 0 && <span className="mw-dots">{chips}</span>}<span className="mw-marks">{marks}{dues}{flag}</span>{where}<time className="mw-num" title={fullTime(m.received)}>{listTime(m.received)}</time>
    </> : <>
      {avatar && <Avatar name={sender} address={toMe ? m.to : m.fromAddr} size={34} />}
      <span className="mw-lines">
        <span className="mw-l1"><span className="mw-from" dir={direction(who)}>{marked(who, k?.who)}</span>{size}<span className="mw-marks">{marks}{dues}{flag}</span></span>
        <span className="mw-l2"><span className="mw-subject" dir={direction(subject)}>{m.isDraft && <em>[Draft] </em>}{marked(subject, k?.subject)}</span>{news}{chips.length > 0 && <span className="mw-dots">{chips}</span>}<time className="mw-num" title={fullTime(m.received)}>{listTime(m.received)}</time></span>
        {where ? <span className="mw-l3 mw-l3-in"><span className="mw-preview" dir={direction(goes ? '' : m.preview)}>{line}</span>{where}</span> : <span className="mw-l3 mw-preview" dir={direction(goes ? '' : m.preview)}>{line || <>&nbsp;</>}</span>}
      </span></>}
    <span className="mw-quick">{quick(unread ? 'Mark as read' : 'Mark as unread', unread ? 'mail_read' : 'mail_unread', () => act.setRead(t, unread > 0))}
      {quick(flagged ? 'Mark complete' : c ? 'Flag the newest message' : 'Flag this message', 'flag', () => act.cycleFlag(t), flagged, flagged ? 'mw-is-flag' : '')}{quick(c && c.ids.length > 1 ? `Delete ${plural(c.ids.length, 'message')}` : 'Delete', 'delete', () => void act.remove(t))}</span>
  </div>;
});

export function MessageList() {
  const l = useMailList();
  const query = useStore(s => s.query), selection = useStore(s => s.selection), density = useStore(s => s.settings.density), cats = useStore(s => s.categories), grouped = useStore(s => s.settings.conversations), elsewhere = useStore(s => s.settings.conversationsElsewhere), folders = useStore(s => s.folders), accounts = useStore(s => s.accounts);
  const box = useRef<HTMLDivElement>(null), pane = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 330, h: 600 });
  const [, redraw] = useState(0);
  const wide = size.w >= WIDE, rowH = (wide ? LINE : ROW)[density], headH = wide ? 28 : 30, lineH = (wide ? LINE : WITHIN)[density];
  const view = l.viewH, map = useMemo(() => new ScrollMap(l.geo.height, view), [l.geo, view]);
  // `last` is where the scrollbar is; `shift` turns list positions into positions inside the scrolled element.
  const at = useRef({ last: 0, shift: 0, idle: 0, first: -1, end: -1 });

  useEffect(() => { void list.open(query); }, [query, grouped, elsewhere]);
  useLayoutEffect(() => {
    const o = new ResizeObserver(() => { const el = box.current!; if (el.clientHeight) setSize(s => { const n = { w: pane.current!.clientWidth, h: el.clientHeight }; return n.w === s.w && n.h === s.h ? s : n; }); });
    o.observe(box.current!); return () => o.disconnect();
  }, []);
  useLayoutEffect(() => { list.resize(size.h, rowH, headH, lineH); }, [size.h, rowH, headH, lineH]);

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
  useEffect(() => { let day = new Date().getDate(); const t = setInterval(() => { redraw(n => n + 1); if (day !== (day = new Date().getDate())) list.changed(); /* Today has become Yesterday */ }, 60_000); return () => clearInterval(t); }, []);

  const picked = useMemo(() => new Set(selection), [selection]);
  const folder = folders.find(f => f.id === query.folder), role = folder?.role, toMe = role === 'sent' || role === 'drafts' || role === 'outbox';
  const found = l.q.search ? l.layout?.found : undefined, words = found?.words.length ? JSON.stringify(found.words) : '';
  const marks = useMemo(() => words ? marksFor(JSON.parse(words) as SearchWord[], toMe) : undefined, [words, toMe]);
  // With conversations the list is a tree, as only that has levels and things that open: a date, the conversations under it, and their messages.
  const tree = !!l.q.conversations, rank = (m: MessageRow, i: number) => {
    if (!tree) return { nth: i, of: l.total };
    const b = l.geo.blocks[l.geo.groupOf(i)]!; if (m.within) return { nth: i - b.start, of: b.count, level: 3 };
    return { nth: i - (l.layout!.opened ?? []).reduce((n, o) => o.row < i ? n + o.lines : n, 0), of: l.layout!.conversations ?? l.total, level: 2 };
  };
  const placeOf = (m: MessageRow) => m.within?.elsewhere || l.q.search && ((l.q.scope ?? 'folder') !== 'folder' || (l.q.folder !== 'inboxes' && m.folderId !== l.q.folder)) ? folders.find(f => f.id === m.folderId)?.name : undefined;
  const spots = l.geo.spots(l.top - 240, l.top + l.viewH + 240), shift = at.current.shift;
  useArrive(box, `${query.folder} ${query.filter} ${query.sort} ${query.desc}`, el => [el.firstElementChild!]);
  useGlide(spots.flatMap(s => { const m = s.kind === 'head' ? undefined : l.row(s.index); return m ? [{ id: domId(m), y: s.y + shift }] : []; }), `${l.top} ${l.viewH} ${rowH} ${!!l.q.conversations} ${JSON.stringify(query)}`);
  const cur = l.cursor, curRow = cur && 'row' in cur ? l.row(cur.row) : undefined;
  // A conversation is selected once all its messages are. Of an open one with a single message here, that message can be selected by itself.
  const chosen = (m: MessageRow) => { const c = m.conversation; return !c ? picked.has(m.id) : c.ids.every(i => picked.has(i)) && !(c.ids.length === 1 && curRow?.within?.id === c.id); };

  const hit = (e: { target: EventTarget }) => { const el = (e.target as HTMLElement).closest<HTMLElement>('[data-index]'); return el ? Number(el.dataset.index) : -1; };
  const arrow = (e: { target: EventTarget }) => (e.target as HTMLElement).closest('.mw-twist') ? l.row(hit(e))?.conversation : undefined;
  const down = (e: React.PointerEvent) => {
    const i = hit(e); if (i < 0 || e.button === 0 && arrow(e)) return;
    const m = l.row(i), id = m?.id;
    // A plain press on something already selected waits for the click, so a group of messages can be dragged.
    if (m && chosen(m) && !mod(e) && !e.shiftKey) { void l.pick({ row: i }, picked.size > 1 ? 'focus' : 'only', id); return; }
    if (e.button === 2) { void l.pick({ row: i }, 'only', id); return; }
    if (e.button === 0) void l.pick({ row: i }, e.shiftKey ? (mod(e) ? 'add' : 'range') : mod(e) ? 'toggle' : 'only', id).then(() => l.reveal());
  };
  const click = (e: React.MouseEvent) => {
    const i = hit(e), m = i < 0 ? undefined : l.row(i), c = arrow(e); if (c) { l.expand(c.id, !l.isOpen(c.id)); return; }
    if (m && picked.size > 1 && chosen(m) && !mod(e) && !e.shiftKey) void l.pick({ row: i }, 'only', m.id);
  };
  const menu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (e.type === 'contextmenu' && hit(e) < 0 && !(e.target as HTMLElement).matches('[role=listbox]')) return;
    const t = act.selected(); if (!t.ids.length) return;
    let point = { x: e.clientX, y: e.clientY };
    if (hit(e) < 0) { const r = document.getElementById(curRow ? domId(curRow) : `m-${get().focused}`)?.getBoundingClientRect(); if (r) point = { x: r.left + 24, y: r.top + r.height / 2 }; }
    openMenu(point, act.messageMenu(t));
  };
  const drag = (e: React.DragEvent) => {
    const i = hit(e), m = i < 0 ? undefined : l.row(i); if (!m) { e.preventDefault(); return; }
    const t = chosen(m) ? act.selected() : act.only(m);
    e.dataTransfer.effectAllowed = 'copyMove'; e.dataTransfer.setData('application/x-outlookout-messages', JSON.stringify(t.ids));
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
    {wide && <div className={`mw-cols${l.q.conversations ? ' mw-grouped' : ''}`} aria-hidden={!l.total}><span className="mw-c-marks" />{col('from', 'mw-c-from')}{col('subject', 'mw-c-subject')}{col('date', 'mw-c-date', 'Received')}{col('size', 'mw-c-size')}<span className="mw-c-flag"><Icon name="flag" size={12} /></span></div>}
    {found && l.total > 0 && (found.notes.length > 0 || found.aside > 0) && <div className="mw-list-note">{found.notes.map(n => <p key={n}><Icon name="info" size={14} /><span>{n}</span></p>)}
      {found.aside > 0 && <p><span>{plural(found.aside, 'more result')} in Junk Email and Deleted Items.</span> <button type="button" className="mw-link" onClick={() => setQuery({ everywhere: true })}>Show</button></p>}</div>}
    <div className={`mw-list-scroll${l.q.conversations ? ' mw-grouped' : ''}`} ref={box} data-pane="list" role={tree ? 'tree' : 'listbox'} aria-multiselectable tabIndex={0} aria-label={query.search ? 'Search results' : `Messages in ${folder?.name ?? 'All Inboxes'}`} aria-activedescendant={curRow ? domId(curRow) : cur && 'head' in cur ? `g-${cur.head}` : undefined} aria-busy={!l.layout}
      onKeyDown={e => { if (e.key === 'Escape' && query.search) { e.preventDefault(); e.stopPropagation(); leaveSearch(); } else if (listKey(e)) e.stopPropagation(); }} onPointerDown={down} onClick={click} onDoubleClick={e => { const m = l.row(hit(e)); if (m && !arrow(e)) act.openInWindow(m); }} onContextMenu={menu} onDragStart={drag}>
      <div className="mw-list-inner" style={{ height: map.height }}>
        {spots.map(s => {
          if (s.kind === 'head') { const b = l.geo.blocks[s.group]!; return <div key={`g${b.key}`} id={`g-${s.group}`} role={tree ? 'treeitem' : 'option'} aria-level={tree ? 1 : undefined} aria-selected={!!cur && 'head' in cur && cur.head === s.group} aria-expanded={b.open} aria-label={`${b.label}, ${count(b.shown)}`} className={`mw-group${cur && 'head' in cur && cur.head === s.group ? ' mw-cursor' : ''}`} style={{ top: s.y + shift, height: headH }} onClick={() => l.toggleGroup(s.group)}>
            <Icon name="chevron_right" size={12} /><span>{b.label}</span>{!b.open && <span className="mw-num"> ({count(b.shown)})</span>}</div>; }
          const m = l.row(s.index), y = s.y + shift;
          return m ? <Row key={domId(m)} m={m} index={s.index} {...rank(m, s.index)} y={y} h={l.geo.heightOf(s.index)} wide={wide} open={m.conversation && l.isOpen(m.conversation.id)} selected={chosen(m) || !!m.conversation && !m.conversation.open && m.conversation.ids.some(i => picked.has(i))} cursor={m === curRow} avatar={density === 'roomy' && !wide} toMe={toMe} cats={cats} marks={marks} place={placeOf(m)} />
            : <div key={`s${s.index}`} className="mw-row mw-skeleton" style={{ top: y, height: l.geo.heightOf(s.index) }} aria-hidden="true"><i /><i /><i /></div>;
        })}
        {!l.layout && Array.from({ length: Math.ceil(l.viewH / rowH) }, (_, i) => <div key={i} className="mw-row mw-skeleton" style={{ top: headH + i * rowH, height: rowH }} aria-hidden="true"><i /><i /><i /></div>)}
      </div>
      {l.layout && !l.total && <Empty error={l.error} syncing={accounts.some(a => a.status.state === 'syncing') && !!folder && !badge(folder) && !folder.total} role={role ?? (query.folder === 'inboxes' ? 'inbox' : null)} />}
    </div>
    <span className="sr" role="status">{l.layout && l.q.search ? [plural(l.total, 'result'), ...found?.notes ?? []].join('. ') : ''}</span>
  </section>;
}

function Empty({ error, syncing, role }: { error: string; syncing: boolean; role: string | null }) {
  const q = useStore(s => s.query), found = q.search ? list.layout?.found : undefined, aside = found?.aside ?? 0, nobody = useStore(s => !s.accounts.some(isMailbox));
  if (nobody && !error && !q.search) return <div className="mw-empty"><Icon name="mail_add" size={48} /><strong>No email account yet</strong><p>Add your email address, and your mail shows up here.</p><button type="button" className="btn primary" onClick={() => openDialog('add-account')}>Add account</button></div>;
  const [icon, title, text] = error ? ['warning', "The list couldn't be loaded", error]
    : found?.notes.length || aside ? ['search', 'No results', [...found!.notes, ...(aside ? [`${plural(aside, 'message')} in Junk Email and Deleted Items ${aside === 1 ? 'matches' : 'match'}.`] : [])].join(' ')]
    : q.search ? ['search', 'No results', q.scope === 'all' ? 'Try fewer words, or check the spelling.' : 'Try fewer words, or search all mailboxes.']
    : syncing ? ['arrow_sync', 'Getting your mail…', 'Messages will appear here as they arrive.']
    : q.filter === 'unread' ? ['mail_read', 'Nothing unread', "You're up to date here."]
    : q.filter !== 'all' ? ['filter', 'No matching messages', 'Nothing in this folder fits the filter.']
    : role === 'inbox' ? ['checkmark_circle', 'All done for the day', 'Your inbox is empty.']
    : ['folder_open', "There's nothing here", 'This folder is empty.'];
  return <div className="mw-empty"><Icon name={icon!} size={48} /><strong>{title}</strong><p>{text}</p>
    {error ? <button type="button" className="btn" onClick={() => void list.open(get().query)}>Try again</button> : q.filter !== 'all' && !q.search ? <button type="button" className="btn" onClick={() => setQuery({ filter: 'all' })}>Show all messages</button> : aside ? <button type="button" className="btn" onClick={() => setQuery({ everywhere: true })}>Show {aside === 1 ? 'it' : 'them'}</button> : q.search && q.scope !== 'all' ? <button type="button" className="btn" onClick={() => setQuery({ scope: 'all' })}>Search all mailboxes</button> : null}</div>;
}
