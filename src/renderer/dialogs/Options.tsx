import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { APP_NAME } from '../../shared/brand.ts';
import { FONT_LIST } from '../compose/ribbon.ts';
import { fontName, fontStack, SIZES } from '../compose/richtext.ts';
import { call } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, openDialog, saveSettings, useStore } from '../lib/store.ts';
import { Button, Check, Field } from '../lib/ui.tsx';
import { Dialog } from './Frame.tsx';
import { AccountList } from './Accounts.tsx';
import { Appearance, Segments } from './Appearance.tsx';
import { Updates } from '../mail/Updates.tsx';
import { useInfo } from './Help.tsx';
import { RepliesTiles } from './RepliesTiles.tsx';
import { Security } from './Security.tsx';
import { Signatures } from './Signatures.tsx';

const num = (label: string, value: number, options: [number, string][], onChange: (n: number) => void, hint?: string) => <Field label={label} hint={hint}><select value={value} onChange={e => onChange(Number(e.target.value))}>{(options.some(o => o[0] === value) ? options : [...options, [value, String(value)] as [number, string]]).map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select></Field>;
const HOURS = Array.from({ length: 25 }, (_, h): [number, string] => [h, h === 24 ? 'Midnight' : new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(2026, 0, 5, h))]);

function General() {
  const s = useStore(x => x.settings), [done, setDone] = useState<boolean | null>(null);
  return <><h3>Default email program</h3>
    <p>Email links on web pages and in documents open in your default email program.</p>
    <div className="bar"><Button onClick={() => void attempt(call('host.setDefaultMailApp')).then(r => setDone(r ?? false))}>Make {APP_NAME} the default</Button>{done !== null && <span role="status">{done ? 'Done. Your computer may ask you to confirm.' : `Choose ${APP_NAME} in your computer’s default apps settings.`}</span>}</div>
    <h3>Reading</h3>
    {num('Text size in messages', s.zoom, [80, 90, 100, 110, 125, 150, 175, 200].map(z => [z, `${z}%`]), zoom => void saveSettings({ zoom }))}
    <Updates />
    <h3>More</h3>
    <div className="bar"><Button icon="keyboard" onClick={() => openDialog('shortcuts')}>Keyboard shortcuts</Button><Button icon="heart_pulse" onClick={() => openDialog('health')}>Mailbox health</Button><Button icon="info" onClick={() => openDialog('about')}>About {APP_NAME}</Button></div></>;
}
function Mail() {
  const s = useStore(x => x.settings);
  return <><h3>Reading</h3>
    {num('Mark a message as read', s.markReadSeconds, [[0, 'As soon as it’s selected'], [2, 'After 2 seconds'], [5, 'After 5 seconds'], [10, 'After 10 seconds'], [-1, 'Only when I say so']], markReadSeconds => void saveSettings({ markReadSeconds }))}
    <Segments label="Pictures from the web" value={s.remoteImages} options={[['ask', 'Ask me each time'], ['always', 'Always show']]} onChange={remoteImages => void saveSettings({ remoteImages })} />
    <p className="muted">Showing pictures from the web can tell the sender that you opened their message, and where you were.</p>
    <h3>Sending</h3>
    {num('Wait before sending', s.undoSendSeconds, [[0, 'Send straight away'], [5, '5 seconds'], [10, '10 seconds'], [20, '20 seconds'], [30, '30 seconds'], [60, '1 minute']], undoSendSeconds => void saveSettings({ undoSendSeconds }), 'You can undo during this time.')}
    <h3>Automatic replies</h3><RepliesTiles />
    <h3>Sorting</h3>
    <div className="bar"><Button icon="arrow_repeat_all" onClick={() => openDialog('rules')}>Rules…</Button><Button icon="tag" onClick={() => openDialog('categories')}>Colour categories…</Button></div></>;
}
function Compose() {
  const s = useStore(x => x.settings), font = fontName(s.replyFont);
  return <><h3>Font for messages you write</h3>
    <div className="pair"><Field label="Font"><select value={font} onChange={e => void saveSettings({ replyFont: fontStack(e.target.value) })}>{(FONT_LIST.includes(font) ? FONT_LIST : [font, ...FONT_LIST]).map(f => <option key={f} style={{ fontFamily: fontStack(f) }}>{f}</option>)}</select></Field>
      {num('Size', s.replySize, SIZES.filter(x => x >= 8 && x <= 24).map(x => [x, String(x)]), replySize => void saveSettings({ replySize }))}</div>
    <p className="sample" style={{ fontFamily: s.replyFont, fontSize: `${s.replySize}pt` }}>Hello, this is how your messages will look.</p>
    <Signatures /></>;
}
function Calendar() {
  const s = useStore(x => x.settings);
  return <><h3>Working week</h3>
    <Segments label="Weeks start on" value={String(s.weekStart) as '0' | '1'} options={[['0', 'Sunday'], ['1', 'Monday']]} onChange={v => void saveSettings({ weekStart: Number(v) as 0 | 1 })} />
    <div className="pair">{num('The day starts at', s.workStart, HOURS.slice(0, 24).filter(([h]) => h < s.workEnd), workStart => void saveSettings({ workStart }))}{num('and ends at', s.workEnd, HOURS.filter(([h]) => h > s.workStart), workEnd => void saveSettings({ workEnd }))}</div></>;
}
function Notifications() {
  const s = useStore(x => x.settings);
  return <><h3>New mail</h3><Check label="Show a notification when mail arrives" checked={s.notifications} onChange={notifications => void saveSettings({ notifications })} /><p className="muted">Your computer’s own notification settings decide how these look and whether they make a sound.</p></>;
}
function Advanced() {
  const s = useStore(x => x.settings), info = useInfo();
  const text = (label: string, key: 'microsoftClientId' | 'googleClientId' | 'googleClientSecret', hint?: string) => <Field label={label} hint={hint}><input defaultValue={s[key]} spellCheck={false} type={key === 'googleClientSecret' ? 'password' : 'text'} onBlur={e => { if (e.target.value.trim() !== s[key]) void saveSettings({ [key]: e.target.value.trim() }); }} /></Field>;
  return <><h3>Your data</h3><p>Mail is kept in this folder on your computer:</p><p className="path selectable">{info?.dataDir}</p>
    <div className="bar"><Button icon="folder_open" onClick={() => void attempt(call('host.showDataFolder'))}>Show data folder</Button><Button icon="arrow_import" onClick={() => openDialog('import')}>Import mail…</Button><Button icon="arrow_export" onClick={() => openDialog('export')}>Export mail…</Button></div>
    <h3>Signing in through your organisation</h3><p className="muted">Leave these empty unless your IT team gave you their own app registration. They’re used the next time you sign in.</p>
    {text('Microsoft application (client) ID', 'microsoftClientId')}{text('Google client ID', 'googleClientId')}{text('Google client secret', 'googleClientSecret')}</>;
}

