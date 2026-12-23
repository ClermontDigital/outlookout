import { useState } from 'react';
import type { Answer } from '../../shared/types.ts';
import { Icon } from '../lib/icons.tsx';

export const SAID: Record<Answer, string> = { accepted: 'You accepted this.', tentative: 'You accepted this tentatively.', declined: 'You declined this.' };
const CHOICES: [Answer, string, string][] = [['accepted', 'Accept', 'checkmark'], ['tentative', 'Tentative', 'question_circle'], ['declined', 'Decline', 'dismiss']];

/** The three answers to an invitation, with the one that was given pressed in. */
export function Answers({ said, onAnswer }: { said: Answer | 'none' | null; onAnswer: (a: Answer) => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  return <div className="answers" role="group" aria-label="Your answer" aria-busy={busy}>{CHOICES.map(([id, label, icon]) => <button key={id} type="button" className={`btn ${id}`} aria-pressed={said === id}
    onClick={() => { if (busy) return; setBusy(true); void onAnswer(id).finally(() => setBusy(false)); }}><Icon name={icon} filled={said === id} size={16} />{label}</button>)}</div>;
}
