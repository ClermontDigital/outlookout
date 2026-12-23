import { useEffect, useRef, useState } from 'react';
import type { Unsent } from '../../shared/types.ts';
import { call, on } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { applyTheme } from '../lib/theme.ts';
import { Button } from '../lib/ui.tsx';
import '../styles/dialogs.css';

const some = (n: number) => n === 1 ? '1 message' : `${n} messages`;
const named = (m: { subject: string }) => m.subject ? `“${m.subject}”` : 'Your message';
/** Long enough without anything going out to say so. */
const SLOW = 10_000;

/** Asks what to do with mail that hasn't left yet when Outlookout is asked to quit, and shows it going out. */
export default function QuitWindow() {
  const [waiting, setWaiting] = useState<Unsent[] | null>(null), [sending, setSending] = useState(false), [slow, setSlow] = useState(false), [trouble, setTrouble] = useState<string[]>([]);
  const seen = useRef(new Map<number, Unsent>()), moved = useRef(performance.now()), going = useRef(false); going.current = sending;
  const leave = (go: boolean) => void call('host.quit', go).catch(() => {});

  useEffect(() => {
    let busy = false, over = false, asked = 0, count = -1;
    const look = async () => {
      if (busy || over) return;
      busy = true;
      try {
        const now = await call('outbox.unsent');
        if (now.length !== count) { count = now.length; moved.current = performance.now(); }
        for (const m of now) seen.current.set(m.id, m);
        setWaiting(now); setSlow(performance.now() - moved.current > SLOW);
        if (!now.length) {
          over = true;
          // A message also leaves the queue when it fails.
          const bad: string[] = [];
          for (const m of seen.current.values()) {
            const o = (await call('messages.get', m.id).catch(() => null))?.outbox;
            if (o?.state === 'failed') bad.push(`${named(m)} wasn’t sent. ${o.error ?? ''}`.trim());
            else if (o?.state === 'uncertain') bad.push(`The connection dropped while ${named(m)} was being sent, so it may or may not have arrived.`);
          }
          if (bad.length) setTrouble(bad); else leave(true);
        } else if (going.current && performance.now() - asked > SLOW && !now.some(m => m.sending)) { asked = performance.now(); await call('outbox.sendNow'); }
      } catch { /* the engine is starting again; ask it in a moment */ }
      busy = false;
    };
    void call('settings.get').then(applyTheme).catch(() => {});
    void look();
    const timer = setInterval(() => void look(), 400), off = on('settings', e => applyTheme(e.settings));
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') leave(false); };
    addEventListener('keydown', key);
    return () => { over = true; clearInterval(timer); off(); removeEventListener('keydown', key); };
  }, []);

  const send = () => { moved.current = performance.now(); setSlow(false); setSending(true); void call('outbox.sendNow').catch(() => {}); };
  if (!waiting) return null;
  const total = seen.current.size, done = total - waiting.length, error = waiting.find(m => m.error)?.error, leavingNow = waiting.some(m => m.sending);
  const title = trouble.length ? 'Some mail wasn’t sent' : sending ? `Sending ${Math.min(done + 1, total)} of ${total}…` : `${some(waiting.length)} ${waiting.length === 1 ? 'hasn’t' : 'haven’t'} been sent yet`;
  return <main className="lk quit" aria-labelledby="quit-title">
    <header className="quit-bar">Quit Outlookout</header>
    <div className="quit-body">
      <Icon name={trouble.length ? 'warning' : 'mail_clock'} size={32} />
      <div>
        <h1 id="quit-title" role={sending ? 'status' : undefined}>{title}</h1>
        {trouble.length ? <><ul className="quit-trouble">{trouble.map(t => <li key={t}>{t}</li>)}</ul><p>You can find {trouble.length === 1 ? 'it' : 'them'} in the Outbox.</p></>
          : sending ? <><progress aria-label="Messages sent" value={done} max={total} />
            <p role="status">{error ?? (slow ? 'This is taking longer than usual.' : 'Outlookout closes as soon as everything has gone.')}</p>
            {(slow || error) && <p>{leavingNow ? 'If you quit now, there is no telling whether the message being sent will arrive.' : 'If you quit now, what is left stays in the Outbox and goes the next time you open Outlookout.'}</p>}</>
          : <><ul>{waiting.slice(0, 3).map(m => <li key={m.id}><b>{m.subject || '(no subject)'}</b>{m.to && ` to ${m.to}`}</li>)}{waiting.length > 3 && <li>and {some(waiting.length - 3)} more</li>}</ul>
            <p>{error ?? `If you quit without sending, ${waiting.length === 1 ? 'it stays in the Outbox and goes' : 'they stay in the Outbox and go'} the next time you open Outlookout.`}</p></>}
      </div>
    </div>
    <footer className="dialog-foot">
      <Button onClick={() => leave(false)}>{trouble.length || sending ? 'Don’t quit' : 'Cancel'}</Button>
      {trouble.length ? <Button primary autoFocus onClick={() => leave(true)}>Quit anyway</Button>
        : sending ? <Button onClick={() => leave(true)}>Quit now</Button>
        : <><Button onClick={() => leave(true)}>Quit without sending</Button><Button primary autoFocus onClick={send}>Send and quit</Button></>}
    </footer>
  </main>;
}
