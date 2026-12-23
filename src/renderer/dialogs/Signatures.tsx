import { useEffect, useRef, useState } from 'react';
import type { Signature } from '../../shared/types.ts';
import { LinkDialog } from '../compose/insert.tsx';
import { Pictures } from '../compose/pictures.ts';
import { NO_FORMAT, RichText, type Format } from '../compose/richtext.ts';
import { clean } from '../compose/sanitize.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, get, saveSettings, toast, useStore } from '../lib/store.ts';
import { Button, Field } from '../lib/ui.tsx';
import '../styles/compose.css';

const asDataUrl = (f: Blob) => new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result as string); r.onerror = () => no(r.error); r.readAsDataURL(f); });

function SignatureText({ html, onChange }: { html: string; onChange: (html: string) => void }) {
  const box = useRef<HTMLDivElement>(null), rt = useRef<RichText>(null!), [f, setF] = useState<Format>(NO_FORMAT), [link, setLink] = useState<{ text: string; href: string } | null>(null);
  const settings = useStore(s => s.settings);
  const addPictures = async (files: Blob[]) => {
    for (const x of files) {
      if (!/^image\/(png|jpeg|gif|webp)$/.test(x.type)) continue;
      if (x.size > 500_000) { toast('That picture is over 500 KB, which would be added to every message you send. Choose a smaller one.', { error: true }); continue; }
      rt.current.insertHtml(`<img src="${await asDataUrl(x)}" alt="">`);
    }
  };
  useEffect(() => {
    const el = box.current!;
    el.style.fontFamily = settings.replyFont; el.style.fontSize = `${settings.replySize}pt`;
    const r = rt.current = new RichText(el, new Pictures(0), { change: () => onChange(clean(el.innerHTML)), format: setF, files: l => void addPictures(l), embed: () => {}, askLink: () => setLink({ text: r.linkText(), href: r.link()?.getAttribute('href') ?? '' }) }, true);
    r.load(html);
    return () => r.destroy();
  }, []);
  const tool = (label: string, icon: string, run: () => void, on?: boolean) => <button type="button" className={`icon-btn${on ? ' on' : ''}`} title={label} aria-label={label} aria-pressed={on} onMouseDown={e => e.preventDefault()} onClick={run}><Icon name={icon} size={18} /></button>;
  const later = (fn: () => void) => { setLink(null); requestAnimationFrame(fn); };
  return <div className="sig-edit"><div className="sig-tools" role="toolbar" aria-label="Formatting">
    {tool('Bold', 'text_bold', () => rt.current.exec('bold'), f.bold)}{tool('Italic', 'text_italic', () => rt.current.exec('italic'), f.italic)}{tool('Underline', 'text_underline', () => rt.current.exec('underline'), f.underline)}
    <input type="color" title="Text colour" aria-label="Text colour" defaultValue="#1F4E79" onChange={e => rt.current.exec('foreColor', e.target.value)} />
    {tool('Smaller text', 'font_decrease', () => rt.current.setSize(Math.max(8, f.size - 1)))}{tool('Bigger text', 'font_increase', () => rt.current.setSize(f.size + 1))}
    {tool('Link', 'link', () => setLink({ text: rt.current.linkText(), href: rt.current.link()?.getAttribute('href') ?? '' }), f.link)}
    {tool('Picture', 'image', () => void attempt(call('host.pickFiles', 'image')).then(l => addPictures((l ?? []).map(x => new Blob([x.data! as BlobPart], { type: x.mime })))))}
  </div><div ref={box} className="cw-page small selectable" contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label="Signature" spellCheck />
    {link && <LinkDialog {...link} onClose={() => later(() => rt.current.restore())} onSave={(t, h) => later(() => rt.current.setLink(t, h))} onRemove={link.href ? () => later(() => rt.current.unlink()) : undefined} />}</div>;
}

export function Signatures() {
  const s = useStore(x => x.settings);
  const [open, setOpen] = useState<string | null>(s.signatures[0]?.id ?? null), timer = useRef<ReturnType<typeof setTimeout>>(undefined), waiting = useRef<Signature[] | null>(null);
  const flush = () => { clearTimeout(timer.current); if (waiting.current) { const signatures = waiting.current; waiting.current = null; void saveSettings({ signatures }); } };
  useEffect(() => flush, []);
  const change = (id: string, patch: Partial<Signature>) => { waiting.current = (waiting.current ?? get().settings.signatures).map(x => x.id === id ? { ...x, ...patch } : x); clearTimeout(timer.current); timer.current = setTimeout(flush, 500); };
  const add = () => { flush(); const id = crypto.randomUUID(), all = get().settings.signatures, name = get().accounts.find(a => a.kind !== 'local')?.name ?? ''; void saveSettings({ signatures: [...all, { id, name: all.length ? `Signature ${all.length + 1}` : 'Work', html: `<div>${name.replace(/[<&]/g, '')}</div>` }], ...(all.length ? {} : { signatureNew: id }) }); setOpen(id); };
  const remove = (id: string) => { flush(); const left = get().settings.signatures.filter(x => x.id !== id); void saveSettings({ signatures: left, ...(s.signatureNew === id ? { signatureNew: null } : {}), ...(s.signatureReply === id ? { signatureReply: null } : {}) }); setOpen(left[0]?.id ?? null); };
  const sig = s.signatures.find(x => x.id === open);
  const use = (label: string, key: 'signatureNew' | 'signatureReply') => <Field label={label}><select value={s[key] ?? ''} onChange={e => { flush(); void saveSettings({ [key]: e.target.value || null }); }}><option value="">No signature</option>{s.signatures.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>;
  return <><h3>Signatures</h3>
    <div className="bar">{s.signatures.length > 0 && <select aria-label="Signature to edit" value={open ?? ''} onChange={e => { flush(); setOpen(e.target.value); }}>{s.signatures.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select>}<Button icon="add" onClick={add}>New signature</Button>{sig && <Button icon="delete" onClick={() => remove(sig.id)}>Delete</Button>}</div>
    {sig && <div key={sig.id}><Field label="Name"><input defaultValue={sig.name} maxLength={60} onChange={e => change(sig.id, { name: e.target.value.trim() || 'Signature' })} /></Field><SignatureText html={sig.html} onChange={html => change(sig.id, { html })} /></div>}
    {s.signatures.length > 0 && <div className="pair">{use('New messages use', 'signatureNew')}{use('Replies and forwards use', 'signatureReply')}</div>}</>;
}