const PAGES: [string, string, string, (p: { accountId?: string }) => ReactNode][] = [
  ['general', 'General', 'settings', () => <General />], ['accounts', 'Accounts', 'person', p => <AccountList highlight={p.accountId} />], ['appearance', 'Appearance', 'color', () => <Appearance />], ['mail', 'Mail', 'mail', () => <Mail />],
  ['compose', 'Compose & signatures', 'signature', () => <Compose />], ['calendar', 'Calendar', 'calendar', () => <Calendar />], ['notifications', 'Notifications', 'alert', () => <Notifications />], ['security', 'Security', 'shield_lock', () => <Security />], ['advanced', 'Advanced', 'options', () => <Advanced />],
];

/** page and tab mean the same thing. */
export function Options({ page, tab, accountId, onClose }: { page?: string; tab?: string; accountId?: string; onClose: () => void }) {
  const [open, setOpen] = useState(PAGES.some(p => p[0] === (page ?? tab)) ? (page ?? tab)! : 'general');
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    const d = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key]; if (!d) return;
    e.preventDefault();
    const next = PAGES[(PAGES.findIndex(p => p[0] === open) + d + PAGES.length) % PAGES.length]![0];
    setOpen(next); e.currentTarget.querySelector<HTMLElement>(`[data-page="${next}"]`)?.focus();
  };
  return <Dialog title="Options" width={880} className="options" onClose={onClose}>
    <nav role="tablist" aria-orientation="vertical" aria-label="Options" onKeyDown={keys}>{PAGES.map(([id, name, icon]) => <button key={id} type="button" role="tab" data-page={id} data-first={id === open || undefined} id={`tab-${id}`} aria-controls="options-page" aria-selected={id === open} tabIndex={id === open ? 0 : -1} title={name} onClick={() => setOpen(id)}><Icon name={icon} filled={id === open} /><span>{name}</span></button>)}</nav>
    <div className="options-page" id="options-page" role="tabpanel" aria-labelledby={`tab-${open}`} key={open}>{PAGES.find(p => p[0] === open)![3]({ accountId })}</div>
  </Dialog>;
}
