import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { direction } from '../../shared/direction.ts';
import type { Address, Answer, AttachmentInfo, MessageDetail, MessageRow } from '../../shared/types.ts';
import { Answers, SAID } from '../calendar/Answers.tsx';
import { call, on } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { useArrive } from '../lib/motion.ts';
import { attempt, get, saveSettings, set, toast, useStore } from '../lib/store.ts';
import { findTheme } from '../lib/theme.ts';
import { Avatar, Button, openMenu, type MenuItem } from '../lib/ui.tsx';
import { askWhen } from '../dialogs/outbox.ts';
import * as act from './actions.ts';
import { folderById } from './folders.ts';
import { followText, isOverdue } from './followup.ts';
import { bytes, clock, count, fullTime, nameOf, plural, senderOf, span, subjectOf, whenText } from './format.ts';
import { FindBar } from './FindBar.tsx';
import { readingKey } from './keys.ts';
import { list, useMailList } from './list.ts';
import { Chip } from './MessageList.tsx';
import { Person } from './person.tsx';

const recent = new Map<number, MessageDetail>();
const keep = (d: MessageDetail) => { recent.delete(d.id); recent.set(d.id, d); if (recent.size > 40) recent.delete(recent.keys().next().value!); };

/** A message's details, kept up to date. `body` goes up when a new version of the body is ready to show. */
export function useDetail(id: number | null) {
  const [state, setState] = useState<{ id: number | null; detail: MessageDetail | null; missing: boolean; error: string; body: number }>({ id: null, detail: null, missing: false, error: '', body: 0 });
  useEffect(() => {
    if (id === null) return;
    let live = true;
    const load = (bump = 0) => call('messages.get', id).then(d => { if (!live) return; if (d) keep(d); setState(s => ({ id, detail: d, missing: !d, error: '', body: s.body + bump })); },
      e => { if (live) setState(s => s.id === id ? { ...s, error: (e as Error).message } : { id, detail: null, missing: false, error: (e as Error).message, body: s.body }); }); // never another message under this one's name
    void load();
    const offs = [on('body-ready', e => { if (e.id === id) void load(1); }), on('messages', e => { const f = recent.get(id)?.folderId; if (f === undefined || e.folderIds.includes(f)) void load(); }), on('calendar', () => { if (recent.get(id)?.invite) void load(); }), on('engine', e => { if (e.state === 'ready') void load(); })];
    return () => { live = false; for (const off of offs) off(); };
  }, [id]);
  const mine = state.id === id;
  return { detail: mine ? state.detail : id === null ? null : recent.get(id) ?? null, missing: mine && state.missing, error: mine ? state.error : '', body: state.body };
}

/** While an arrow key is held down, wait for it to stop before loading each message. */
function useSettled(id: number | null) {
  const [shown, setShown] = useState(id), last = useRef(0);
  useEffect(() => {
    const quick = performance.now() - last.current > 160; last.current = performance.now();
    if (quick || id === null) { setShown(id); return; }
    const t = setTimeout(() => setShown(id), 110);
    return () => clearTimeout(t);
  }, [id]);
  return shown;
}

export function ReadingPane() {
  const l = useMailList(), selection = useStore(s => s.selection), seconds = useStore(s => s.settings.markReadSeconds);
  const id = l.shown(selection), shown = useSettled(id), auto = l.auto;
  useEffect(() => {
    if (id === null || auto || seconds < 0) return;
    const t = setTimeout(() => {
      const m = list.byId(id) ?? recent.get(id);
      if (!m || m.isRead || list.keepUnread === id) return;
      list.patch([id], { isRead: true });
      void call('messages.setRead', [id], true, true).catch(() => {});
    }, seconds * 1000);
    return () => clearTimeout(t);
  }, [id, auto, seconds]);
  if (selection.length > 1 && id === null) return <Many n={selection.length} />;
  if (id === null || shown === null) return <div className="mw-reading mw-none"><Icon name="mail" size={56} /><p>{l.total ? 'Select an item to read' : 'Nothing to read here'}</p></div>;
  return <Message id={shown} row={l.byId(shown)} />;
}

