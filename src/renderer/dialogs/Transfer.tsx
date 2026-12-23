import { useEffect, useRef, useState } from 'react';
import type { JobProgress } from '../../shared/types.ts';
import { call, on } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, useStore } from '../lib/store.ts';
import { Button, Field } from '../lib/ui.tsx';
import { accountLabel } from './Accounts.tsx';
import { Dialog } from './Frame.tsx';
import { count } from '../mail/format.ts';

/** Follow one background job. Events can arrive before start() has returned its id, so recent ones are kept. */
function useJob() {
  const [id, setId] = useState<string | null>(null), [jobs, setJobs] = useState<Record<string, JobProgress>>({});
  useEffect(() => on('job', e => setJobs(j => ({ ...j, [e.job.id]: e.job }))), []);
  return { job: id ? jobs[id] ?? null : null, id, follow: setId };
}
function Progress({ job, noun }: { job: JobProgress | null; noun: string }) {
  const known = job?.total ? Math.min(1, job.done / job.total) : null;
  return <div className="progress" role="status">
    <p><b>{job?.label ?? 'Getting ready…'}</b></p>
    <progress value={known ?? undefined} max={1} aria-label={noun} />
    <p className="muted">{job ? `${count(job.done)}${job.total ? ` of ${count(job.total)}` : ''} ${noun}` : ''}</p>
  </div>;
}
function Result({ job, noun, done }: { job: JobProgress; noun: string; done: string }) {
  const good = job.state === 'done';
  return <div className="finished"><Icon name={good ? 'checkmark_circle' : job.state === 'failed' ? 'warning' : 'info'} filled size={44} className={good ? 'good' : job.state === 'failed' ? 'poor' : ''} />
    <p><b>{good ? done : job.state === 'failed' ? 'That didn’t finish' : 'Stopped'}</b></p>
    <p className="muted">{job.message ?? (good ? `${count(job.done)} ${noun}.` : job.done ? `${count(job.done)} ${noun} were finished before it stopped.` : '')}</p></div>;
}
const over = (j: JobProgress | null): j is JobProgress => !!j && j.state !== 'running';

const KINDS = { pst: ['Outlook data file', '.pst or .ost, including ones Outlook says are damaged', 'database'], mbox: ['Mailbox file', '.mbox from Gmail, or a folder from Thunderbird or Apple Mail', 'mail_multiple'], eml: ['Single messages', '.eml files, or a folder full of them', 'mail'] } as const;
type Kind = keyof typeof KINDS;

export function Import({ kind: asked, onClose }: { kind?: Kind; onClose: () => void }) {
  const { job, id, follow } = useJob();
  const [kind, setKind] = useState<Kind>(asked ?? 'pst'), [error, setError] = useState('');
  const start = async (folder = false) => {
    setError('');
    try { const files = await call('host.pickFiles', kind, folder); if (files.length) follow(await call('import.start', kind, files.map(f => f.path))); } catch (e) { setError((e as Error).message); }
  };
  if (id) return <Dialog title="Import mail" width={500} onClose={onClose} footer={over(job) ? <><Button onClick={() => follow(null)}>Import more</Button><Button primary autoFocus onClick={onClose}>Done</Button></> : <><Button onClick={() => void attempt(call('jobs.cancel', id))}>Stop</Button><Button primary onClick={onClose}>Continue in the background</Button></>}>
    {over(job) ? <Result job={job} noun="messages" done="Import finished" /> : <Progress job={job} noun="messages" />}
  </Dialog>;
  return <Dialog title="Import mail" width={500} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button>{kind !== 'pst' && <Button onClick={() => void start(true)}>Choose a folder…</Button>}<Button primary onClick={() => void start()}>Choose files…</Button></>}>
    <p className="lead">The files you choose are only read, never changed.</p>
    <div role="radiogroup" aria-label="What to import" className="choices">{(Object.keys(KINDS) as Kind[]).map(k => <label key={k} className="choice"><input type="radio" name="kind" checked={k === kind} onChange={() => setKind(k)} /><Icon name={KINDS[k][2]} size={24} /><span><b>{KINDS[k][0]}</b><small>{KINDS[k][1]}</small></span></label>)}</div>
    {error && <p className="field-error" role="alert">{error}</p>}
  </Dialog>;
}

export function Export({ folderId, onClose }: { folderId?: number; onClose: () => void }) {
  const { job, id, follow } = useJob();
  const folders = useStore(s => s.folders), accounts = useStore(s => s.accounts);
  const [from, setFrom] = useState(folderId ?? folders.find(f => f.role === 'inbox')?.id ?? 0), [format, setFormat] = useState<'mbox' | 'eml'>('mbox'), [error, setError] = useState('');
  const place = useRef('');
  const folder = folders.find(f => f.id === from);
  const start = async () => {
    setError('');
    try {
      const path = await call('host.pickSave', format === 'mbox' ? `${folder?.name ?? 'Mail'}.mbox` : folder?.name ?? 'Mail', format === 'mbox' ? 'mbox' : 'folder');
      if (path) { place.current = path; follow(await call('export.start', from, format, path)); }
    } catch (e) { setError((e as Error).message); }
  };
  if (id) return <Dialog title="Export mail" width={500} onClose={onClose} footer={over(job) ? <Button primary autoFocus onClick={onClose}>Done</Button> : <><Button onClick={() => void attempt(call('jobs.cancel', id))}>Stop</Button><Button primary onClick={onClose}>Continue in the background</Button></>}>
    {over(job) ? <><Result job={job} noun="messages" done="Export finished" /><p className="muted path">{place.current}</p></> : <Progress job={job} noun="messages" />}
  </Dialog>;
  return <Dialog title="Export mail" width={500} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button primary disabled={!from} onClick={() => void start()}>Choose where to save…</Button></>}>
    <Field label="Folder"><select value={from} onChange={e => setFrom(Number(e.target.value))}>{accounts.map(a => <optgroup key={a.id} label={accountLabel(a)}>{folders.filter(f => f.accountId === a.id).map(f => <option key={f.id} value={f.id}>{f.name} ({count(f.total)})</option>)}</optgroup>)}</select></Field>
    <div role="radiogroup" aria-label="Format" className="choices">
      <label className="choice"><input type="radio" name="format" checked={format === 'mbox'} onChange={() => setFormat('mbox')} /><Icon name="mail_multiple" size={24} /><span><b>One mailbox file</b><small>.mbox, which most mail programs can open</small></span></label>
      <label className="choice"><input type="radio" name="format" checked={format === 'eml'} onChange={() => setFormat('eml')} /><Icon name="mail" size={24} /><span><b>A file for each message</b><small>.eml, saved in a folder you choose</small></span></label>
    </div>
    {error && <p className="field-error" role="alert">{error}</p>}
  </Dialog>;
}
