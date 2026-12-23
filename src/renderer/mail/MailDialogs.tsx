import { useEffect, useMemo, useState } from 'react';
import { APP_NAME } from '../../shared/brand.ts';
import { call, isMac, shortcut } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { get, useStore } from '../lib/store.ts';
import { Button, Dialog } from '../lib/ui.tsx';
import { flat, folderIcon, tree } from './folders.ts';
import { setUi, useUi } from './ui-state.ts';

export function MailDialogs() {
  const u = { picker: useUi(s => s.picker), about: useUi(s => s.about), shortcuts: useUi(s => s.shortcuts) };
  return <>{u.picker && <Picker {...u.picker} />}{u.about && <About />}{u.shortcuts && <Shortcuts />}</>;
}

/** Choose a folder: type to narrow the list, arrows to move, Enter to accept. */
function Picker({ title, ok, accountId, pick }: { title: string; ok: string; accountId?: string; pick: (id: number) => void }) {
  const accounts = useStore(s => s.accounts), folders = useStore(s => s.folders), [text, setText] = useState(''), [at, setAt] = useState(0);
  const close = () => setUi({ picker: null });
  const all = useMemo(() => [...accounts].sort((a, b) => Number(b.id === accountId) - Number(a.id === accountId) || a.position - b.position).flatMap(a => flat(tree(folders, a.id)).map(f => ({ ...f, account: a }))), [accounts, folders, accountId]);
  const show = all.filter(f => f.folder.role !== 'outbox' && f.folder.name.toLowerCase().includes(text.trim().toLowerCase())), now = Math.min(at, show.length - 1);
  const choose = (i = now) => { const f = show[i]; if (f) { close(); pick(f.folder.id); } };
  useEffect(() => { document.getElementById(`pick-${now}`)?.scrollIntoView({ block: 'nearest' }); }, [now]);
  const key = (e: React.KeyboardEvent) => { const d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0; if (d) { e.preventDefault(); setAt(Math.max(0, Math.min(show.length - 1, now + d))); } else if (e.key === 'Enter') { e.preventDefault(); choose(); } };
  return <Dialog title={title} onClose={close} width={420} footer={<><Button primary disabled={!show.length} onClick={() => choose()}>{ok}</Button><Button onClick={close}>Cancel</Button></>}>
    <input autoFocus className="picker-search" placeholder="Find a folder" aria-label="Find a folder" role="combobox" aria-expanded aria-controls="picker" aria-activedescendant={now >= 0 ? `pick-${now}` : undefined} value={text} onChange={e => { setText(e.target.value); setAt(0); }} onKeyDown={key} />
    <div className="picker" id="picker" role="listbox" aria-label="Folders">{show.map((f, i) => <div key={f.folder.id}>{(i === 0 || show[i - 1]!.account !== f.account) && <div className="picker-account">{f.account.email || f.account.name}</div>}
      <div id={`pick-${i}`} role="option" aria-selected={i === now} style={{ paddingLeft: 10 + (text ? 0 : f.depth * 16) }} onClick={() => setAt(i)} onDoubleClick={() => choose(i)}><Icon name={folderIcon(f.folder)} size={18} />{f.folder.name}</div></div>)}
      {!show.length && <p className="hint">No folder has that name.</p>}</div>
  </Dialog>;
}

const KEYS: [string, [string, string][]][] = [
  ['Messages', [['Ctrl+N', 'New email'], ['Ctrl+R', 'Reply'], ['Ctrl+Shift+R', 'Reply all'], ['Ctrl+F', 'Forward'], ['Enter', 'Open in its own window'], ['Ctrl+P', 'Print']]],
  ['Sorting your mail', [[isMac ? '⌫' : 'Delete', 'Delete'], [isMac ? '⇧⌫' : 'Shift+Delete', 'Delete for good'], [isMac ? '⌃E' : 'Backspace', 'Archive'], ['Ctrl+Shift+V', 'Move to a folder'], [isMac ? 'Ctrl+T' : 'Ctrl+Q', 'Mark as read'], ['Ctrl+U', 'Mark as unread'], ['Insert', 'Flag, then mark complete'], ['Ctrl+Z', 'Undo']]],
  ['Getting around', [['Ctrl+1', 'Mail'], ['Ctrl+2', 'Calendar'], ['Ctrl+3', 'People'], ['Ctrl+4', 'Tasks'], ['Ctrl+E', 'Search'], ['F6', 'Next area of the window'], ['F9', 'Send and receive']]],
  ['In the message list', [['Shift+↑ ↓', 'Select several'], ['Ctrl+A', 'Select all'], ['Home / End', 'First or last message'], ['←  →', 'Close or open a group']]]];
function Shortcuts() {
  const close = () => setUi({ shortcuts: false });
  return <Dialog title="Keyboard shortcuts" onClose={close} width={680} footer={<Button primary onClick={close}>Close</Button>}><div className="shortcuts">{KEYS.map(([name, keys]) => <section key={name}><h3>{name}</h3><dl>{keys.map(([k, what]) => <div key={what}><dt>{what}</dt><dd><kbd>{shortcut(k)}</kbd></dd></div>)}</dl></section>)}</div></Dialog>;
}

function About() {
  const [info, setInfo] = useState<{ version: string; dataDir: string } | null>(null), close = () => setUi({ about: false });
  useEffect(() => { void call('host.info').then(setInfo).catch(() => {}); }, []);
  return <Dialog title={`About ${APP_NAME}`} onClose={close} width={440} footer={<><Button onClick={() => void call('host.showDataFolder')}>Show mail folder</Button><Button primary onClick={close}>Close</Button></>}>
    <div className="about"><Icon name="mail" filled size={48} /><div><strong>{APP_NAME}</strong><p>Version {info?.version ?? ''}</p><p>Free, open-source email for Windows and macOS, under the MIT licence.</p><p className="hint selectable">Your mail is kept in {info?.dataDir}</p><p className="hint">{get().accounts.length ? '' : 'No accounts yet.'}</p></div></div>
  </Dialog>;
}
