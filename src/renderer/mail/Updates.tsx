import { useEffect, useRef, useSyncExternalStore } from 'react';
import { APP_NAME, DOWNLOAD_URL, newsUrl } from '../../shared/brand.ts';
import type { UpdateStatus } from '../../shared/types.ts';
import { call, on } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, saveSettings, useStore } from '../lib/store.ts';
import { Button, Check } from '../lib/ui.tsx';
import { fullTime } from './format.ts';
import { focusList } from './keys.ts';
import { recall, remember } from './ui-state.ts';

// One answer for every place that shows it. The main process says so when it changes.
let known: UpdateStatus | null = null, later = recall<{ version: string; until: number } | null>('update-later', null), again: ReturnType<typeof setTimeout> | undefined; const watching = new Set<() => void>();
const tell = () => { for (const f of watching) f(); }, learn = (u: UpdateStatus) => { known = u; tell(); };
on('update', e => learn(e.update));
const watch = (f: () => void) => { watching.add(f); if (!known) void call('host.update').then(u => { known ?? learn(u); }).catch(() => {}); return () => { watching.delete(f); }; };
const useUpdate = () => useSyncExternalStore(watch, () => known), useLater = () => useSyncExternalStore(watch, () => later);

const DAY = 24 * 3_600_000;
/** One that installs itself with the next closing can wait a day. One that somebody has to see to comes back after a week. */
function putOff(u: UpdateStatus) { later = { version: u.version ?? '', until: Date.now() + (u.state === 'manual' ? 7 : 1) * DAY }; remember('update-later', later); tell(); }
const install = () => void attempt(call('host.installUpdate')), news = (u: UpdateStatus) => void attempt(call('host.openLink', newsUrl(u.version!))), download = () => void attempt(call('host.openLink', DOWNLOAD_URL));

/** Outlook's yellow bar for a new version. */
export function UpdateBar() {
  const u = useUpdate(), off = useLater(), pressed = useRef(false), left = off ? off.until - Date.now() : 0;
  // A version that couldn't be installed was asked for, so there is an answer. That looking for one failed is nothing to interrupt anybody with.
  const shown = !!u && (u.version || u.state === 'manual') && (u.state === 'installing' || ['ready', 'manual', 'failed'].includes(u.state) && !(off?.version === (u.version ?? '') && left > 0));
  useEffect(() => { clearTimeout(again); if (left > 0) again = setTimeout(tell, left + 1000); }, [left > 0, off]);
  // The button goes away together with the bar, and the keyboard has to go on somewhere.
  useEffect(() => { if (pressed.current && (!shown || u?.state === 'installing')) { pressed.current = false; focusList(); } }, [shown, u?.state]);
  const act = (f: () => void) => () => { pressed.current = true; f(); }, link = (name: string, f: () => void) => <button type="button" className="mw-link" onClick={f}>{name}</button>;
  return <div role="status">{shown && u && (u.state === 'installing'
    ? <div className="mw-update-bar"><Icon name="arrow_sync" size={16} /><span>Getting {APP_NAME} {u.version} ready. {APP_NAME} closes in a moment and opens again by itself.</span></div>
    : <div className="mw-update-bar"><Icon name={u.state === 'ready' ? 'arrow_download' : 'info'} size={16} />
      <span>{u.version ? <><b>Update available:</b> {APP_NAME} {u.version}{u.state === 'ready' ? ' is ready.' : '.'}</> : <b>Updates:</b>} {u.message}</span>
      {u.state === 'ready' ? link('Restart now', act(install)) : u.state === 'manual' ? link('Download page', download) : null}{link('Later', act(() => putOff(u)))}{u.version && link('What’s new', () => news(u))}</div>)}</div>;
}

function say(u: UpdateStatus, auto: boolean): string {
  const last = u.checked ? ` Last checked ${fullTime(u.checked)}.` : '';
  switch (u.state) {
    case 'off': return u.message ?? `${APP_NAME} doesn’t look for new versions by itself.${last}`;
    case 'current': return u.checked ? `You have the newest version.${last}` : `${APP_NAME} looks for a new version once a day.`;
    case 'checking': return 'Looking for a new version…';
    case 'downloading': return `Downloading version ${u.version}. You can go on working.`;
    case 'ready': return `Version ${u.version} is ready. ${auto ? `It’s installed when you close ${APP_NAME}, or straight away if you restart now.` : 'Restart now to install it.'}`;
    case 'installing': return `Getting version ${u.version} ready. ${APP_NAME} closes in a moment and opens again by itself.`;
    case 'manual': return u.version ? `There’s a new version, ${u.version}. ${u.message ?? ''}` : `${u.message}${last}`;
    case 'failed': return u.message ?? '';
  }
}
/** The same in Options, on the File screen and in About. */
export function Updates({ heading: H = 'h3' }: { heading?: 'h3' | 'h4' }) {
  const u = useUpdate(), auto = useStore(s => s.settings.updates); if (!u) return null;
  const never = u.state === 'off' && !!u.message, busy = ['checking', 'downloading', 'installing'].includes(u.state);
  return <div className="updates"><H>Updates</H>
    {!never && <Check label={`Keep ${APP_NAME} up to date`} checked={auto} onChange={updates => void saveSettings({ updates })} />}
    <p role="status">{say(u, auto)}</p>
    {u.state === 'downloading' && <progress value={u.progress ?? 0} max={1} aria-label="Downloaded" />}
    {u.state === 'ready' && u.message && <p className="muted">{u.message} If you say no, your mail stays where it is, and you only have to sign in to your account again.</p>}
    <div className="bar">{u.state === 'ready' ? <Button icon="arrow_sync" onClick={install}>Restart now</Button> : u.state === 'manual' || never ? <Button icon="open" onClick={download}>Download page</Button> : null}
      {!never && u.state !== 'ready' && <Button aria-disabled={busy || undefined} onClick={() => { if (!busy) void attempt(call('host.checkUpdate')); }}>Check now</Button>}
      {u.version && <Button onClick={() => news(u)}>What’s new</Button>}</div></div>;
}
