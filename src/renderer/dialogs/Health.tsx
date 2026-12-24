import { useEffect, useState } from 'react';
import { APP_NAME } from '../../shared/brand.ts';
import type { HealthStatus } from '../../shared/types.ts';
import { call, on } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, useStore } from '../lib/store.ts';
import { Button } from '../lib/ui.tsx';
import { Dialog } from './Frame.tsx';
import { useKey } from './Security.tsx';
import { bytes, count, fullTime, plural } from '../mail/format.ts';

/** "5 minutes ago", for things that happened recently; the full date otherwise. */
export function ago(t: number, now = Date.now()) {
  const m = Math.round((now - t) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${plural(m, 'minute')} ago` : m < 24 * 60 ? `${plural(Math.round(m / 60), 'hour')} ago` : m < 7 * 24 * 60 ? `${plural(Math.round(m / 1440), 'day')} ago` : fullTime(t);
}

export type Verdict = { tone: 'ok' | 'busy' | 'warn' | 'bad'; title: string; text: string };
export function verdict(h: HealthStatus, engine = 'ready'): Verdict {
  const bad = h.contentFiles.filter(f => !f.ok).length, verified = h.backups.some(b => b.verified);
  if (engine === 'repairing') return { tone: 'busy', title: 'Your mail is being repaired', text: 'You can keep this window open. Nothing is being deleted.' };
  if (h.checking) return { tone: 'busy', title: 'Checking your mail…', text: 'Every mail file is being read from start to finish. You can keep working.' };
  if (bad) return { tone: 'bad', title: `${plural(bad, 'mail file')} need${bad === 1 ? 's' : ''} attention`, text: 'Part of your mail couldn’t be read back. Messages that are still on your mail server will be downloaded again. Make a copy of the data folder before changing anything.' };
  if (h.events[0]?.level === 'problem') return { tone: 'warn', title: 'Something needs a look', text: h.events[0].text };
  if (!h.lastCheck) return { tone: 'warn', title: 'Your mail hasn’t been checked yet', text: `${APP_NAME} checks it in the background. You can also check it now.` };
  if (!verified) return { tone: 'warn', title: 'Your mail is healthy, but there’s no backup yet', text: `${APP_NAME} makes one by itself. You can also make one now.` };
  return { tone: 'ok', title: 'Your mail is healthy', text: `Every message was read back and matched what was saved. Checked ${ago(h.lastCheck)}.` };
}
const VERDICT_ICON = { ok: 'shield_checkmark', busy: 'arrow_sync', warn: 'shield', bad: 'shield_error' };
const EVENT_ICON = { ok: 'checkmark_circle', info: 'info', repair: 'options', problem: 'warning' };
const EVENT_WORD = { ok: 'Good', info: 'Note', repair: 'Repaired', problem: 'Problem' };

/** Current health, refreshed whenever the engine says it changed. */
export function useHealth() {
  const [h, setH] = useState<HealthStatus | null>(null), [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    const load = () => call('health.status').then(s => { if (live) { setH(s); setError(''); } }, e => { if (live) setError((e as Error).message); });
    void load();
    const off = on('health', load), again = on('engine', e => { if (e.state === 'ready') void load(); });
    return () => { live = false; off(); again(); };
  }, []);
  return { h, setH, error };
}

export function HealthBanner({ h }: { h: HealthStatus }) {
  const engine = useStore(s => s.engine.state), v = verdict(h, engine);
  return <div className={`verdict ${v.tone}`} role="status"><Icon name={VERDICT_ICON[v.tone]} filled={v.tone !== 'busy'} size={40} className={v.tone === 'busy' ? 'spin' : ''} /><div><h3>{v.title}</h3><p>{v.text}</p></div></div>;
}

export function Health({ onClose }: { onClose: () => void }) {
  const { h, setH, error } = useHealth(), k = useKey();
  const [saving, setSaving] = useState(false), [all, setAll] = useState(false);
  const check = async () => { if (h) setH({ ...h, checking: true }); const r = await attempt(call('health.check')); if (r) setH(r); };
  const backup = async () => { setSaving(true); const r = await attempt(call('health.backup')); if (r) setH(r); setSaving(false); };
  return <Dialog title="Mailbox health" width={720} className="health" onClose={onClose} footer={<><Button icon="folder_open" style={{ marginRight: 'auto' }} onClick={() => void attempt(call('host.showDataFolder'))}>Show data folder</Button><Button icon="save" disabled={saving || !h} onClick={() => void backup()}>{saving ? 'Backing up…' : 'Back up now'}</Button><Button primary icon="shield_checkmark" disabled={h?.checking} onClick={() => void check()}>{h?.checking ? 'Checking…' : 'Check now'}</Button></>}>
    {error && <p className="field-error" role="alert">{error}</p>}
    {h && <>
      <HealthBanner h={h} />
      <dl className="facts">
        <div><dt>Messages</dt><dd>{count(h.messages)}</dd></div>
        <div><dt>Kept on this computer</dt><dd>{h.messages && h.bodies >= h.messages ? 'All of them' : count(h.bodies)}</dd></div>
        <div><dt>Mailbox size</dt><dd>{bytes(h.indexBytes + h.contentBytes + h.searchBytes)}</dd></div>
        {k && <div><dt>Encrypted</dt><dd>{{ on: 'Yes', going: `${plural(k.left, 'file')} to go`, next: 'From the next start', off: 'No' }[k.state]}</dd></div>}
        <div><dt>Last checked</dt><dd title={h.lastCheck ? fullTime(h.lastCheck) : undefined}>{h.lastCheck ? ago(h.lastCheck).replace(/^j/, 'J') : 'Not yet'}</dd></div>
      </dl>
      <div className="two">
        <section><h3>Mail files</h3>
          <p className="muted">Your mail is split across several files, so a fault in one can’t damage the rest.</p>
          <ul className="mini">
            <li><Icon name="database" size={16} /><span>Message list</span><small>{bytes(h.indexBytes)}</small></li>
            {h.contentFiles.map(f => <li key={f.n}><Icon name={f.ok ? 'checkmark_circle' : 'warning'} filled className={f.ok ? 'good' : 'poor'} size={16} /><span>Mail file {f.n}<span className="sr">{f.ok ? ', healthy' : ', needs attention'}</span></span><small>{f.ok ? '' : 'Needs attention · '}{bytes(f.bytes)}</small></li>)}
            <li><Icon name="search" size={16} /><span>Search</span><small>{h.indexed < h.bodies ? `${count(h.indexed)} of ${count(h.bodies)} ready · ` : ''}{bytes(h.searchBytes)}</small></li>
          </ul></section>
        <section><h3>Backups</h3>
          <p className="muted">Made while you work, then opened and checked.</p>
          {h.backups.length ? <ul className="mini">{h.backups.map(b => <li key={b.file} title={b.file}><Icon name={b.verified ? 'checkmark_circle' : 'clock'} filled={b.verified} className={b.verified ? 'good' : ''} size={16} /><span>{fullTime(b.at)}</span><small>{b.verified ? 'Checked · ' : 'Not checked yet · '}{bytes(b.bytes)}</small></li>)}</ul> : <p className="empty-line">No backups yet.</p>}</section>
      </div>
      <section><h3>What’s been checked and repaired</h3>
        {h.events.length ? <ol className="log">{h.events.slice(0, all ? undefined : 6).map((e, i) => <li key={i} className={e.level}><Icon name={EVENT_ICON[e.level]} size={16} /><time dateTime={new Date(e.at).toISOString()} title={fullTime(e.at)}>{ago(e.at)}</time><span><span className="sr">{EVENT_WORD[e.level]}: </span>{e.text}</span></li>)}</ol> : <p className="empty-line">Nothing to report yet.</p>}
        {!all && h.events.length > 6 && <button type="button" className="link" onClick={() => setAll(true)}>Show all {h.events.length}</button>}
      </section>
    </>}
  </Dialog>;
}
