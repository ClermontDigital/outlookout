import type { SkinId, Theme, ThemeColors } from './types.ts';

const light: ThemeColors = {
  titleBg: '#0F6CBD', titleFg: '#FFFFFF', searchBg: '#E5F0FA', searchFg: '#242424',
  accent: '#0F6CBD', accentHover: '#115EA3', accentFg: '#FFFFFF', link: '#115EA3',
  appBg: '#F0F0F0', paneBg: '#FAFAFA', listBg: '#FFFFFF', readingBg: '#FFFFFF',
  ribbonBg: '#FFFFFF', railBg: '#EBEBEB', railFg: '#424242', railActive: '#0F6CBD',
  text: '#242424', text2: '#424242', text3: '#616161', border: '#D6D6D6',
  hover: '#F0F0F0', selected: '#CFE4FA', selectedInactive: '#E6E6E6', unread: '#0F6CBD',
  flag: '#C50F1F', danger: '#B10E1C', infoBg: '#FFF9E5', infoBorder: '#F2D675',
};
const dark: ThemeColors = {
  titleBg: '#0A0A0A', titleFg: '#FFFFFF', searchBg: '#292929', searchFg: '#FFFFFF',
  accent: '#479EF5', accentHover: '#62ABF5', accentFg: '#0A0A0A', link: '#62ABF5',
  appBg: '#0F0F0F', paneBg: '#1A1A1A', listBg: '#1F1F1F', readingBg: '#1F1F1F',
  ribbonBg: '#262626', railBg: '#141414', railFg: '#D6D6D6', railActive: '#62ABF5',
  text: '#FFFFFF', text2: '#D6D6D6', text3: '#ADADAD', border: '#3D3D3D',
  hover: '#2E2E2E', selected: '#0E4775', selectedInactive: '#383838', unread: '#62ABF5',
  flag: '#F1707B', danger: '#F1707B', infoBg: '#3B3315', infoBorder: '#6B5B1F',
};

function tint(id: string, name: string, c: Partial<ThemeColors>, font?: string): Theme {
  return { id, name, base: 'light', colors: { ...light, ...c }, font };
}

export const THEMES: Theme[] = [
  { id: 'colorful', name: 'Colorful', base: 'light', colors: light },
  tint('white', 'White', { titleBg: '#FFFFFF', titleFg: '#242424', searchBg: '#F0F0F0', appBg: '#FFFFFF', paneBg: '#FFFFFF', railBg: '#FFFFFF' }),
  { id: 'dark-gray', name: 'Dark Gray', base: 'dark', colors: { ...dark, titleBg: '#3B3B3B', appBg: '#3B3B3B', railBg: '#444444', paneBg: '#4A4A4A', ribbonBg: '#505050', listBg: '#525252', readingBg: '#525252', border: '#6B6B6B', hover: '#5C5C5C', selected: '#1F5F99', selectedInactive: '#666666', searchBg: '#5C5C5C', text3: '#D1D1D1', link: '#C7E0FB', unread: '#C7E0FB', railActive: '#B4D6FA', accent: '#B4D6FA', accentHover: '#CFE4FA', flag: '#F9B9BE', danger: '#F9B9BE' } },
  { id: 'black', name: 'Black', base: 'dark', colors: dark },
  // Palette taken from clermontdigital.com.au: navy, maroon, red, steel blue, cream.
  tint('clermont-digital', 'Clermont Digital', {
    titleBg: '#003049', titleFg: '#FDF0D5', searchBg: '#FFF8EA', searchFg: '#003049',
    accent: '#C1121F', accentHover: '#780000', accentFg: '#FFFFFF', link: '#780000',
    appBg: '#F9F0E0', paneBg: '#FFF8EA', listBg: '#FFFDF8', readingBg: '#FFFFFF',
    ribbonBg: '#FFFDF8', railBg: '#003049', railFg: '#C4D7E3', railActive: '#FDF0D5',
    text: '#003049', text2: '#2E5266', text3: '#4F6B7A', border: '#E3D5B8',
    hover: '#FDF0D5', selected: '#D3E2EB', selectedInactive: '#EFE6D3', unread: '#C1121F',
    flag: '#C1121F', danger: '#780000', infoBg: '#FDF0D5', infoBorder: '#669BBC',
  }, 'Poppins'),
  // Palette taken from solarjuice.com.au: sunny yellow, near-black, dark gold for links, warm white.
  tint('solar-juice', 'Solar Juice', {
    titleBg: '#FEBF12', titleFg: '#111827', searchBg: '#FFF6D6', searchFg: '#111827',
    accent: '#111827', accentHover: '#374151', accentFg: '#FFD34D', link: '#7A5600',
    appBg: '#F6F7F9', paneBg: '#FFFAF0', listBg: '#FFFFFF', readingBg: '#FFFFFF',
    ribbonBg: '#FFFFFF', railBg: '#111827', railFg: '#D1D5DB', railActive: '#FEBF12',
    text: '#111827', text2: '#374151', text3: '#4B5563', border: '#D1D5DB',
    hover: '#FFF6D6', selected: '#FFE59A', selectedInactive: '#E5E7EB', unread: '#7A5600',
    flag: '#B91C1C', danger: '#B91C1C', infoBg: '#FFF6D6', infoBorder: '#E0A800',
  }, 'Albert Sans'),
  tint('forest', 'Forest', { titleBg: '#0E5A34', accent: '#107C41', accentHover: '#0E5A34', link: '#0E5A34', railActive: '#107C41', unread: '#107C41', selected: '#D3EBDD', searchBg: '#E7F3EC' }),
  tint('plum', 'Plum', { titleBg: '#5C2E91', accent: '#6B3FA0', accentHover: '#4F2680', link: '#5C2E91', railActive: '#5C2E91', unread: '#6B3FA0', selected: '#E6DAF3', searchBg: '#F0E9F8' }),
  tint('ember', 'Ember', { titleBg: '#9C3A12', accent: '#B5431A', accentHover: '#8A3310', link: '#8F3510', railActive: '#B5431A', unread: '#B5431A', selected: '#FADFD3', searchBg: '#FCEEE8' }),
  { id: 'high-contrast', name: 'High Contrast', base: 'dark', colors: { ...dark, titleBg: '#000000', appBg: '#000000', paneBg: '#000000', listBg: '#000000', readingBg: '#000000', ribbonBg: '#000000', railBg: '#000000', border: '#FFFFFF', accent: '#1AEBFF', accentHover: '#8EF6FF', accentFg: '#000000', link: '#FFFF00', railActive: '#1AEBFF', selected: '#004A5C', selectedInactive: '#333333', unread: '#1AEBFF', text2: '#FFFFFF', text3: '#FFFFFF', hover: '#1F1F1F', infoBg: '#000000', infoBorder: '#FFFF00' } },
];