function Many({ n }: { n: number }) {
  const t = act.selected(), unread = act.anyUnread(t);
  return <div className="mw-reading mw-many" data-pane="reading" tabIndex={0} aria-label={`${count(n)} messages selected`}>
    <Icon name="mail_multiple" size={56} /><h2>{plural(n, 'message')} selected</h2>
    <div className="mw-many-actions">
      <Button icon="delete" onClick={() => void act.remove(t)}>Delete</Button><Button icon="archive" onClick={() => void act.archive(t)}>Archive</Button>
      <Button icon="arrow_forward" onClick={() => act.compose('forward', t)}>Forward</Button>
      <Button icon="folder_arrow_right" onClick={e => openMenu(e.currentTarget, act.moveMenu(t))}>Move</Button>
      <Button icon={unread ? 'mail_read' : 'mail_unread'} onClick={() => act.setRead(t, unread)}>{unread ? 'Mark as read' : 'Mark as unread'}</Button>
      <Button icon="flag" onClick={e => openMenu(e.currentTarget, act.flagItems(t))}>Follow up</Button><Button icon="tag" onClick={e => openMenu(e.currentTarget, act.categoryItems(t))}>Categorize</Button>
    </div>
    <button type="button" className="mw-link" onClick={() => { const f = get().focused; if (list.q.conversations && list.cursor) void list.pick(list.cursor); else if (f !== null) set({ selection: [f] }); }}>Cancel selection</button>
  </div>;
}

const Follow = ({ m }: { m: MessageRow }) => { const now = Date.now(), f = followText(m, now); return <>{f.text}{f.due && <> <span className={isOverdue(m, now) ? 'mw-late' : undefined}>{f.due}</span></>} {f.reminder}</>; };
const Bar = ({ icon, tone, children }: { icon: string; tone?: 'danger'; children: ReactNode }) => <div className={`mw-infobar${tone ? ` ${tone}` : ''}`} role="note"><Icon name={icon} size={16} /><div>{children}</div></div>;

function People({ label, all, accountId }: { label: string; all: Address[]; accountId: string }) {
  const [open, setOpen] = useState(false), show = open ? all : all.slice(0, 4);
  if (!all.length) return null;
  return <div className={`mw-people${open ? ' mw-open' : ''}`}><span className="mw-people-label">{label}</span><span className="selectable">{show.map((a, i) => <span key={i}><bdi><Person a={a} accountId={accountId} /></bdi>{i < show.length - 1 ? '; ' : ''}</span>)}</span>
    {all.length > 4 && <button type="button" className="mw-link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Show less' : `+${all.length - 4} more`}</button>}</div>;
}

const KINDS: [RegExp, string][] = [[/^image\//, 'image'], [/pdf/, 'document_pdf'], [/sheet|excel|csv/, 'document_table'], [/presentation|powerpoint/, 'slide_text'], [/word|text\//, 'document_text'], [/zip|compressed/, 'folder_zip'], [/^audio\//, 'music_note_2'], [/^video\//, 'video'], [/rfc822/, 'mail']];
function Attachments({ m }: { m: MessageDetail }) {
  const all = m.attachments.filter(a => !a.inline); if (!all.length) return null;
  const save = async (index: number | null) => { const p = await attempt(call('host.saveAttachment', m.id, index)); if (p) toast(`Saved to ${p}`); };
  const open = (a: AttachmentInfo) => void attempt(call('host.openAttachment', m.id, a.index));
  const menu = (a: AttachmentInfo): MenuItem[] => [{ label: 'Open', icon: 'open', disabled: a.blocked, run: () => open(a) }, { label: 'Save as…', icon: 'save', run: () => void save(a.index) }, ...(all.length > 1 ? [{ label: 'Save all attachments…', icon: 'arrow_download', run: () => void save(null) }] : [])];
  return <div className="mw-attachments" role="group" aria-label={plural(all.length, 'attachment')}>
    {all.map(a => <span key={a.index} className={`mw-attachment${a.blocked ? ' mw-blocked' : ''}`} onContextMenu={e => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY }, menu(a)); }}>
      <button type="button" title={a.blocked ? `${a.name}: this type of file could be unsafe, so save it first if you trust it.` : `Open ${a.name}`} onClick={e => a.blocked ? openMenu(e.currentTarget, menu(a)) : open(a)}>
        <Icon name={a.blocked ? 'shield' : KINDS.find(([r]) => r.test(a.mime))?.[1] ?? 'document'} size={24} /><span><b dir="auto">{a.name}</b><small>{a.blocked ? 'Save to open' : bytes(a.size)}</small></span></button>
      <button type="button" className="mw-more" aria-label={`Choices for ${a.name}`} aria-haspopup="menu" onClick={e => openMenu(e.currentTarget.parentElement!, menu(a))}><Icon name="chevron_down" size={12} /></button></span>)}
    {all.length > 1 && <button type="button" className="mw-link" onClick={() => void save(null)}><Icon name="arrow_download" size={16} /> Save all</button>}
  </div>;
}

