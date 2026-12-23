import type { Importance, Signature } from '../../shared/types.ts';
import { shortcut } from '../lib/api.ts';
import type { MenuItem } from '../lib/ui.tsx';
import type { RibbonGroup, RibbonItem, RibbonTab } from '../mail/ribbon-types.ts';
import { SIZES, fontStack, nextSize, type Format, type RichText } from './richtext.ts';

const FONTS = ['Aptos', 'Arial', 'Calibri', 'Cambria', 'Candara', 'Comic Sans MS', 'Consolas', 'Courier New', 'Garamond', 'Georgia', 'Helvetica', 'Palatino Linotype', 'Segoe UI', 'Tahoma', 'Times New Roman', 'Trebuchet MS', 'Verdana'];
export const FONT_LIST = FONTS;
const INK: [string, string][] = [['Automatic', '#000000'], ['Dark red', '#C00000'], ['Red', '#FF0000'], ['Orange', '#ED7D31'], ['Gold', '#BF8F00'], ['Green', '#00803C'], ['Teal', '#007C89'], ['Blue', '#0070C0'], ['Dark blue', '#002060'], ['Purple', '#7030A0'], ['Grey', '#595959'], ['White', '#FFFFFF']];
const MARKER: [string, string][] = [['Yellow', '#FFFF00'], ['Bright green', '#7CFC00'], ['Turquoise', '#7DF9FF'], ['Pink', '#FFB3DE'], ['Orange', '#FFD08A'], ['Grey', '#D9D9D9']];

export interface RibbonState {
  format: Format; ink: string; marker: string; importance: Importance; readReceipt: boolean; flagged: boolean;
  bcc: boolean; from: boolean; signatures: Signature[]; darkPaper: boolean | null;
  /** The single-row ribbon drops labels when space is short, but the font's name and size have to stay. */
  row: boolean;
}
export interface RibbonActions {
  text: () => RichText; clip: (a: 'cut' | 'copy' | 'paste' | 'pasteAndMatchStyle') => void;
  attach: () => void; picture: () => void; link: () => void; table: (el: HTMLElement) => void; emoji: (el: HTMLElement) => void;
  signature: (html: string | null) => void; editSignatures: () => void; ink: (c: string) => void; marker: (c: string | null) => void; moreInk: () => void;
  importance: (i: Importance) => void; receipt: () => void; flag: () => void; bcc: () => void; from: () => void; paper: () => void; later: () => void; save: () => void; discard: () => void;
}

