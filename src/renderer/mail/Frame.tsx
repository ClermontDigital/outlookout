import { useEffect, useRef, useState, type ReactNode } from 'react';
import { call, isMac, isWindows, shortcut } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { dismissToast, get, openDialog, saveSettings, set, useStore, type Module } from '../lib/store.ts';
import * as act from './actions.ts';
import { count } from './format.ts';
import { useMailList } from './list.ts';
import { SearchBox } from './SearchBox.tsx';

/** Drag area with room for the system's own window buttons: left on a Mac, right on Windows. */
export const TitleBar = ({ children, className = '' }: { children: ReactNode; className?: string }) => <header className={`title-bar ${isMac ? 'mac' : isWindows ? 'win' : ''} ${className}`}>{children}</header>;

export function MainTitle() {
  const busy = useStore(s => s.accounts.some(a => a.status.state === 'syncing'));
  return <TitleBar>
    <div className="title-left"><button type="button" className={`icon-btn${busy ? ' busy' : ''}`} aria-label="Send/Receive All Folders" title="Send/Receive All Folders (F9)" onClick={act.sync}><Icon name="arrow_sync" size={18} /></button>
      <button type="button" className="icon-btn" aria-label="Undo" title={`Undo (${shortcut('Ctrl+Z')})`} onClick={() => void act.undo()}><Icon name="arrow_undo" size={18} /></button></div>
    <SearchBox />
    <div className="title-right"><button type="button" className="icon-btn" aria-label="Settings" title={`Settings (${shortcut('Ctrl+,')})`} onClick={() => openDialog('options')}><Icon name="settings" size={18} /></button></div>
  </TitleBar>;
}

const APPS: { id: Module; label: string; icon: string }[] = [{ id: 'mail', label: 'Mail', icon: 'mail' }, { id: 'calendar', label: 'Calendar', icon: 'calendar' }, { id: 'people', label: 'People', icon: 'people' }, { id: 'tasks', label: 'Tasks', icon: 'task_list_ltr' }];
export function AppBar() {
  const module = useStore(s => s.module);
  return <nav className="app-bar" aria-label="Apps" data-pane="apps">{APPS.map((a, i) => <button key={a.id} type="button" aria-current={module === a.id ? 'page' : undefined} aria-label={a.label} title={`${a.label} (${shortcut(`Ctrl+${i + 1}`)})`} onClick={() => set({ module: a.id })}><Icon name={a.icon} filled={module === a.id} size={22} /></button>)}</nav>;
}

export function StatusBar() {
  const l = useMailList(), module = useStore(s => s.module), q = useStore(s => s.query), folders = useStore(s => s.folders), accounts = useStore(s => s.accounts), link = useStore(s => s.linkHover), saved = useStore(s => s.settings.zoom);
  const [zoom, setZoom] = useState(saved); useEffect(() => setZoom(saved), [saved]);
  const mine = q.folder === 'inboxes' ? folders.filter(f => f.role === 'inbox') : folders.filter(f => f.id === q.folder), unread = mine.reduce((n, f) => n + f.unread, 0);
  const bad = accounts.find(a => a.status.state === 'auth') ?? accounts.find(a => a.status.state === 'error') ?? accounts.find(a => a.status.state === 'offline'), busy = accounts.find(a => a.status.state === 'syncing');
  const shown = bad?.status.state === 'auth' || !busy ? bad : busy, p = shown?.status.progress;
  const text = !accounts.length ? '' : !shown ? 'All folders are up to date.' : shown.status.message ?? { auth: `${shown.email} needs you to sign in.`, offline: 'Working offline', error: `${shown.email} couldn't be updated.`, syncing: 'Updating folders…', idle: '' }[shown.status.state];
  const zoomTo = (n: number) => { const z = Math.max(50, Math.min(200, n)); setZoom(z); void saveSettings({ zoom: z }); };
  return <footer className="status-bar">
    {module === 'mail' && <span className="num">{q.search ? `Results: ${count(l.total)}` : <>Items: {count(l.total)}<i />Unread: {count(unread)}</>}</span>}
    <span className="status-link">{link}</span>
    {shown?.status.state === 'auth' ? <button type="button" className="status-alert" onClick={() => openDialog('reauth', { accountId: shown.id })}><Icon name="warning" size={14} />{text}</button>
      : <span className="status-text" role="status">{shown?.status.state === 'offline' && <Icon name="wifi_off" size={14} />}{shown?.status.state === 'error' && <Icon name="warning" size={14} />}{text}</span>}
    {p && p.total > 0 && <progress value={p.done} max={p.total} aria-label="Progress" />}
    {module === 'mail' && <span className="zoom"><button type="button" aria-label="Zoom out" onClick={() => zoomTo(zoom - 10)}><Icon name="subtract" size={12} /></button>
      <input type="range" min={50} max={200} step={10} value={zoom} aria-label="Zoom message text" aria-valuetext={`${zoom}%`} onChange={e => setZoom(Number(e.target.value))} onPointerUp={() => zoomTo(zoom)} onKeyUp={() => zoomTo(zoom)} />
      <button type="button" aria-label="Zoom in" onClick={() => zoomTo(zoom + 10)}><Icon name="add" size={12} /></button><button type="button" className="num zoom-value" title="Back to 100%" onClick={() => zoomTo(100)}>{zoom}%</button></span>}
  </footer>;
}

