import { useEffect, useMemo, useState } from 'react';
import type { Settings, SkinId, Theme, ThemeColors } from '../../shared/types.ts';
import { APP_NAME } from '../../shared/brand.ts';
import { COLOR_LABELS, contrast, parse, readTheme, SKINS, TEXT_SIZES, THEMES, themeFromAccent } from '../../shared/themes.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, get, saveSettings, toast, useStore } from '../lib/store.ts';
import { applyTheme, findTheme } from '../lib/theme.ts';
import { Button, Check, Field } from '../lib/ui.tsx';
import { ask } from './ask.tsx';

const SHAPE: Record<SkinId, { gap: number; radius: number; top: boolean }> = { modern: { gap: 2, radius: 3, top: false }, classic: { gap: 0, radius: 0, top: true }, soft: { gap: 5, radius: 6, top: false } };

/** A small drawing of the main window in a theme's colours and a skin's shape. */
export function Preview({ c, skin }: { c: ThemeColors; skin: SkinId }) {
  const { gap: g, radius: r, top } = SHAPE[skin], rail = top ? 0 : 12, y = top ? 27 : 28, h = 96 - y - g, x1 = rail + g, w1 = 34, x2 = x1 + w1 + g, w2 = 46, x3 = x2 + w2 + g, w3 = 160 - x3 - g;
  const line = (x: number, ly: number, w: number, fill: string, k: string, lh = 2.5) => <rect key={k} x={x} y={ly} width={w} height={lh} rx={top ? 0 : 1.2} fill={fill} />;
  return <svg className="theme-preview" viewBox="0 0 160 96" aria-hidden="true">
    <rect width="160" height="96" fill={c.appBg} /><rect width="160" height="11" fill={c.titleBg} /><rect x="50" y="2.5" width="60" height="6" rx={top ? 0 : 2} fill={c.searchBg} />
    {top ? <rect y="11" width="160" height="16" fill={c.ribbonBg} /> : <><rect y="11" width="12" height="85" fill={c.railBg} /><rect x={x1} y={11 + g} width={160 - x1 - g} height={15 - g} rx={r} fill={c.ribbonBg} /></>}
    {[0, 1, 2, 3, 4].map(i => <rect key={i} x={x1 + 5 + i * 11} y={top ? 16 : 16} width="6" height="6" rx="1" fill={i ? c.text3 : c.accent} />)}
    {!top && [0, 1, 2].map(i => <rect key={i} x="3.5" y={18 + i * 10} width="5" height="5" rx="1.5" fill={i ? c.railFg : c.railActive} />)}
    {[[x1, w1, c.paneBg], [x2, w2, c.listBg], [x3, w3, c.readingBg]].map(([x, w, fill], i) => <rect key={i} x={x as number} y={y} width={w as number} height={h} rx={r} fill={fill as string} stroke={c.border} strokeWidth="0.6" />)}
    {[0, 1, 2, 3, 4].map(i => line(x1 + 4 + (i ? 3 : 0), y + 6 + i * 8, i ? 20 : 24, i ? c.text2 : c.text, `f${i}`))}
    <rect x={x2 + 0.5} y={y + 14} width={w2 - 1} height="14" fill={c.selected} /><rect x={x2 + 0.5} y={y + 14} width="2" height="14" fill={c.accent} />
    {[0, 1, 2, 3].flatMap(i => [line(x2 + 6, y + 4 + i * 14, i === 2 ? 26 : 20, i % 2 ? c.text : c.unread, `s${i}`), line(x2 + 6, y + 9 + i * 14, 32, c.text3, `p${i}`, 2)])}
    {line(x3 + 5, y + 6, w3 * 0.6, c.text, 'h', 3.5)}{line(x3 + 5, y + 14, w3 * 0.35, c.link, 'l')}{[0, 1, 2].map(i => line(x3 + 5, y + 23 + i * 6, w3 - (i === 2 ? 26 : 12), c.text2, `b${i}`, 2))}
    <rect x={x3 + 5} y={y + 44} width="18" height="8" rx={top ? 0 : 2} fill={c.accent} />{line(x3 + 9, y + 47, 10, c.accentFg, 'a', 2)}
  </svg>;
}

export function Segments<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return <div className="setting"><span id={`seg-${label}`}>{label}</span><div className="segments" role="radiogroup" aria-labelledby={`seg-${label}`}>
    {options.map(([v, text]) => <label key={v}><input type="radio" name={label} checked={v === value} onChange={() => onChange(v)} /><span>{text}</span></label>)}</div></div>;
}

