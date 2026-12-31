import { useEffect, useRef, useState } from 'react';
import { ownAccounts } from '../../shared/accounts.ts';
import type { MessageDetail, Task } from '../../shared/types.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { useStore } from '../lib/store.ts';
import { Avatar, Button, openMenu } from '../lib/ui.tsx';
import { DateField } from '../calendar/pickers.tsx';
import { accountLabel } from '../calendar/store.ts';
import { isOverdue } from '../mail/followup.ts';
import { change, complete, dueMenu, dueText, followMenu, openMessage, remove } from './store.ts';

export function TaskDetail({ task, now }: { task: Task; now: number }) { return task.messageId === null ? <Own task={task} now={now} /> : <Flagged task={task} id={task.messageId} now={now} />; }

/** Changes save by themselves: at once for choices, and after a pause or on leaving for typing. */
function Own({ task }: { task: Task; now: number }) {
  const accounts = ownAccounts(useStore(s => s.accounts)), account = accounts.find(a => a.id === task.accountId);
  const [subject, setSubject] = useState(task.subject), [notes, setNotes] = useState(task.notes);
  // What another device changed is taken over, unless something else was typed here meanwhile. Otherwise the old text would be saved over it.
  const from = useRef({ subject: task.subject, notes: task.notes });
  if (task.subject !== from.current.subject) { if (subject === from.current.subject) setSubject(task.subject); from.current.subject = task.subject; }
  if (task.notes !== from.current.notes) { if (notes === from.current.notes) setNotes(task.notes); from.current.notes = task.notes; }
  const latest = useRef({ task, subject, notes });
  latest.current = { task, subject, notes };
  const save = () => { const { task: t, subject: s, notes: n } = latest.current, name = s.trim() || t.subject; if (name !== t.subject || n !== t.notes) void change(t, { subject: name, notes: n }); };
  useEffect(() => { const t = setTimeout(save, 900); return () => clearTimeout(t); }, [subject, notes]);
  useEffect(() => save, []);
  return <div className="detail">
    <div className="detail-top">
      <button role="checkbox" aria-checked={task.done} aria-label="Complete" className="tick" onClick={() => void complete(task)}><Icon name={task.done ? 'checkmark_circle' : 'circle'} filled={task.done} size={24} /></button>
      <textarea rows={1} className={'detail-name' + (task.done ? ' done' : '')} aria-label="Task" value={subject} maxLength={255} onChange={e => setSubject(e.target.value.replace(/\n/g, ' '))} onBlur={() => { save(); if (!subject.trim()) setSubject(task.subject); }} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); save(); } }} />
      <button className={'icon-btn star' + (task.importance === 2 ? ' on' : '')} aria-pressed={task.importance === 2} aria-label="High importance" title="High importance" onClick={() => void change(task, { importance: task.importance === 2 ? 1 : 2 })}><Icon name="star" filled={task.importance === 2} /></button>
    </div>
    <div className="detail-row"><span>Due</span><span className="detail-due"><DateField label="Due date" placeholder="No date" value={task.due} onChange={due => void change(task, { due })} />
      <button className="btn" aria-haspopup="menu" aria-label="Quick due dates" onClick={e => openMenu(e.currentTarget, dueMenu(task, e.currentTarget))}><Icon name="chevron_down" size={12} /></button></span></div>
    <label className="detail-notes"><span>Notes</span><textarea value={notes} placeholder="Add notes" onChange={e => setNotes(e.target.value)} onBlur={save} /></label>
    <footer className="detail-foot"><span>{accounts.length > 1 && account ? `Kept in ${accountLabel(account)}` : ''}</span><Button icon="delete" onClick={() => void remove(task)}>Delete</Button></footer>
  </div>;
}

function Flagged({ task, id, now }: { task: Task; id: number; now: number }) {
  const [m, setM] = useState<MessageDetail | null | undefined>(), [error, setError] = useState('');
  useEffect(() => { let live = true; call('messages.get', id).then(v => { if (live) setM(v); }, e => { if (live) setError((e as Error).message); }); return () => { live = false; }; }, [id]);
  return <div className="detail">
    <div className="detail-top"><Icon name="flag" filled={!task.done} className="detail-flag" /><h2 className="selectable">{task.subject || '(No subject)'}</h2></div>
    <div className="detail-row"><span>Due</span><span className="detail-due"><button className={'btn due-pick' + (isOverdue({ flag: task.done ? 2 : 1, flagDue: task.due }, now) ? ' overdue' : '')} aria-haspopup="menu" aria-label={task.due === null ? 'Set a due date' : `Due ${dueText(task.due, now)}. Change the due date`} onClick={e => openMenu(e.currentTarget, followMenu(task))}>{task.due === null ? 'No date' : dueText(task.due, now)}<Icon name="chevron_down" size={12} /></button></span></div>
    {error || m === null ? <p className="quiet">{error || 'This message is no longer in your mailbox.'}</p> : m && <div className="detail-mail">
      <Avatar name={m.fromName} address={m.fromAddr} size={36} /><div><b>{m.fromName || m.fromAddr}</b><small>{new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(m.received)}</small></div>
      <p className="selectable">{m.preview}</p></div>}
    <div className="detail-actions"><Button primary icon="mail_read" onClick={() => openMessage(task)}>Open message</Button><Button icon="checkmark_circle" onClick={() => void complete(task)}>{task.done ? 'Not complete' : 'Mark complete'}</Button><Button icon="flag_off" onClick={() => void remove(task)}>Remove flag</Button></div>
  </div>;
}
