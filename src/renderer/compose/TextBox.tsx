import { useEffect, useRef, useState } from 'react';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, toast, useStore } from '../lib/store.ts';
import { LinkDialog } from './insert.tsx';
import { Pictures } from './pictures.ts';
import { FONT_LIST } from './ribbon.ts';
import { fontName, fontStack, NO_FORMAT, RichText, SIZES, type Format } from './richtext.ts';
import '../styles/compose.css';

const asDataUrl = (f: Blob) => new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result as string); r.onerror = () => no(r.error); r.readAsDataURL(f); });

/**
 * A short formatted text inside a dialog: a signature, an automatic reply. html is what it starts with, and may come from anywhere.
 * pictures: small ones may go in, as part of the text itself. Without them there are lists, and boxes for the font and its size.
 */
export function TextBox({ html, label, pictures, disabled, onChange }: { html: string; label: string; pictures?: boolean; disabled?: boolean; onChange: (el: HTMLElement) => void }) {
  const box = useRef<HTMLDivElement>(null), rt = useRef<RichText>(null!), [f, setF] = useState<Format>(NO_FORMAT), [link, setLink] = useState<{ text: string; href: string } | null>(null);
  const settings = useStore(s => s.settings), changed = useRef(onChange); changed.current = onChange;
  const addPictures = async (files: Blob[]) => {
    if (!pictures) { toast('Only text can go in here, no pictures or files.', { error: true }); return; }
    for (const x of files) {
      if (!/^image\/(png|jpeg|gif|webp)$/.test(x.type)) continue;
      if (x.size > 500_000) { toast('That picture is over 500 KB, which would be added to every message you send. Choose a smaller one.', { error: true }); continue; }
      rt.current.insertHtml(`<img src="${await asDataUrl(x)}" alt="">`);
    }
  };
  useEffect(() => {
    const el = box.current!, inText = () => [...el.querySelectorAll('img')], from = (i: HTMLImageElement) => i.dataset.remote ?? i.dataset.cid ?? i.src;
    el.style.fontFamily = settings.replyFont; el.style.fontSize = `${settings.replySize}pt`;
    const askLink = () => setLink({ text: rt.current.linkText(), href: rt.current.link()?.getAttribute('href') ?? '' });
    const r = rt.current = new RichText(el, new Pictures(0), { change: () => { if (!pictures) for (const i of inText()) if (!had.has(from(i))) i.remove(); changed.current(el); }, format: setF, files: l => void addPictures(l), embed: () => {}, askLink }, true);
    r.load(html);
    const had = new Set(inText().map(from)); // pasted ones go again, also those on the web; those that were there stay
    setF(x => ({ ...x, font: fontName(el.style.fontFamily), size: Math.round(parseFloat(getComputedStyle(el).fontSize) * 1.5) / 2 }));
    return () => r.destroy();
  }, []);
  const tool = (name: string, icon: string, run: () => void, on?: boolean) => <button type="button" className={`icon-btn${on ? ' on' : ''}`} title={name} aria-label={name} aria-pressed={on} onMouseDown={e => e.preventDefault()} onClick={run}><Icon name={icon} size={18} /></button>;
  const later = (fn: () => void) => { setLink(null); requestAnimationFrame(fn); };
  /** Choosing with the arrow keys goes from one to the next, so the focus has to stay. */
  const pick = (e: React.ChangeEvent<HTMLSelectElement>, run: () => void) => { const el = e.target, keys = el.matches(':focus-visible'); run(); if (keys) el.focus(); };
  const fonts = !f.font || FONT_LIST.includes(f.font) ? FONT_LIST : [f.font, ...FONT_LIST], sizes = !f.size || SIZES.includes(f.size) ? SIZES : [...SIZES, f.size].sort((a, b) => a - b);
  return <fieldset className="sig-edit" disabled={disabled}><div className="sig-tools" role="toolbar" aria-label="Formatting">
    {!pictures && <><select className="font" title="Font" aria-label="Font" value={f.font} onChange={e => pick(e, () => rt.current.exec('fontName', fontStack(e.target.value)))}>{fonts.map(x => <option key={x}>{x}</option>)}</select>
      <select className="size" title="Font size" aria-label="Font size" value={f.size} onChange={e => pick(e, () => rt.current.setSize(Number(e.target.value)))}>{sizes.map(x => <option key={x}>{x}</option>)}</select></>}
    {tool('Bold', 'text_bold', () => rt.current.exec('bold'), f.bold)}{tool('Italic', 'text_italic', () => rt.current.exec('italic'), f.italic)}{tool('Underline', 'text_underline', () => rt.current.exec('underline'), f.underline)}
    <input type="color" title="Text colour" aria-label="Text colour" defaultValue="#1F4E79" onChange={e => rt.current.exec('foreColor', e.target.value)} />
    {pictures ? <>{tool('Smaller text', 'font_decrease', () => rt.current.setSize(Math.max(8, f.size - 1)))}{tool('Bigger text', 'font_increase', () => rt.current.setSize(f.size + 1))}</>
      : <>{tool('Bullets', 'text_bullet_list_ltr', () => rt.current.exec('insertUnorderedList'), f.bullets)}{tool('Numbering', 'text_number_list_ltr', () => rt.current.exec('insertOrderedList'), f.numbers)}
        {tool('Decrease indent', 'text_indent_decrease_ltr', () => rt.current.exec('outdent'))}{tool('Increase indent', 'text_indent_increase_ltr', () => rt.current.exec('indent'))}</>}
    {tool('Link', 'link', () => setLink({ text: rt.current.linkText(), href: rt.current.link()?.getAttribute('href') ?? '' }), f.link)}
    {pictures && tool('Picture', 'image', () => void attempt(call('host.pickFiles', 'image')).then(l => addPictures((l ?? []).map(x => new Blob([x.data! as BlobPart], { type: x.mime })))))}
  </div><div ref={box} className="cw-page small selectable" contentEditable={!disabled} suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label={label} aria-disabled={disabled || undefined} spellCheck />
    {link && <LinkDialog {...link} onClose={() => later(() => rt.current.restore())} onSave={(t, h) => later(() => rt.current.setLink(t, h))} onRemove={link.href ? () => later(() => rt.current.unlink()) : undefined} />}</fieldset>;
}
