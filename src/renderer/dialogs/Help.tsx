import { useEffect, useState } from 'react';
import { APP_NAME } from '../../shared/brand.ts';
import type { Result } from '../../shared/api.ts';
import { call, isMac } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { attempt, openDialog } from '../lib/store.ts';
import { Button } from '../lib/ui.tsx';
import { Updates } from '../mail/Updates.tsx';
import { Dialog } from './Frame.tsx';

const KEYS: [string, [string, string][]][] = [
  ['Anywhere', [['Ctrl+1 to 4', 'Mail, Calendar, People, Tasks'], ['Ctrl+Shift+M', 'New message'], ['Ctrl+Shift+A', 'New appointment'], ['Ctrl+Shift+C', 'New contact'], ['Ctrl+Shift+K', 'New task'], ['Ctrl+Y', 'Go to a folder'], ['Ctrl+E', 'Search'], ['F9', 'Send and receive'], ['F6', 'Move between the main areas'], ['Ctrl+,', 'Options'], ['Ctrl++ or −', 'Bigger or smaller text'], ['Ctrl+0', 'Normal text size']]],
  ['Reading mail', [['Ctrl+N', 'New message'], ['Ctrl+R', 'Reply'], ['Ctrl+Shift+R', 'Reply to all'], ['Ctrl+F', 'Forward'], ['Delete', 'Delete'], ...(isMac ? [] : [['Backspace', 'Archive'], ['Insert', 'Flag']] as [string, string][]), ['Ctrl+Shift+V', 'Move to a folder'], ['Ctrl+Shift+Y', 'Copy to a folder'], [isMac ? 'Ctrl+T' : 'Ctrl+Q', 'Mark as read'], ['Ctrl+U', 'Mark as unread'], ['Ctrl+Z', 'Undo'], ['Ctrl+P', 'Print'], ['Right or Left', 'Open or close a conversation'], ['Space', 'Read on, then the next message'], ['Shift+Space', 'Read back'], ['F4', 'Find in the open message']]],
  ['Writing mail', [['Ctrl+Enter', 'Send'], ...(isMac ? [] : [['Alt+S', 'Send'] as [string, string]]), ['Ctrl+S', 'Save the draft'], ['Ctrl+K', 'Add a link'], [isMac ? 'Alt+Shift+Ctrl+V' : 'Ctrl+Shift+V', 'Paste the text only'], ['Ctrl+B, I, U', 'Bold, italic, underline'], ['Ctrl+Shift+L', 'Bullets'], ['Ctrl+Shift+> or <', 'Bigger or smaller text'], ['Ctrl+L, E, R', 'Align left, centre, right'], ['Tab', 'Indent a list, or next table cell'], ['Shift+Tab', 'Leave the text']]],
];
const mac = (k: string) => k.replace('Ctrl+', '⌘').replace('Shift+', '⇧').replace('Alt+', '⌥').replace('Enter', '↩');

export function Shortcuts({ onClose }: { onClose: () => void }) {
  return <Dialog title="Keyboard shortcuts" width={760} onClose={onClose} footer={<Button primary onClick={onClose}>Close</Button>}>
    <div className="keys">{KEYS.map(([title, rows]) => <section key={title}><h3>{title}</h3><dl>{rows.map(([k, what]) => <div key={k + what}><dt><kbd>{isMac ? mac(k) : k}</kbd></dt><dd>{what}</dd></div>)}</dl></section>)}</div>
  </Dialog>;
}

export function useInfo() {
  const [info, setInfo] = useState<Result<'host.info'> | null>(null);
  useEffect(() => { void call('host.info').then(setInfo).catch(() => {}); }, []);
  return info;
}
export function AboutText() {
  const info = useInfo();
  return <div className="about">
    <div className="about-head"><div className="welcome-mark" aria-hidden="true"><Icon name="mail" filled size={32} /></div><div><h3>{APP_NAME}</h3><p className="muted selectable">Version {info?.version ?? '…'}{info?.demo ? ' (sample mail)' : ''}</p></div></div>
    <p>A fast email program for Windows and Mac that keeps your mail safe on your own computer.</p>
    <p>{APP_NAME} is free, open-source software under the MIT licence. It isn’t made by or connected with Microsoft.</p>
    <Updates heading="h4" />
    <h4>Made with</h4>
    <p className="muted">Electron, React, DOMPurify, ImapFlow, Nodemailer, MailParser, PST Extractor and Sigstore (MIT, MPL-2.0 or Apache-2.0). Icons: Fluent System Icons by Microsoft (MIT). Typefaces: Poppins by the Poppins Project Authors and Albert Sans by the Albert Sans Project Authors (SIL Open Font License 1.1).</p>
    <p className="muted">The full licence texts come with the program.</p>
  </div>;
}
export function About({ onClose }: { onClose: () => void }) {
  return <Dialog title={`About ${APP_NAME}`} width={500} onClose={onClose} footer={<><Button style={{ marginRight: 'auto' }} onClick={() => void attempt(call('host.showDataFolder'))}>Show data folder</Button><Button onClick={() => openDialog('shortcuts')}>Keyboard shortcuts</Button><Button primary autoFocus onClick={onClose}>Close</Button></>}><AboutText /></Dialog>;
}