const PAIRS: [keyof ThemeColors, keyof ThemeColors, number?][] = [['text', 'listBg'], ['text', 'readingBg'], ['text', 'paneBg'], ['text', 'ribbonBg'], ['text', 'appBg'], ['text', 'selected'], ['text', 'selectedInactive'], ['text', 'hover'], ['text', 'infoBg'], ['text2', 'listBg'], ['text3', 'listBg'], ['text3', 'paneBg'], ['text3', 'ribbonBg'], ['titleFg', 'titleBg'], ['searchFg', 'searchBg'], ['accentFg', 'accent'], ['accentFg', 'accentHover'], ['link', 'readingBg'], ['unread', 'listBg'], ['danger', 'ribbonBg'], ['railFg', 'railBg'], ['railActive', 'railBg', 3], ['flag', 'listBg', 3]];
const hex = (c: number[]) => '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
export const problems = (c: ThemeColors) => PAIRS.filter(([f, b, min = 4.5]) => contrast(parse(c[f]), parse(c[b])) < min);
/** Move each hard-to-read colour towards black or white, whichever gets there. */
function fix(c: ThemeColors): ThemeColors {
  const out = { ...c };
  for (let round = 0; round < 3; round++) for (const [f, b, min = 4.5] of problems(out)) {
    const bg = parse(out[b]), end = contrast(bg, [0, 0, 0]) > contrast(bg, [255, 255, 255]) ? 0 : 255;
    let fg: number[] = parse(out[f]);
    for (let i = 0; i < 40 && contrast(parse(hex(fg)), bg) < min; i++) fg = fg.map(v => v + (end - v) * 0.12);
    out[f] = hex(contrast(parse(hex(fg)), bg) < min ? [end, end, end] : fg);
  }
  return out;
}

function freeId(name: string, taken: Theme[]) {
  const base = `custom-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'theme'}`;
  for (let i = 1; ; i++) { const id = i === 1 ? base : `${base}-${i}`; if (!taken.some(t => t.id === id)) return id; }
}

function ThemeMaker({ start, onClose }: { start: Theme | null; onClose: () => void }) {
  const settings = useStore(s => s.settings);
  const [name, setName] = useState(start?.name ?? 'My theme'), [accent, setAccent] = useState(start?.colors.accent ?? '#7A3E9D'), [base, setBase] = useState<'light' | 'dark'>(start?.base ?? 'light');
  const [own, setOwn] = useState<Partial<ThemeColors>>(start?.colors ?? {}), [all, setAll] = useState(false);
  const theme = useMemo(() => { const t = themeFromAccent(start?.id ?? 'preview', name, accent, base); return { ...t, colors: { ...fix(t.colors), ...own }, font: start?.font }; }, [name, accent, base, own]);
  const bad = problems(theme.colors);
  // The whole program wears the theme while it's being made.
  useEffect(() => { applyTheme({ ...settings, theme: theme.id, customThemes: [theme, ...settings.customThemes.filter(t => t.id !== theme.id)] }); }, [theme]);
  useEffect(() => () => applyTheme(get().settings), []);
  const save = async () => {
    const custom = get().settings.customThemes, done = { ...theme, name: name.trim() || 'My theme', id: start?.id ?? freeId(name, [...custom, ...THEMES]) };
    await saveSettings({ customThemes: start ? custom.map(t => t.id === start.id ? done : t) : [...custom, done], theme: done.id });
    onClose();
  };
  return <div className="maker">
    <h3>{start ? `Edit ${start.name}` : 'Make your own theme'}</h3>
    <div className="maker-top"><Preview c={theme.colors} skin={settings.skin} /><div>
      <Field label="Name"><input value={name} maxLength={40} onChange={e => setName(e.target.value)} onFocus={e => e.target.select()} autoFocus /></Field>
      <div className="maker-row"><label className="inline">Colour <input type="color" value={accent} onChange={e => { setAccent(e.target.value.toUpperCase()); setOwn({}); }} /></label>
        <Segments label="Background" value={base} options={[['light', 'Light'], ['dark', 'Dark']]} onChange={v => { setBase(v); setOwn({}); }} /></div>
    </div></div>
    {bad.length > 0 && <div className="note warn" role="status"><Icon name="warning" size={18} /><div><b>Some text will be hard to read</b><ul>{bad.slice(0, 4).map(([f, b]) => <li key={f + b}>{COLOR_LABELS[f]} on {COLOR_LABELS[b].toLowerCase()}</li>)}{bad.length > 4 && <li>and {bad.length - 4} more</li>}</ul></div><Button onClick={() => setOwn({ ...own, ...fix(theme.colors) })}>Fix these</Button></div>}
    <button type="button" className="expander" aria-expanded={all} onClick={() => setAll(!all)}><Icon name={all ? 'chevron_down' : 'chevron_right'} size={16} />Edit every colour</button>
    {all && <div className="colors">{(Object.keys(COLOR_LABELS) as (keyof ThemeColors)[]).map(k => <label key={k} className={bad.some(([f]) => f === k) ? 'bad' : ''}><input type="color" value={theme.colors[k]} onChange={e => setOwn({ ...own, [k]: e.target.value.toUpperCase() })} /><span>{COLOR_LABELS[k]}</span></label>)}</div>}
    <div className="bar end"><Button onClick={onClose}>Cancel</Button><Button primary onClick={() => void save()}>Save theme</Button></div>
  </div>;
}

