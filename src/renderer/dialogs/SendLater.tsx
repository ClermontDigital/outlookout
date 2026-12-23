import { useEffect, useId, useRef, useState } from 'react';
import { APP_NAME } from '../../shared/brand.ts';
import { at as on, minuteOf, startOfDay } from '../calendar/layout.ts';
import { DateField, TimeField } from '../calendar/pickers.tsx';
import { moments, nextHour, zoneName } from '../compose/later.ts';
import { useStore } from '../lib/store.ts';
import { Button } from '../lib/ui.tsx';
import { fullTime, whenText } from '../mail/format.ts';
import { Dialog } from './Frame.tsx';
import '../styles/modules.css';

export function SendLater({ at, onDone, onClose }: { at?: number; onDone?: (at: number | null) => void; onClose: () => void }) {
  const workStart = useStore(s => s.settings.workStart), [choices] = useState(() => moments(Date.now(), workStart)), id = useId();
  const [own, setOwn] = useState(at ?? nextHour(Date.now())), [pick, setPick] = useState(at === undefined ? 0 : choices.findIndex(c => c.at === at));
  const answer = useRef(onDone); answer.current = onDone;
  // However this goes away, whoever asked gets an answer. In a moment, because React may only be taking it down to put it straight back.
  const open = useRef(true); useEffect(() => { open.current = true; return () => { open.current = false; setTimeout(() => { if (!open.current) answer.current?.(null); }); }; }, []);
  const [now, setNow] = useState(Date.now); useEffect(() => { const t = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(t); }, []);
  const when = choices[pick]?.at ?? own, late = when <= now, done = () => { if (when <= Date.now()) { setNow(Date.now()); return; } answer.current?.(when); onClose(); };
  const set = (t: number) => { setOwn(t); setPick(-1); };
  return <Dialog title={at === undefined ? 'Send later' : 'Change when this goes'} width={500} className="send-later" onClose={onClose}
    footer={<><Button onClick={onClose}>Cancel</Button><Button primary disabled={late} onClick={done}>{at === undefined ? 'Send later' : 'Change'}</Button></>}>
    <div className="choices" role="radiogroup" aria-label="When to send">
      {choices.map((c, i) => <label key={c.label} className="choice"><input type="radio" name={id} checked={pick === i} data-first={pick === i || undefined} onChange={() => setPick(i)} /><span><b>{c.label}</b><small>{fullTime(c.at)}</small></span></label>)}
      <div className="choice"><label><input type="radio" name={id} checked={pick < 0} data-first={pick < 0 || undefined} onChange={() => setPick(-1)} /><b>Another time</b></label>
        <DateField value={own} label="Date" invalid={pick < 0 && late} onChange={d => set(on(d, minuteOf(own)))} /><TimeField day={startOfDay(own)} value={own} label="Time" invalid={pick < 0 && late} onChange={set} /></div>
    </div>
    <p role="status" className={late ? 'poor' : undefined}>{late ? 'That time has already passed. Choose a later one.' : <>Goes <b>{whenText(when, now)}</b>, {zoneName(when)}.</>}</p>
    <p className="muted">{APP_NAME} has to be open on this computer then, and the computer awake. If not, your message goes as soon as {APP_NAME} is running again. If you travel or the clocks change, it still goes at this same moment.</p>
    <p className="muted">Until then it waits in the Outbox, where you can change the time or stop it.</p>
  </Dialog>;
}
