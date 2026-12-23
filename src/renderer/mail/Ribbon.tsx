import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Icon } from '../lib/icons.tsx';
import { saveSettings, useStore } from '../lib/store.ts';
import { openMenu, type MenuItem } from '../lib/ui.tsx';
import type { RibbonGroup, RibbonItem, RibbonTab } from './ribbon-types.ts';
import '../styles/ribbon.css';

export type { RibbonGroup, RibbonItem, RibbonTab } from './ribbon-types.ts';

/** A toolbar is one Tab stop; the arrow keys move inside it. */
export function useToolbar() {
  const ref = useRef<HTMLDivElement>(null);
  const buttons = () => [...ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? []].filter(b => b.offsetParent);
  useLayoutEffect(() => {
    const all = buttons(), current = all.find(b => b.tabIndex === 0 && b.dataset.roved) ?? all[0];
    for (const b of all) { b.tabIndex = b === current ? 0 : -1; if (b === current) b.dataset.roved = '1'; else delete b.dataset.roved; }
  });
  const go = (b?: HTMLElement) => { if (!b) return; for (const x of buttons()) { x.tabIndex = -1; delete x.dataset.roved; } b.tabIndex = 0; b.dataset.roved = '1'; b.focus(); };
  const onKeyDown = (e: KeyboardEvent) => {
    const all = buttons(), i = all.indexOf(document.activeElement as HTMLElement);
    const to = e.key === 'ArrowRight' ? all[(i + 1) % all.length] : e.key === 'ArrowLeft' ? all[(i - 1 + all.length) % all.length] : e.key === 'Home' ? all[0] : e.key === 'End' ? all.at(-1) : undefined;
    if (to) { e.preventDefault(); e.stopPropagation(); go(to); }
    else if (e.key === 'ArrowDown' && document.activeElement?.getAttribute('aria-haspopup')) { e.preventDefault(); e.stopPropagation(); (document.activeElement as HTMLElement).click(); }
  };
  return { ref, onKeyDown, role: 'toolbar' as const };
}

const tip = (i: RibbonItem) => i.tip ?? i.label;
// Pressing a ribbon button leaves the focus in the message list or the editor, as in Outlook.
const keepFocus = (e: { preventDefault(): void }) => e.preventDefault();

function Item({ item, size, label = true }: { item: RibbonItem; size: 'large' | 'small' | 'row'; label?: boolean }) {
  const cls = `rb rb-${size}${item.active ? ' on' : ''}${item.tone ? ` tone-${item.tone}` : ''}`;
  const drop = (el: Element) => openMenu(el.closest('.rb-split') ?? el, item.menu!());
  const icon = <Icon name={item.icon} size={size === 'large' ? 28 : 20} />;
  const text = <span className="rb-label">{item.label}</span>;
  const arrow = <Icon name="chevron_down" size={10} className="rb-arrow" />;
  const common = { type: 'button' as const, disabled: item.disabled, title: tip(item), onMouseDown: keepFocus };
  if (item.run && item.menu) return <span className={`rb-split rb-split-${size}`}>
    <button {...common} className={cls} aria-label={item.label} aria-pressed={item.active} onClick={e => item.run!(e.currentTarget)}>{icon}{size !== 'large' && label && text}</button>
    <button {...common} className="rb rb-more" aria-haspopup="menu" aria-label={`${item.label}: more choices`} onClick={e => drop(e.currentTarget)}>{size === 'large' && text}{arrow}</button>
  </span>;
  return <button {...common} className={cls} aria-label={item.label} aria-pressed={item.active} aria-haspopup={item.menu ? 'menu' : undefined}
    onClick={e => item.menu ? drop(e.currentTarget) : item.run?.(e.currentTarget)}>
    {icon}{size === 'large' ? <span className="rb-label">{item.label}{item.menu && <> {arrow}</>}</span> : <>{label && text}{item.menu && arrow}</>}
  </button>;
}