export function Appearance() {
  const s = useStore(x => x.settings), current = findTheme(s);
  const [making, setMaking] = useState<Theme | 'new' | null>(null);
  const put = (patch: Partial<Settings>) => void saveSettings(patch);
  const importThemes = async () => {
    for (const f of await attempt(call('host.pickFiles', 'theme')) ?? []) {
      let t: Theme | null = null;
      try { t = readTheme(JSON.parse(new TextDecoder().decode(f.data))); } catch { /* reported below */ }
      if (!t) { toast(`${f.name} isn’t a ${APP_NAME} theme, or it’s damaged.`, { error: true }); continue; }
      const custom = get().settings.customThemes, id = freeId(t.name, [...custom, ...THEMES]);
      await saveSettings({ customThemes: [...custom, { ...t, id }], theme: id });
    }
  };
  const share = async (t: Theme) => { if (await attempt(call('host.saveText', `${t.name}.json`, JSON.stringify({ name: t.name, base: t.base, colors: t.colors }, null, 2)))) toast(`${t.name} was saved. Send the file to anyone who’d like to use it.`); };
  const remove = async (t: Theme) => {
    if (await ask({ title: `Delete “${t.name}”?`, text: 'This can’t be undone. Save it to a file first if you might want it again.', buttons: [{ id: 'no', label: 'Cancel' }, { id: 'yes', label: 'Delete', danger: true }] }) !== 'yes') return;
    put({ customThemes: s.customThemes.filter(x => x.id !== t.id), ...(s.theme === t.id ? { theme: t.base === 'dark' ? 'black' : 'colorful' } : {}) });
  };
  if (making) return <ThemeMaker start={making === 'new' ? null : making} onClose={() => setMaking(null)} />;
  const card = (t: Theme, custom: boolean) => <div key={t.id} className="card"><label><input type="radio" name="theme" checked={t.id === current.id} onChange={() => put({ theme: t.id })} /><Preview c={t.colors} skin={s.skin} /><span style={t.font && t.id === current.id ? { fontFamily: 'var(--font-brand)' } : undefined}>{t.name}</span></label>
    {custom && <span className="card-acts"><button type="button" className="icon-btn" title="Edit" aria-label={`Edit ${t.name}`} onClick={() => setMaking(t)}><Icon name="edit" size={16} /></button><button type="button" className="icon-btn" title="Save to a file" aria-label={`Save ${t.name} to a file`} onClick={() => void share(t)}><Icon name="arrow_download" size={16} /></button><button type="button" className="icon-btn" title="Delete" aria-label={`Delete ${t.name}`} onClick={() => void remove(t)}><Icon name="delete" size={16} /></button></span>}</div>;
  return <>
    <h3 id="themes">Theme</h3>
    <div className="cards" role="radiogroup" aria-labelledby="themes">{THEMES.map(t => card(t, false))}{s.customThemes.map(t => card(t, true))}</div>
    <div className="bar"><Button icon="paint_brush" onClick={() => setMaking('new')}>Make your own…</Button><Button icon="folder_open" onClick={() => void importThemes()}>Add from a file…</Button></div>
    <h3 id="skins">Style</h3>
    <div className="cards wide" role="radiogroup" aria-labelledby="skins">{SKINS.map(k => <div key={k.id} className="card"><label><input type="radio" name="skin" checked={k.id === s.skin} onChange={() => put({ skin: k.id })} /><Preview c={current.colors} skin={k.id} /><span>{k.name}</span><small>{k.description}</small></label></div>)}</div>
    <h3>Layout</h3>
    <Segments label="Spacing" value={s.density} options={[['compact', 'Compact'], ['normal', 'Normal'], ['roomy', 'Roomy']]} onChange={density => put({ density })} />
    <Segments label="Text size" value={String(s.textSize)} options={TEXT_SIZES.map(n => [String(n), `${n}%`])} onChange={n => put({ textSize: Number(n) })} />
    <Segments label="Ribbon" value={s.ribbon} options={[['classic', 'Classic'], ['simplified', 'Single row']]} onChange={ribbon => put({ ribbon })} />
    <Segments label="Reading pane" value={s.readingPane} options={[['right', 'Right'], ['bottom', 'Bottom'], ['off', 'Off']]} onChange={readingPane => put({ readingPane })} />
    <Check label="Animate menus, panels and page changes" checked={s.animations} onChange={animations => put({ animations })} />
    <p className="muted">Turn this off on a slow computer or over Remote Desktop. It’s always off if your computer is set to reduce motion.</p>
  </>;
}
