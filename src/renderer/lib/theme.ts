import type { Settings, Theme, ThemeColors } from '../../shared/types.ts';
import { THEMES } from '../../shared/themes.ts';
import { call } from './api.ts';

export const findTheme = (s: Settings): Theme => [...s.customThemes, ...THEMES].find(t => t.id === s.theme) ?? THEMES[0]!;
export const cssVar = (k: string) => '--' + k.replace(/[A-Z]/g, c => '-' + c.toLowerCase());

/** Themes set colour variables; skins and density are attributes that the stylesheets respond to. */
export function applyTheme(s: Settings) {
  const t = findTheme(s), root = document.documentElement;
  for (const [k, v] of Object.entries(t.colors) as [keyof ThemeColors, string][]) root.style.setProperty(cssVar(k), v);
  root.style.setProperty('--font-brand', t.font ? `"${t.font}", var(--font)` : 'var(--font)');
  root.dataset.base = t.base; root.dataset.theme = t.id; root.dataset.skin = s.skin; root.dataset.density = s.density;
  root.style.colorScheme = t.base;
  void call('host.setTitleColors', t.colors.titleBg, t.colors.titleFg).catch(() => {});
}