const asMenu = (items: RibbonItem[], el: () => HTMLElement): MenuItem[] => items.map(i => ({
  label: i.label, icon: i.icon, disabled: i.disabled, checked: i.active || undefined,
  ...(i.menu ? { items: [...(i.run ? [{ label: i.label, icon: i.icon, run: () => i.run!(el()) }, 'separator' as const] : []), ...i.menu()] } : { run: () => i.run?.(el()) }),
}));

function Group({ group, folded }: { group: RibbonGroup; folded: boolean }) {
  const btn = useRef<HTMLButtonElement>(null);
  if (folded) return <div className="rb-group"><div className="rb-items">
    <button ref={btn} type="button" className={`rb rb-large${group.items[0]?.tone ? ` tone-${group.items[0].tone}` : ''}`} aria-haspopup="menu" title={group.label} onMouseDown={keepFocus} onClick={e => openMenu(e.currentTarget, asMenu(group.items, () => btn.current!))}>
      <Icon name={group.items[0]?.icon ?? 'more_horizontal'} size={28} /><span className="rb-label">{group.label} <Icon name="chevron_down" size={10} className="rb-arrow" /></span>
    </button></div></div>;
  // Small buttons stack in columns of three between the large ones.
  const cols: ReactNode[] = [];
  for (let i = 0; i < group.items.length;) {
    if (group.items[i]!.size === 'large') { cols.push(<Item key={group.items[i]!.id} item={group.items[i]!} size="large" />); i++; continue; }
    const col: RibbonItem[] = [];
    while (i < group.items.length && group.items[i]!.size !== 'large' && col.length < 3) col.push(group.items[i++]!);
    cols.push(<div key={col[0]!.id} className="rb-col">{col.map(x => <Item key={x.id} item={x} size="small" />)}</div>);
  }
  return <div className="rb-group" role="group" aria-label={group.label}><div className="rb-items">{cols}</div><div className="rb-group-label" aria-hidden="true">{group.label}</div></div>;
}

/** The room there is for buttons, and what things take up, to the fraction: with bigger text those add up. */
const room = (e: HTMLElement) => { const s = getComputedStyle(e); return e.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight); };
const widths = (all: Element[]) => all.map(e => parseFloat(getComputedStyle(e).width)); // the same while something around it is still moving

/** Big buttons in named groups. Groups that don't fit fold into a single button, starting from the right. */
function Classic({ groups }: { groups: RibbonGroup[] }) {
  const bar = useToolbar(), measure = useRef<HTMLDivElement>(null);
  const [folded, setFolded] = useState(0);
  useLayoutEffect(() => {
    const fit = () => {
      const kids = [...measure.current!.children] as HTMLElement[], n = groups.length;
      const full = widths(kids.slice(0, n)), small = widths(kids.slice(n)), all = room(bar.ref.current!);
      let width = full.reduce((a, b) => a + b, 0), count = 0;
      while (width > all && count < n) { count++; width += small[n - count]! - full[n - count]!; }
      setFolded(count);
    };
    fit();
    const o = new ResizeObserver(fit); o.observe(bar.ref.current!); o.observe(measure.current!);
    return () => o.disconnect();
  }, [groups]);
  return <>
    <div className="rb-classic" {...bar} aria-label="Ribbon">{groups.map((g, i) => <Group key={g.label} group={g} folded={i >= groups.length - folded && g.items.length > 1} />)}</div>
    <div className="rb-classic rb-measure" ref={measure} aria-hidden="true" inert>{groups.map(g => <Group key={g.label} group={g} folded={false} />)}{groups.map(g => <Group key={g.label + '.'} group={g} folded={g.items.length > 1} />)}</div>
  </>;
}