const ANSWERED = { accepted: 'Accepted', tentative: 'Tentatively accepted', declined: 'Declined' };
function Invite({ m }: { m: MessageDetail }) {
  const i = m.invite!, off = i.method === 'CANCEL' || i.since === 'cancelled', open = i.method === 'REQUEST' && !i.since, id = i.eventId;
  const answer = async (a: Answer) => {
    const told = await attempt(call('invites.respond', m.id, a)); if (told === undefined) return;
    const who = get().accounts.find(x => x.id === m.accountId)?.kind !== 'local' && i.organizer;
    toast(!told ? 'That was your answer already.' : [`${ANSWERED[a]}.`, who && 'The organizer will be told.', a === 'declined' && id !== null && 'It’s no longer in your calendar.'].filter(Boolean).join(' '));
  };
  const remove = async () => { if (await attempt(call('events.delete', id!).then(() => true))) toast('Removed from your calendar', { action: { label: 'Undo', run: () => void attempt(call('events.restore', id!)) } }); };
  return <div className="mw-invite">
    <Icon name={off ? 'calendar_cancel' : 'calendar'} size={24} />
    <div className="mw-invite-when"><b className="mw-num">{span(i.start, i.end, i.allDay)}{i.recurring && ' (repeats)'}</b>{i.location && <span className="selectable">{i.location}</span>}
      {i.organizer && <span>Organized by {i.organizer}</span>}
      <strong role="status">{off ? i.method === 'CANCEL' ? 'This meeting has been cancelled.' : 'This meeting has since been cancelled.' : i.since === 'changed' ? 'A later message changed this meeting. Answer that one instead.' : open && i.answer ? SAID[i.answer] : ''}</strong></div>
    {open && <Answers said={i.answer} onAnswer={answer} />}
    {off && id !== null && <Button icon="delete" onClick={() => void remove()}>Remove from calendar</Button>}
    <button type="button" className="mw-link" onClick={() => void import('../calendar/store.ts').then(c => c.showDay(i.start, id))} hidden={!document.querySelector('.mw-main-window')}>Open calendar</button>
  </div>;
}

function Outbox({ m }: { m: MessageDetail }) {
  const o = m.outbox!;
  const recall = async () => { const d = await attempt(call('compose.recall', m.id)); if (d) void attempt(call('host.openCompose', d.id)); else if (d === null) toast('This message has already been sent.'); };
  const change = async () => { const at = await askWhen(o.sendAt); if (at !== null) { await attempt(call('compose.reschedule', m.id, at)); } };
  if (o.state === 'queued' && o.sendAt && o.sendAt > Date.now()) return <Bar icon="mail_clock">This message will be sent {whenText(o.sendAt)}. <button type="button" className="mw-link" onClick={() => void change()}>Change the time…</button> <button type="button" className="mw-link" onClick={() => void attempt(call('compose.reschedule', m.id, null))}>Send now</button> <button type="button" className="mw-link" onClick={() => void recall()}>Stop and edit</button></Bar>;
  const text = o.state === 'sending' ? 'This message is being sent now.' : o.state === 'queued' ? (o.error ? `This message is waiting to be sent. ${o.error}` : o.sendAfter > Date.now() ? `This message will be sent at ${clock(o.sendAfter)}.` : 'This message is waiting to be sent.')
    : o.state === 'failed' ? `This message wasn't sent. ${o.error ?? ''}` : o.error ?? 'The connection dropped while sending, so this may or may not have gone. Check Sent Items before trying again.';
  return <Bar icon={o.state === 'failed' || o.state === 'uncertain' ? 'warning' : 'mail_clock'} tone={o.state === 'failed' ? 'danger' : undefined}>{text} {o.state !== 'sending' && <>
    {o.state !== 'queued' && <><button type="button" className="mw-link" onClick={() => void attempt(call('compose.retry', m.id))}>{o.unclear && o.state === 'uncertain' ? 'Send anyway' : 'Send again'}</button> </>}<button type="button" className="mw-link" onClick={() => void recall()}>Stop and edit</button></>}</Bar>;
}

