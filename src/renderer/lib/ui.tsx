import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Icon } from './icons.tsx';
import { useLeave } from './motion.ts';

export type MenuItem = 'separator' | { label: string; /** A second, smaller line. */ note?: ReactNode; icon?: string; swatch?: string; checked?: boolean; disabled?: boolean; danger?: boolean; shortcut?: string; run?: () => void; items?: MenuItem[] };
type MenuState = { x: number; y: number; items: MenuItem[]; minWidth?: number; foot?: ReactNode } | null;
let show: (m: MenuState) => void = () => {};

/** Open a menu at a point (context menu) or under an element (drop-down). foot: something to read below it, which may still have to arrive. */
export function openMenu(at: { x: number; y: number } | Element, items: MenuItem[], foot?: ReactNode) {
  if (at instanceof Element) { const r = at.getBoundingClientRect(); show({ x: r.left, y: r.bottom + 2, items, minWidth: r.width, foot }); }
  else show({ ...at, items, foot });
}

/** An open dialog lets nothing outside it be used, so a menu asked for in there has to be part of it. */
const layer = () => [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body;

/** Render once per window. */
export function MenuHost() {
  const [menu, setMenu] = useState<MenuState>(null);
  const before = useRef<Element | null>(null);
  useEffect(() => { show = m => { if (m) before.current = document.activeElement; setMenu(m); }; }, []);
  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => { if (!(e.target as Element)?.closest?.('.menu')) setMenu(null); };
    const blur = () => setMenu(null);
    addEventListener('pointerdown', close, true); addEventListener('blur', blur); addEventListener('resize', blur);
    return () => { removeEventListener('pointerdown', close, true); removeEventListener('blur', blur); removeEventListener('resize', blur); };
  }, [menu]);
  const done = () => { setMenu(null); (before.current as HTMLElement | null)?.focus?.(); };
  return menu ? createPortal(<MenuList {...menu} close={done} />, layer()) : null;
}

function MenuList({ x, y, items, minWidth, foot, close, nested }: NonNullable<MenuState> & { close: () => void; nested?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useLeave(ref);
  const [pos, setPos] = useState({ x, y });
  const [sub, setSub] = useState<{ i: number; x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const r = ref.current!.getBoundingClientRect();
    setPos({ x: Math.max(4, Math.min(x, innerWidth - r.width - 4)), y: Math.max(4, Math.min(y, innerHeight - r.height - 4)) });
    ref.current!.querySelector<HTMLElement>('[role^=menuitem]:not([aria-disabled=true])')?.focus();
  }, [x, y, items]);
  const move = (d: number) => {
    const all = [...ref.current!.querySelectorAll<HTMLElement>(':scope > [role^=menuitem]:not([aria-disabled=true])')];
    all[(all.indexOf(document.activeElement as HTMLElement) + d + all.length) % all.length]?.focus();
  };
  const openSub = (i: number, el: HTMLElement) => { const r = el.getBoundingClientRect(); setSub({ i, x: r.right - 4, y: r.top - 4 }); };
  return <div ref={ref} className={nested ? 'menu menu-sub' : 'menu'} role="menu" style={{ left: pos.x, top: pos.y, minWidth, width: 'max-content', maxHeight: foot ? `calc(100vh - ${pos.y + 4}px)` : undefined }} onContextMenu={e => e.preventDefault()}
    onKeyDown={e => {
      e.stopPropagation();
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); } else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); close(); }
    }}>
    {items.map((it, i) => it === 'separator' ? <div key={i} className="menu-sep" role="separator" /> :
      <div key={i} role={it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={it.checked} aria-disabled={it.disabled} aria-haspopup={it.items ? 'menu' : undefined} tabIndex={-1}
        className={'menu-item' + (it.danger ? ' danger' : '')}
        onPointerEnter={e => { e.currentTarget.focus(); if (it.items && !it.disabled) openSub(i, e.currentTarget); else setSub(null); }}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ' || (e.key === 'ArrowRight' && it.items)) { e.preventDefault(); e.stopPropagation(); if (it.disabled) return; if (it.items) openSub(i, e.currentTarget); else { close(); it.run?.(); } } }}
        onClick={e => { if (it.disabled) return; if (it.items) openSub(i, e.currentTarget); else { close(); it.run?.(); } }}>
        <span className="menu-icon">{it.checked ? <Icon name="checkmark" size={16} /> : it.swatch ? <i className="swatch" style={{ background: it.swatch }} /> : it.icon ? <Icon name={it.icon} size={16} /> : null}</span>
        <span className="menu-label">{it.note ? <><bdi>{it.label}</bdi><small>{it.note}</small></> : it.label}</span>
        {it.shortcut && <span className="menu-key">{it.shortcut}</span>}
        {it.items && <Icon name="chevron_right" size={12} />}
      </div>)}
    {foot}
    {sub && (items[sub.i] as { items?: MenuItem[] })?.items && createPortal(<MenuList x={sub.x} y={sub.y} items={(items[sub.i] as { items: MenuItem[] }).items} close={close} nested />, layer())}
  </div>;
}