/** One row. Labels go first when space is short, then whole buttons move into the "…" menu. */
function Simplified({ groups }: { groups: RibbonGroup[] }) {
  const bar = useToolbar(), measure = useRef<HTMLDivElement>(null), more = useRef<HTMLButtonElement>(null);
  const [fit, setFit] = useState({ labels: true, count: Infinity });
  const flat = groups.flatMap((g, gi) => g.items.map((item, i) => ({ item, first: gi > 0 && i === 0, keep: item.size === 'large' })));
  useLayoutEffect(() => {
    const run = () => {
      const all = room(bar.ref.current!), w = all - 34, kids = [...measure.current!.children] as HTMLElement[];
      const wide = widths(kids.slice(0, flat.length)), slim = widths(kids.slice(flat.length)).map((x, i) => flat[i]!.keep ? wide[i]! : x);
      const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
      const labels = sum(wide) <= all;
      let used = 0, count = 0;
      while (count < slim.length && used + slim[count]! <= w) used += slim[count++]!;
      if (labels || sum(slim) <= all) count = Infinity;
      setFit(f => f.labels === labels && f.count === count ? f : { labels, count });
    };
    run();
    const o = new ResizeObserver(run); o.observe(bar.ref.current!); o.observe(measure.current!);
    return () => o.disconnect();
  }, [groups]);
  const cell = (f: typeof flat[number], label: boolean, key: string) => <span key={key} className={`rb-cell${f.first ? ' first' : ''}`}><Item item={f.item} size="row" label={label} /></span>;
  const rest = flat.slice(fit.count).map(f => f.item);
  return <>
    <div className="rb-simple" {...bar} aria-label="Ribbon">
      {flat.slice(0, fit.count).map(f => cell(f, fit.labels || f.keep, f.item.id))}
      {rest.length > 0 && <button ref={more} type="button" className="rb rb-row" aria-label="More commands" title="More commands" aria-haspopup="menu" onMouseDown={keepFocus} onClick={e => openMenu(e.currentTarget, asMenu(rest, () => more.current!))}><Icon name="more_horizontal" /></button>}
    </div>
    <div className="rb-simple rb-measure" ref={measure} aria-hidden="true" inert>{flat.map(f => cell(f, true, f.item.id))}{flat.map(f => cell(f, false, f.item.id + '.'))}</div>
  </>;
}

/**
 * Tab row plus ribbon. `active` and `onActive` are optional: leave them out and the ribbon looks after its own tab.
 * `end` goes at the right end of the tab row.
 */
export function Ribbon({ tabs, onFile, active, onActive, end }: { tabs: RibbonTab[]; onFile?: () => void; active?: string; onActive?: (id: string) => void; end?: ReactNode }) {
  const [own, setOwn] = useState(tabs[0]?.id);
  const style = useStore(s => s.settings?.ribbon) ?? 'classic';
  const tab = tabs.find(t => t.id === (active ?? own)) ?? tabs[0];
  const pick = (id: string) => { setOwn(id); onActive?.(id); };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault(); e.stopPropagation();
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>('button')], next = all[(all.indexOf(document.activeElement as HTMLElement) + d + all.length) % all.length]!;
    next.focus(); if (next.dataset.tab) pick(next.dataset.tab);
  };
  const other = style === 'classic' ? 'simplified' : 'classic';
  return <div className="ribbon" data-style={style} data-pane="ribbon">
    <div className="ribbon-tabs">
      <div role="tablist" aria-label="Ribbon tabs" onKeyDown={onKeyDown}>
        {onFile && <button type="button" className="ribbon-tab file" onClick={onFile}>File</button>}
        {tabs.map(t => <button key={t.id} type="button" role="tab" data-tab={t.id} className="ribbon-tab" aria-selected={t === tab} tabIndex={t === tab ? 0 : -1} onMouseDown={keepFocus} onClick={() => pick(t.id)}
          onDoubleClick={() => void saveSettings({ ribbon: other })}><span data-text={t.label}>{t.label}</span></button>)}
      </div>
      {end}
    </div>
    <div className="ribbon-body" role="tabpanel" aria-label={tab?.label}>
      {tab && (style === 'classic' ? <Classic key={tab.id} groups={tab.groups} /> : <Simplified key={tab.id} groups={tab.groups} />)}
      <button type="button" className="ribbon-toggle icon-btn" aria-label={style === 'classic' ? 'Use the single-row ribbon' : 'Use the full ribbon'} title={style === 'classic' ? 'Use the single-row ribbon' : 'Use the full ribbon'} onMouseDown={keepFocus} onClick={() => void saveSettings({ ribbon: other })}>
        <Icon name={style === 'classic' ? 'chevron_up' : 'chevron_down'} size={14} /></button>
    </div>
  </div>;
}
