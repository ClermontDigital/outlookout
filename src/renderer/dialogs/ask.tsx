import { useEffect, useState } from 'react';
import { Button } from '../lib/ui.tsx';
import { Dialog } from './Frame.tsx';

interface Question<T extends string> { title: string; text: string; buttons: { id: T; label: string; primary?: boolean; danger?: boolean }[] }
type Open = Question<string> & { answer: (id: string | null) => void };
let show: ((q: Open) => void) | null = null;

/** Ask something with a few named answers. Resolves to null when it is dismissed. */
export const ask = <T extends string>(q: Question<T>) => new Promise<T | null>(resolve => show ? show({ ...q, answer: resolve as Open['answer'] }) : resolve(null));

/** Render once per window. */
export function AskHost() {
  const [q, setQ] = useState<Open | null>(null);
  useEffect(() => { show = setQ; return () => { show = null; }; }, []);
  if (!q) return null;
  const done = (id: string | null) => { setQ(null); q.answer(id); };
  return <Dialog title={q.title} width={q.buttons.length > 2 ? 540 : 440} className="ask" onClose={() => done(null)} footer={q.buttons.map(b => <Button key={b.id} primary={b.primary} danger={b.danger} autoFocus={b.primary} onClick={() => done(b.id)}>{b.label}</Button>)}>
    <p className="ask-text">{q.text}</p>
  </Dialog>;
}