export function composeTabs(s: RibbonState, a: RibbonActions): RibbonTab[] {
  const f = s.format, run = (cmd: string) => () => { a.text().exec(cmd); };
  const small = (id: string, label: string, icon: string, go: (el: HTMLElement) => void, more: Partial<RibbonItem> = {}): RibbonItem => ({ id, label, icon, run: go, ...more });
  const keys = (label: string, k: string) => `${label} (${shortcut(k)})`;

  const clipboard: RibbonGroup = { label: 'Clipboard', items: [
    { id: 'paste', label: 'Paste', icon: 'clipboard_paste', size: 'large', tone: 'orange', run: () => a.clip('paste'), menu: () => [{ label: 'Keep formatting', icon: 'clipboard_paste', shortcut: shortcut('Ctrl+V'), run: () => a.clip('paste') }, { label: 'Text only', icon: 'clipboard_text_ltr', run: () => a.clip('pasteAndMatchStyle') }] },
    small('cut', 'Cut', 'cut', () => a.clip('cut'), { tip: keys('Cut', 'Ctrl+X') }), small('copy', 'Copy', 'copy', () => a.clip('copy'), { tip: keys('Copy', 'Ctrl+C') }),
  ] };
  const basic: RibbonGroup = { label: 'Basic Text', items: [
    { id: 'font', label: f.font || 'Font', icon: 'text_font', size: s.row ? 'large' : 'small', tip: 'Font', menu: () => (FONTS.some(x => x === f.font) || !f.font ? FONTS : [f.font, ...FONTS]).map((x): MenuItem => ({ label: x, checked: x === f.font, run: () => { a.text().exec('fontName', fontStack(x)); } })) },
    { id: 'size', label: f.size ? String(f.size) : '', icon: 'text_font_size', size: s.row ? 'large' : 'small', tip: 'Font size', menu: () => SIZES.map((x): MenuItem => ({ label: String(x), checked: x === f.size, run: () => a.text().setSize(x) })) },
    small('grow', 'Bigger text', 'font_increase', () => a.text().setSize(nextSize(f.size, 1)), { tip: keys('Bigger text', 'Ctrl+Shift+>') }),
    small('shrink', 'Smaller text', 'font_decrease', () => a.text().setSize(nextSize(f.size, -1)), { tip: keys('Smaller text', 'Ctrl+Shift+<') }),
    small('clear', 'Clear formatting', 'text_clear_formatting', run('removeFormat'), { tip: keys('Clear formatting', 'Ctrl+Space') }),
    small('bold', 'Bold', 'text_bold', run('bold'), { active: f.bold, tip: keys('Bold', 'Ctrl+B') }), small('italic', 'Italic', 'text_italic', run('italic'), { active: f.italic, tip: keys('Italic', 'Ctrl+I') }),
    small('underline', 'Underline', 'text_underline', run('underline'), { active: f.underline, tip: keys('Underline', 'Ctrl+U') }), small('strike', 'Strikethrough', 'text_strikethrough', run('strikeThrough'), { active: f.strike }),
    small('marker', 'Highlight', 'highlight', () => a.marker(s.marker), { menu: () => [...MARKER.map(([label, c]): MenuItem => ({ label, swatch: c, run: () => a.marker(c) })), 'separator', { label: 'No colour', run: () => a.marker(null) }] }),
    small('ink', 'Text colour', 'text_color', () => a.ink(s.ink), { menu: () => [...INK.map(([label, c]): MenuItem => ({ label, swatch: c, run: () => a.ink(c) })), 'separator', { label: 'More colours…', icon: 'color', run: a.moreInk }] }),
    small('bullets', 'Bullets', 'text_bullet_list_ltr', run('insertUnorderedList'), { active: f.bullets, tip: keys('Bullets', 'Ctrl+Shift+L') }), small('numbers', 'Numbering', 'text_number_list_ltr', run('insertOrderedList'), { active: f.numbers }),
    small('outdent', 'Decrease indent', 'text_indent_decrease_ltr', run('outdent')), small('indent', 'Increase indent', 'text_indent_increase_ltr', run('indent')),
    small('left', 'Align left', 'text_align_left', run('justifyLeft'), { active: f.align === 'left', tip: keys('Align left', 'Ctrl+L') }), small('center', 'Centre', 'text_align_center', run('justifyCenter'), { active: f.align === 'center', tip: keys('Centre', 'Ctrl+E') }), small('right', 'Align right', 'text_align_right', run('justifyRight'), { active: f.align === 'right', tip: keys('Align right', 'Ctrl+R') }),
  ] };
  const signature: RibbonItem = { id: 'signature', label: 'Signature', icon: 'signature', size: 'large', tone: 'purple', menu: () => [
    ...s.signatures.map((x): MenuItem => ({ label: x.name, run: () => a.signature(x.html) })), ...(s.signatures.length ? ['separator' as const] : []),
    { label: 'No signature', run: () => a.signature(null) }, { label: 'Edit signatures…', icon: 'edit', run: a.editSignatures },
  ] };
  const attach: RibbonItem = { id: 'attach', label: 'Attach File', icon: 'attach', size: 'large', tone: 'blue', run: a.attach };
  const tags: RibbonGroup = { label: 'Tags', items: [
    small('flag', 'Follow Up', 'flag', a.flag, { tone: 'red', active: s.flagged }),
    small('high', 'High Importance', 'important', () => a.importance(s.importance === 2 ? 1 : 2), { tone: 'red', active: s.importance === 2 }),
    small('low', 'Low Importance', 'arrow_down', () => a.importance(s.importance === 0 ? 1 : 0), { tone: 'blue', active: s.importance === 0 }),
  ] };
  return [
    { id: 'message', label: 'Message', groups: [clipboard, basic, { label: 'Include', items: [attach, signature] }, tags] },
    { id: 'insert', label: 'Insert', groups: [
      { label: 'Include', items: [attach, signature] },
      { label: 'Illustrations', items: [{ id: 'picture', label: 'Pictures', icon: 'image', size: 'large', tone: 'green', run: a.picture }, { id: 'emoji', label: 'Emoji', icon: 'emoji', size: 'large', tone: 'orange', run: a.emoji }] },
      { label: 'Tables', items: [{ id: 'table', label: 'Table', icon: 'table', size: 'large', tone: 'blue', run: a.table }] },
      { label: 'Links', items: [{ id: 'link', label: 'Link', icon: 'link', size: 'large', tone: 'blue', active: f.link, run: a.link, tip: keys('Link', 'Ctrl+K') }] },
      { label: 'Symbols', items: [{ id: 'line', label: 'Horizontal Line', icon: 'line_horizontal_1', size: 'large', run: run('insertHorizontalRule') }] },
    ] },
    { id: 'options', label: 'Options', groups: [
      { label: 'Show Fields', items: [{ id: 'bcc', label: 'Bcc', icon: 'people', size: 'large', tone: 'blue', active: s.bcc, run: a.bcc }, { id: 'from', label: 'From', icon: 'person_mail', size: 'large', tone: 'blue', active: s.from, run: a.from }] },
      { label: 'Tracking', items: [{ id: 'receipt', label: 'Read Receipt', icon: 'receipt', size: 'large', tone: 'green', active: s.readReceipt, run: a.receipt, tip: 'Ask people to confirm that they have read this message' }] },
      ...(s.darkPaper === null ? [] : [{ label: 'View', items: [{ id: 'paper', label: s.darkPaper ? 'Light Background' : 'Dark Background', icon: 'dark_theme', size: 'large' as const, run: a.paper, tip: 'Only changes how the message looks to you' }] }]),
      { label: 'More Options', items: [{ id: 'later', label: 'Delay Delivery', icon: 'mail_clock', size: 'large', tone: 'blue', run: a.later, tip: 'Send this message later, at a time you choose' }] },
      { label: 'Draft', items: [{ id: 'save', label: 'Save', icon: 'save', size: 'large', tone: 'purple', run: a.save, tip: keys('Save', 'Ctrl+S') }, { id: 'discard', label: 'Discard', icon: 'delete', size: 'large', run: a.discard }] },
    ] },
    { id: 'format', label: 'Format Text', groups: [clipboard, basic, { label: 'Insert', items: [{ id: 'flink', label: 'Link', icon: 'link', size: 'large', tone: 'blue', active: f.link, run: a.link }, { id: 'ftable', label: 'Table', icon: 'table', size: 'large', tone: 'blue', run: a.table }] }] },
  ];
}
