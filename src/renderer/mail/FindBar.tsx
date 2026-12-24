import { useEffect, useRef, useState } from 'react';
import { call, on } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { count } from './format.ts';
import { focusList } from './keys.ts';

/**
 * Finds words in the open message. `asked` goes up each time someone asks for it, and `loaded` each time the message's
 * text is shown afresh, which loses the marks.
 */
export function FindBar({ id, asked, loaded, onClose }: { id: number; asked: number; loaded: number; onClose: () => void }) {
  const [words, setWords] = useState(''), [found, setFound] = useState<{ count: number; at: number } | null>(null);
  const box = useRef<HTMLInputElement>(null), was = useRef<Element | null>(null), at = useRef(0);
  const turn = useRef(0), again = useRef(0);
  /** Only the newest question counts. While the message is still on its way there is no answer yet, so it is asked again a few times. */
  const look = (nth: number, tries = 12) => {
    const mine = ++turn.current; clearTimeout(again.current);
    return call('host.findInMessage', id, words, nth).then(r => {
      if (!box.current || mine !== turn.current) return;
      if (r) { at.current = Math.max(0, r.at); setFound(words.trim() ? r : null); } else if (tries) again.current = window.setTimeout(() => void look(nth, tries - 1), 250);
    }, () => {});
  };
  useEffect(() => { const e = document.activeElement; if (e !== box.current) was.current = e; box.current!.focus(); box.current!.select(); }, [asked]);
  useEffect(() => { const t = setTimeout(() => void look(0), words ? 120 : 0); return () => clearTimeout(t); }, [words]);
  useEffect(() => { if (loaded && words) void look(at.current); }, [loaded]);
  useEffect(() => on('command', e => { if (e.command === 'find-next') void look(at.current + 1); }), [words]);
  useEffect(() => () => { clearTimeout(again.current); void call('host.findInMessage', id, '', 0).catch(() => {}); }, [id]);
  const close = () => { onClose(); if (was.current?.isConnected && was.current !== document.body) (was.current as HTMLElement).focus(); else setTimeout(focusList); };
  const none = found?.count === 0, step = (label: string, icon: string, d: 1 | -1) => <button type="button" className="icon-btn" aria-label={label} title={label} disabled={!found?.count} onClick={() => void look(at.current + d)}><Icon name={icon} size={16} /></button>;
  return <div className="mw-find" role="search" aria-label="Find in this message" onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}>
    <Icon name="search" size={16} />
    <input ref={box} type="text" aria-label="Find in this message" placeholder="Find in this message" spellCheck={false} value={words} aria-invalid={none || undefined} onChange={e => setWords(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); void look(at.current + (e.shiftKey ? -1 : 1)); } }} />
    <span className="mw-num" role="status">{!found ? '' : none ? 'Not found' : `${count(found.at + 1)} of ${found.count > 1000 ? 'more than 1,000' : count(found.count)}`}</span>
    {step('Previous match', 'chevron_up', -1)}{step('Next match', 'chevron_down', 1)}
    <button type="button" className="icon-btn" aria-label="Close" title="Close (Esc)" onClick={close}><Icon name="dismiss" size={16} /></button>
  </div>;
}