/** Where the focus starts in a dialog: the first box to fill in, or the main button; never the close cross. */
const FIRST = ['.dialog-body [data-first]', '.dialog-body :is(input:not([type=checkbox], [type=radio], [type=color]), textarea):not(:disabled)', '.dialog-foot .primary:not(:disabled)', '.dialog-foot button:not(:disabled)'];

/** Modal dialog. Escape closes it, focus stays inside, and focus returns where it was. */
export function Dialog({ title, onClose, children, footer, width = 520, className = '' }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: number; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLeave(ref, 'm-sink');
  const id = useId();
  useEffect(() => { const d = ref.current!, was = document.activeElement as HTMLElement | null; if (!d.open) { d.showModal(); for (const s of FIRST) { const el = d.querySelector<HTMLElement>(s); if (el) { el.focus(); break; } } } return () => { d.close(); was?.focus?.(); }; }, []);
  return <dialog ref={ref} className={'dialog ' + className} style={{ width }} aria-labelledby={id} onCancel={e => { e.preventDefault(); onClose(); }} onKeyDown={e => e.stopPropagation()}>
    <header className="dialog-head"><h2 id={id}>{title}</h2><button className="icon-btn" aria-label="Close" onClick={onClose}><Icon name="dismiss" size={16} /></button></header>
    <div className="dialog-body">{children}</div>
    {footer && <footer className="dialog-foot">{footer}</footer>}
  </dialog>;
}

/** Draw a change now and move the focus along with it. Waiting for the next frame loses every key pressed before it, which on a slow computer is several. */
export function focusAfter(change: () => void, find: () => HTMLElement | null | undefined) { flushSync(change); find()?.focus(); }

export function Button({ primary, danger, icon, children, ...rest }: { primary?: boolean; danger?: boolean; icon?: string; children?: ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" {...rest} className={`btn${primary ? ' primary' : ''}${danger ? ' danger' : ''} ${rest.className ?? ''}`}>{icon && <Icon name={icon} size={16} />}{children}</button>;
}
export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: ReactNode }) {
  return <label className="field"><span className="field-label">{label}</span>{children}{error ? <span className="field-error">{error}</span> : hint ? <span className="field-hint">{hint}</span> : null}</label>;
}
export function Check({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return <label className="check"><input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} /><span>{label}</span></label>;
}

const HUES = ['#A4262C', '#CA5010', '#8F6B00', '#407855', '#0B6A0B', '#038387', '#004E8C', '#4F6BED', '#5C2E91', '#881798', '#C239B3', '#69797E'];
export function Avatar({ name, address, icon, size = 32 }: { name: string; address: string; /** In place of initials, for what isn't one person. */ icon?: string; size?: number }) {
  const label = (name || address || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim();
  const parts = label.split(/\s+/);
  const initials = ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts.at(-1)![0] : '')).toUpperCase();
  let h = 0; for (const c of address || name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return <span className="avatar" aria-hidden="true" style={{ width: size, height: size, fontSize: size * 0.4, background: HUES[h % HUES.length] }}>{icon ? <Icon name={icon} filled size={Math.round(size * 0.55)} /> : initials}</span>;
}
