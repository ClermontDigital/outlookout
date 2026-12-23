import type { Settings, Theme, ThemeColors } from '../../shared/types.ts';
import { THEMES } from '../../shared/themes.ts';
import { call } from './api.ts';
import { crossFade, setMotion } from './motion.ts';

export const findTheme = (s: Settings): Theme => [...s.customThemes, ...THEMES].find(t => t.id === s.theme) ?? THEMES[0]!;
export const cssVar = (k: string) => '--' + k.replace(/[A-Z]/g, c => '-' + c.toLowerCase());

/** Themes set colour variables; skins and density are attributes that the stylesheets respond to. */
export function applyTheme(s: Settings) {
  setMotion(s);
  // The system's window buttons don't grow with the text, so the room kept for them shrinks as much as the rest grows.
  document.documentElement.style.setProperty('--text-size', String(s.textSize / 100));
  const t = findTheme(s), colors = JSON.stringify(t);
  if (shown?.colors === colors && shown.skin === s.skin && shown.density === s.density) return;
  // The first look appears at once, and so does each step while someone drags a colour in the theme maker.
  const fade = shown && (shown.id !== t.id || shown.skin !== s.skin || shown.density !== s.density);
  shown = { id: t.id, colors, skin: s.skin, density: s.density };
  if (fade) crossFade(() => paint(s)); else paint(s);
}
let shown: { id: string; colors: string; skin: string; density: string } | undefined;
function paint(s: Settings) {
  const t = findTheme(s), root = document.documentElement;
  for (const [k, v] of Object.entries(t.colors) as [keyof ThemeColors, string][]) root.style.setProperty(cssVar(k), v);
  root.style.setProperty('--font-brand', t.font ? `"${t.font}", var(--font)` : 'var(--font)');
  root.dataset.base = t.base; root.dataset.theme = t.id; root.dataset.skin = s.skin; root.dataset.density = s.density;
  root.style.colorScheme = t.base;
  void call('host.setTitleColors', t.colors.titleBg, t.colors.titleFg, t.colors.appBg).catch(() => {});
}
