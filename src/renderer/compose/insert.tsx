import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, Field } from '../lib/ui.tsx';
import { Dialog } from '../dialogs/Frame.tsx';
import { tidyUrl } from './richtext.ts';

/** A small panel under a ribbon button. Escape or a click elsewhere closes it. */
function Popover({ at, label, onClose, children }: { at: DOMRect; label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: at.left, top: at.bottom + 2 });
  useLayoutEffect(() => {
    const r = ref.current!.getBoundingClientRect();
    setPos({ left: Math.max(4, Math.min(at.left, innerWidth - r.width - 4)), top: Math.max(4, Math.min(at.bottom + 2, innerHeight - r.height - 4)) });
    ref.current!.querySelector<HTMLElement>('input, [tabindex="0"]')?.focus();
  }, [at]);
  useEffect(() => {
    const away = (e: Event) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    addEventListener('pointerdown', away, true); addEventListener('resize', onClose);
    return () => { removeEventListener('pointerdown', away, true); removeEventListener('resize', onClose); };
  }, []);
  return createPortal(<div ref={ref} className="cw-pop" role="dialog" aria-label={label} style={pos} onKeyDown={e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); onClose(); } }}>{children}</div>, document.body);
}

const ROWS = 8, COLS = 10;
export function TablePicker({ at, onPick, onClose }: { at: DOMRect; onPick: (rows: number, cols: number) => void; onClose: () => void }) {
  const [size, setSize] = useState({ r: 1, c: 1 });
  const grid = useRef<HTMLDivElement>(null);
  const go = (r: number, c: number) => { r = Math.max(1, Math.min(ROWS, r)); c = Math.max(1, Math.min(COLS, c)); setSize({ r, c }); (grid.current!.children[(r - 1) * COLS + c - 1] as HTMLElement).focus(); };
  return <Popover at={at} label="Insert table" onClose={onClose}>
    <p className="cw-pop-title" aria-live="polite">{size.c} × {size.r} table</p>
    <div ref={grid} className="cw-table-grid" role="grid" onKeyDown={e => {
      const d = { ArrowRight: [0, 1], ArrowLeft: [0, -1], ArrowDown: [1, 0], ArrowUp: [-1, 0] }[e.key];
      if (d) { e.preventDefault(); go(size.r + d[0]!, size.c + d[1]!); }
    }}>{Array.from({ length: ROWS * COLS }, (_, i) => {
      const r = Math.floor(i / COLS) + 1, c = i % COLS + 1;
      return <button key={i} type="button" tabIndex={i ? -1 : 0} className={r <= size.r && c <= size.c ? 'on' : ''} aria-label={`${c} columns by ${r} rows`} onPointerEnter={() => setSize({ r, c })} onClick={() => onPick(r, c)} />;
    })}</div>
  </Popover>;
}

