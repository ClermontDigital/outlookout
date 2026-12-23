import { useState } from 'react';
import type { FollowUp as When } from '../../shared/types.ts';
import * as L from '../calendar/layout.ts';
import { DateField, TimeField } from '../calendar/pickers.tsx';
import { useStore } from '../lib/store.ts';
import { Button, Check } from '../lib/ui.tsx';
import { reminderFor } from '../mail/followup.ts';
import { Dialog } from './Frame.tsx';
import '../styles/modules.css';

/** Own days for a follow-up, and a reminder. */
export function FollowUp({ now, remind, onSave, onClose }: { now: When | null; remind?: boolean; onSave: (when: When) => void; onClose: () => void }) {
  const settings = useStore(s => s.settings), today = L.startOfDay(Date.now());
  const [start, setStart] = useState(now ? now.flagStart : today), [due, setDue] = useState(now ? now.flagDue : today);
  const waiting = now?.remindAt && now.remindAt > Date.now() ? now.remindAt : null;
  const [on, setOn] = useState(Boolean(remind || waiting)), [chosen, setChosen] = useState(waiting);
  // Until a time is chosen the reminder goes along with the day.
  const at = chosen ?? reminderFor(due, settings), late = on && at <= Date.now();
  return <Dialog title={remind ? 'Add reminder' : 'Follow up'} width={420} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button primary disabled={late} onClick={() => { onSave({ flagStart: start, flagDue: due, remindAt: on ? at : null }); onClose(); }}>OK</Button></>}>
    <div className="follow-up">
      <span>Start date</span><DateField label="Start date" placeholder="No date" value={start} onChange={d => { setStart(d); if (due === null || due < d) setDue(d); }} onClear={() => setStart(null)} />
      <span>Due date</span><DateField label="Due date" placeholder="No date" value={due} onChange={d => { setDue(d); if (start !== null && start > d) setStart(d); }} onClear={() => { setDue(null); setStart(null); }} />
      <Check label="Remind me" checked={on} onChange={setOn} />
      <span className="inline">{on && <><DateField label="Reminder date" invalid={late} value={L.startOfDay(at)} onChange={d => setChosen(L.at(d, L.minuteOf(at)))} /><TimeField label="Reminder time" invalid={late} day={at} value={at} onChange={setChosen} /></>}</span>
      {late && <p className="field-error" role="alert">That time has passed. Choose a later one.</p>}
    </div>
  </Dialog>;
}