export const SKINS: { id: SkinId; name: string; description: string }[] = [
  { id: 'modern', name: 'Modern', description: 'Current Outlook: rounded ribbon card, vertical app bar' },
  { id: 'classic', name: 'Classic 2016', description: 'Flat and square, with the app switcher under the folder list' },
  { id: 'soft', name: 'Soft', description: 'Floating panes with wide gaps and larger corners' },
];

export const COLOR_LABELS: Record<keyof ThemeColors, string> = {
  titleBg: 'Title bar', titleFg: 'Title bar text', searchBg: 'Search box', searchFg: 'Search box text',
  accent: 'Buttons and highlights', accentHover: 'Buttons, pointed at', accentFg: 'Text on buttons', link: 'Links',
  appBg: 'Window background', paneBg: 'Folder pane', listBg: 'Message list', readingBg: 'Reading pane',
  ribbonBg: 'Ribbon', railBg: 'App bar', railFg: 'App bar icons', railActive: 'App bar, current app',
  text: 'Text', text2: 'Secondary text', text3: 'Faint text', border: 'Lines',
  hover: 'Row, pointed at', selected: 'Row, selected', selectedInactive: 'Row, selected elsewhere', unread: 'Unread mail',
  flag: 'Flags', danger: 'Warnings', infoBg: 'Notice bar', infoBorder: 'Notice bar edge',
};

/** Build a full theme from one colour, so anyone can make their own without filling in 28 boxes. */
export function themeFromAccent(id: string, name: string, hex: string, base: 'light' | 'dark'): Theme {
  const from = base === 'light' ? light : dark;
  const c = parse(hex);
  // Keep white text on the title bar readable whatever colour was picked.
  let title = c;
  while (contrast(title, [255, 255, 255]) < 4.5) title = mix(title, [0, 0, 0], 0.08);
  let accent = c;
  const bg = parse(from.listBg);
  while (contrast(accent, bg) < 4.5) accent = mix(accent, base === 'light' ? [0, 0, 0] : [255, 255, 255], 0.08);
  const accentFg = contrast(accent, [255, 255, 255]) >= contrast(accent, [0, 0, 0]) ? '#FFFFFF' : '#0A0A0A';
  return { id, name, base, colors: { ...from,
    titleBg: hexOf(title), titleFg: '#FFFFFF', accent: hexOf(accent), accentFg,
    accentHover: hexOf(mix(accent, accentFg === '#FFFFFF' ? [0, 0, 0] : [255, 255, 255], 0.16)), // away from the text on it
    link: hexOf(accent), railActive: hexOf(accent), unread: hexOf(accent),
    selected: hexOf(mix(accent, bg, base === 'light' ? 0.8 : 0.65)),
    searchBg: base === 'light' ? hexOf(mix(title, [255, 255, 255], 0.9)) : from.searchBg } };
}

type RGB = [number, number, number];
export function parse(hex: string): RGB { const n = parseInt(hex.replace('#', ''), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
function hexOf(c: RGB) { return '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase(); }
function mix(a: RGB, b: RGB, t: number): RGB { return [0, 1, 2].map(i => a[i]! + (b[i]! - a[i]!) * t) as RGB; }
function luminance(c: RGB) { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }) as RGB; return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
export function contrast(a: RGB, b: RGB) { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number]; return (x + 0.05) / (y + 0.05); }

/** Validate a theme file someone shared. Returns null unless every colour is a plain hex value. */
export function readTheme(json: unknown): Theme | null {
  const t = json as Theme;
  if (!t || typeof t !== 'object' || typeof t.name !== 'string' || !['light', 'dark'].includes(t.base) || typeof t.colors !== 'object' || !t.colors) return null;
  const colors = {} as ThemeColors;
  for (const k of Object.keys(light) as (keyof ThemeColors)[]) {
    const v = t.colors[k] ?? (t.base === 'dark' ? dark : light)[k];
    if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v)) return null;
    colors[k] = v;
  }
  return { id: 'custom-' + t.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40), name: t.name.slice(0, 40), base: t.base, colors };
}

/** Sizes for everything in every window, in percent. */
export const TEXT_SIZES = [80, 90, 100, 110, 125, 150];