const EMOJI = '😀 grinning smile happy|😃 smiling happy|😄 laughing happy|😁 beaming grin|😅 relieved sweat|😂 tears of joy laugh|🙂 slight smile|😉 wink|😊 blushing smile|😇 angel halo|😍 heart eyes love|😘 kiss|😋 yum tasty|😎 cool sunglasses|🤓 nerd glasses|🤔 thinking|😐 neutral|😬 grimace awkward|🙄 eye roll|😌 relieved calm|😴 sleeping tired|😷 mask sick|🤒 thermometer sick|🥳 party celebrate|😕 confused|🙁 frown sad|😮 surprised wow|😢 crying sad|😭 sobbing|😱 scream shock|😤 frustrated|😡 angry|🤯 mind blown|🤗 hug|🤝 handshake deal|👍 thumbs up yes|👎 thumbs down no|👏 clapping applause|🙌 raised hands hooray|🙏 thank you please|👋 wave hello|✌️ peace victory|🤞 fingers crossed luck|👌 ok|💪 strong muscle|👀 eyes look|❤️ red heart love|🧡 orange heart|💛 yellow heart|💚 green heart|💙 blue heart|💜 purple heart|💔 broken heart|⭐ star|🌟 glowing star|✨ sparkles|🔥 fire hot|🎉 party popper congratulations|🎂 birthday cake|🎁 gift present|🎈 balloon|🏆 trophy win|🥇 gold medal first|✅ check done yes|☑️ checkbox|❌ cross no|⚠️ warning|❗ exclamation important|❓ question|💡 idea light bulb|📌 pin|📎 paperclip attachment|📅 calendar date|⏰ alarm clock time|⏳ hourglass wait|📞 phone call|📧 email|📷 camera photo|💻 laptop computer|🖨️ printer|📈 chart up growth|📉 chart down|💰 money|🧾 receipt invoice|🔒 lock secure|🔑 key|🔍 search|🛠️ tools fix|🚀 rocket launch|✈️ plane travel|🚗 car drive|🏠 home house|🏢 office building|🌏 globe australia asia|☀️ sun sunny|🌧️ rain|🌈 rainbow|❄️ snow cold|🌻 sunflower|🌱 seedling grow|🐶 dog|🐱 cat|☕ coffee|🍺 beer|🍷 wine|🍕 pizza|🍎 apple|🥪 sandwich lunch|⚽ football soccer|🎵 music|🎬 film'.split('|').map(e => { const i = e.indexOf(' '); return { char: e.slice(0, i), name: e.slice(i + 1) }; });
export function EmojiPicker({ at, onPick, onClose }: { at: DOMRect; onPick: (char: string) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const grid = useRef<HTMLDivElement>(null);
  const shown = EMOJI.filter(e => e.name.includes(q.trim().toLowerCase()));
  const move = (e: React.KeyboardEvent) => {
    const all = [...grid.current!.children] as HTMLElement[], i = all.indexOf(document.activeElement as HTMLElement);
    const d = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: i < 0 ? 1 : 10, ArrowUp: -10 }[e.key];
    if (!d || (i < 0 && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    if (i + d < 0) grid.current!.parentElement!.querySelector('input')!.focus(); else all[Math.min(i + d, all.length - 1)]?.focus();
  };
  return <Popover at={at} label="Insert emoji" onClose={onClose}><div onKeyDown={move}>
    <input type="search" placeholder="Search emoji" aria-label="Search emoji" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && shown[0]) { e.preventDefault(); onPick(shown[0].char); } }} />
    <div ref={grid} className="cw-emoji-grid">{shown.map(e => <button key={e.char} type="button" tabIndex={-1} title={e.name} aria-label={e.name} onClick={() => onPick(e.char)}>{e.char}</button>)}</div>
    {!shown.length && <p className="cw-pop-title">No emoji match “{q}”.</p>}
  </div></Popover>;
}

export function LinkDialog({ text, href, onSave, onRemove, onClose }: { text: string; href: string; onSave: (text: string, href: string) => void; onRemove?: () => void; onClose: () => void }) {
  const [t, setT] = useState(text), [u, setU] = useState(href), [error, setError] = useState('');
  const save = () => { const url = tidyUrl(u); if (!url) { setError('Enter a web address such as www.example.com, or an email address.'); return; } onSave(t.trim() || u.trim(), url); };
  return <Dialog title={href ? 'Edit link' : 'Insert link'} width={460} onClose={onClose} footer={<>{onRemove && <Button onClick={onRemove} style={{ marginRight: 'auto' }}>Remove link</Button>}<Button onClick={onClose}>Cancel</Button><Button primary onClick={save}>{href ? 'Update' : 'Insert'}</Button></>}>
    <form onSubmit={e => { e.preventDefault(); save(); }}>
      <Field label="Text to display"><input value={t} onChange={e => setT(e.target.value)} autoFocus={!text} /></Field>
      <Field label="Address" error={error}><input value={u} onChange={e => { setU(e.target.value); setError(''); }} autoFocus={!!text} placeholder="www.example.com" spellCheck={false} /></Field>
      <button hidden />
    </form>
  </Dialog>;
}