const withPictures = new Set<number>();
/** The message that was last here had the focus when it went. */
let left = false;

export function Message({ id, row, onGone }: { id: number; row?: MessageRow; onGone?: () => void }) {
  const { detail: d, missing, error, body } = useDetail(id);
  const settings = useStore(s => s.settings), cats = useStore(s => s.categories);
  const [, redraw] = useState(0), [find, setFind] = useState({ id: 0, asked: 0 }), [loaded, setLoaded] = useState(0);
  const page = useRef<HTMLElement>(null), marks = useSyncExternalStore(list.subscribe, () => list.marks);
  useArrive(page, id, el => el.children, { from: .25, ms: 160, still: true });
  useEffect(() => on('command', e => { if (e.command === 'find' && page.current?.querySelector('iframe')?.checkVisibility() && !document.querySelector('dialog[open]')) setFind(f => ({ id, asked: f.asked + 1 })); }), [id]);
  const m = d ? { ...d, ...(row ? { isRead: row.isRead, flag: row.flag, flagStart: row.flagStart, flagDue: row.flagDue, remindAt: row.remindAt, categories: row.categories } : {}) } : row;
  // While another folder opens there may be no message for a moment. The focus comes back with the next one.
  const here = !!m && !missing;
  useLayoutEffect(() => {
    if (!here) return;
    const el = page.current; if (left && document.activeElement === document.body) el?.focus({ preventScroll: true });
    left = false;
    return () => { left = !!el?.contains(document.activeElement); };
  }, [here]);
  if (missing) return <div className="mw-reading mw-none"><Icon name="mail_dismiss" size={56} /><p>This message has been moved or deleted.</p></div>;
  if (!m) return <div className="mw-reading mw-none">{error ? <><Icon name="warning" size={48} /><p>{error}</p></> : null}</div>;
  const t: act.Target = { ...act.only(m), gone: onGone }, junk = folderById(m.folderId)?.role === 'junk';
  const pictures = withPictures.has(id) || (settings.remoteImages === 'always' && !junk), dark = findTheme(settings).base === 'dark';
  const query = [pictures && 'images=1', dark && 'dark=1', body && `v=${body}`, marks].filter(Boolean).join('&'), zoom = settings.zoom > 0 ? settings.zoom : 100;
  const showPictures = () => { withPictures.add(id); redraw(n => n + 1); };
  const respond = [['Reply', 'arrow_reply', 'reply'], ['Reply All', 'arrow_reply_all', 'replyAll'], ['Forward', 'arrow_forward', 'forward']] as const;
  return <article ref={page} className="mw-reading" data-pane="reading" tabIndex={0} aria-label={`${subjectOf(m)}, from ${senderOf(m)}`} onKeyDown={e => readingKey(e, id)}>
    <header className="mw-msg-head">
      <div className="mw-msg-title"><h1 className="selectable" dir={direction(m.subject)} title={subjectOf(m)}>{subjectOf(m)}</h1>{m.importance === 2 && <span className="mw-is-high" title="High importance"><Icon name="important" filled /></span>}</div>
      {m.categories.length > 0 && <div className="mw-msg-cats">{m.categories.map(n => <Chip key={n} name={n} c={cats.find(c => c.name === n)} />)}</div>}
      <div className="mw-msg-who">
        <Avatar name={senderOf(m)} address={m.fromAddr} size={40} />
        <div className="mw-msg-people">
          <div className="mw-msg-from selectable" title={m.fromAddr || undefined}><b dir={direction(senderOf(m))}><Person a={{ name: m.fromName, address: m.fromAddr }} accountId={m.accountId}>{senderOf(m)}</Person></b>{m.fromName && m.fromAddr && <span> &lt;{m.fromAddr}&gt;</span>}</div>
          {d ? <><People label="To" accountId={m.accountId} all={d.toList} /><People label="Cc" accountId={m.accountId} all={d.ccList} /><People label="Bcc" accountId={m.accountId} all={d.bccList} /></> : <div className="mw-people"><span className="mw-people-label">To</span><span>{m.to}</span></div>}
        </div>
        <div className="mw-msg-side">
          <div className="mw-msg-actions">{m.isDraft ? <Button icon="edit" onClick={() => act.openInWindow(m)}>Edit draft</Button> : respond.map(([label, icon, mode]) => <button key={mode} type="button" className="btn" aria-label={label} title={label} onClick={() => act.compose(mode, t)}><Icon name={icon} size={16} /><span>{label}</span></button>)}
            <button type="button" className="btn mw-slim" aria-label="More actions" title="More actions" aria-haspopup="menu" onClick={e => openMenu(e.currentTarget, act.messageMenu(t))}><Icon name="more_horizontal" size={16} /></button></div>
          <time className="mw-num">{fullTime(m.received)}</time>
        </div>
      </div>
      {m.flag === 1 && <Bar icon="flag"><Follow m={m} /> <button type="button" className="mw-link" onClick={() => act.setFlag(t, 2)}>Mark complete</button></Bar>}
      {m.flag === 2 && <Bar icon="checkmark">Follow-up completed. <button type="button" className="mw-link" onClick={() => act.setFlag(t, 0)}>Clear</button></Bar>}
      {junk && <Bar icon="shield">This message is in Junk Email, so pictures are blocked. <button type="button" className="mw-link" onClick={() => void act.junk(t, false)}>It's not junk</button></Bar>}
      {d?.outbox && <Outbox m={d} />}
      {d?.onlyHere && <Bar icon="warning">{m.isDraft ? 'This draft' : 'This message'} couldn’t be saved on the server, so it’s only on this computer. {d.onlyHere}</Bar>}
      {d?.hasRemoteImages && !pictures && <Bar icon="image"><button type="button" className="mw-link" onClick={showPictures}>Click here to download pictures.</button> To protect your privacy, Outlookout didn't download the pictures in this message. {!junk && <button type="button" className="mw-link" onClick={() => void saveSettings({ remoteImages: 'always' })}>Always download pictures</button>}</Bar>}
      {d?.invite && d.invite.method !== 'REPLY' && <Invite m={d} />}
      {d && <Attachments m={d} />}
    </header>
    {find.id === id && <FindBar id={id} asked={find.asked} loaded={loaded} onClose={() => setFind(f => ({ ...f, id: 0 }))} />}
    <div className="mw-msg-body">
      {!d ? (error ? <div className="mw-body-note"><Icon name="warning" size={32} /><p>{error}</p></div> : null)
        : d.body === 'pending' ? <div className="mw-body-note" role="status"><div className="mw-progress" /><p>Downloading this message…</p></div>
        : d.body === 'unavailable' ? <div className="mw-body-note"><Icon name="mail_error" size={40} /><p>{d.bodyError ?? "This message's text isn't on this computer yet. It will download when you're back online."}</p><Button onClick={act.sync}>Try again</Button></div>
        // The sandbox has no scripts and no access to this page. Zoom scales the frame, since our styles can't reach inside it.
        : <iframe title="Message text" onLoad={() => setLoaded(n => n + 1)} sandbox="allow-popups allow-popups-to-escape-sandbox" src={`outlookout://mail/${id}${query ? `?${query}` : ''}`} style={zoom === 100 ? undefined : { transform: `scale(${zoom / 100})`, width: `${10000 / zoom}%`, height: `${10000 / zoom}%` }} />}
    </div>
  </article>;
}