export function Banner() {
  const e = useStore(s => s.engine);
  return e.state === 'ready' ? null : <div className="engine-banner" role="status"><Icon name={e.state === 'repairing' ? 'shield_checkmark' : 'arrow_sync'} size={16} />{e.message ?? (e.state === 'repairing' ? 'Checking your mailbox. Your mail is safe.' : 'Reconnecting to your mail…')}</div>;
}

export function Toasts() {
  const toasts = useStore(s => s.toasts);
  return <div className="toasts" role="status" aria-live="polite">{toasts.map(t => <div key={t.id} className={`toast${t.error ? ' error' : ''}`}><Icon name={t.error ? 'error_circle' : 'checkmark_circle'} size={18} /><span>{t.text}</span>
    {t.action && <button type="button" className="link" onClick={() => { t.action!.run(); dismissToast(t.id); }}>{t.action.label}</button>}<button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => dismissToast(t.id)}><Icon name="dismiss" size={14} /></button></div>)}</div>;
}

type Sized = 'folderPaneWidth' | 'listWidth' | 'listHeight';
/** Drag, or focus and use the arrow keys. Double-click puts it back. */
export function Splitter({ name, label, min, max, or, upright = true }: { name: Sized; label: string; min: number; max: number; or: number; upright?: boolean }) {
  const saved = useStore(s => s.settings[name]), ref = useRef<HTMLDivElement>(null), css = { folderPaneWidth: '--folder-w', listWidth: '--list-w', listHeight: '--list-h' }[name];
  const fit = (n: number) => Math.round(Math.max(min, Math.min(max, n))), live = (n: number) => document.documentElement.style.setProperty(css, `${n}px`);
  useEffect(() => live(fit(saved)), [saved]);
  const down = (e: React.PointerEvent) => {
    if (e.button) return;
    e.preventDefault(); const el = ref.current!; el.setPointerCapture(e.pointerId); el.focus();
    const box = el.previousElementSibling!.getBoundingClientRect(), start = upright ? box.width : box.height, from = upright ? e.clientX : e.clientY;
    let now = start;
    const move = (m: PointerEvent) => { now = fit(start + (upright ? m.clientX : m.clientY) - from); live(now); };
    const up = () => { el.removeEventListener('pointermove', move); delete document.body.dataset.sizing; void saveSettings({ [name]: fit(now) }); };
    // A frame under the pointer would swallow the drag.
    document.body.dataset.sizing = upright ? 'x' : 'y';
    el.addEventListener('pointermove', move); el.addEventListener('lostpointercapture', up, { once: true });
  };
  const key = (e: React.KeyboardEvent) => { const d = e.key === (upright ? 'ArrowRight' : 'ArrowDown') ? 16 : e.key === (upright ? 'ArrowLeft' : 'ArrowUp') ? -16 : 0; if (d) { e.preventDefault(); e.stopPropagation(); void saveSettings({ [name]: fit(get().settings[name] + d) }); } };
  return <div ref={ref} className={`splitter ${upright ? 'x' : 'y'}`} role="separator" aria-orientation={upright ? 'vertical' : 'horizontal'} aria-label={label} aria-valuemin={min} aria-valuemax={max} aria-valuenow={fit(saved)} tabIndex={0} onPointerDown={down} onKeyDown={key} onDoubleClick={() => void saveSettings({ [name]: or })} />;
}

export function useBadge() {
  const unread = useStore(s => s.folders.reduce((n, f) => n + (f.role === 'inbox' ? f.unread : 0), 0));
  useEffect(() => { void call('host.setBadge', unread).catch(() => {}); }, [unread]);
}
