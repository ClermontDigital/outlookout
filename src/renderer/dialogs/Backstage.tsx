import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { APP_NAME } from '../../shared/brand.ts';
import type { MessageDetail } from '../../shared/types.ts';
import { call, isMac } from '../lib/api.ts';
import { Icon } from '../lib/icons.tsx';
import { useLeave } from '../lib/motion.ts';
import { attempt, get, openDialog } from '../lib/store.ts';
import { Button } from '../lib/ui.tsx';
import { print, selected } from '../mail/actions.ts';
import { bytes, count, fullTime, senderOf, subjectOf } from '../mail/format.ts';
import { list } from '../mail/list.ts';
import { AccountList } from './Accounts.tsx';
import { HealthBanner, useHealth } from './Health.tsx';
import { AboutText } from './Help.tsx';
import { RepliesTiles } from './RepliesTiles.tsx';
import '../styles/dialogs.css';

const Tile = ({ icon, title, text, run }: { icon: string; title: string; text: string; run: () => void }) => <button type="button" className="tile" onClick={run}><Icon name={icon} size={32} /><span><b>{title}</b><small>{text}</small></span></button>;

function Info() {
  const { h } = useHealth();
  return <><h1>Account information</h1><AccountList />
    <h2>Automatic replies</h2><RepliesTiles />
    <h2>Mailbox health</h2>
    {h && <><HealthBanner h={h} /><p className="muted">{count(h.messages)} messages, {bytes(h.indexBytes + h.contentBytes + h.searchBytes)} on this computer{h.backups[0] ? `. Last backup ${fullTime(h.backups[0].at)}` : ''}.</p></>}
    <div className="bar"><Button icon="heart_pulse" onClick={() => openDialog('health')}>Open mailbox health</Button></div>
    <h2>Rules and categories</h2>
    <div className="tiles"><Tile icon="arrow_repeat_all" title="Rules" text="Sort new mail into folders as it arrives" run={() => openDialog('rules')} /><Tile icon="tag" title="Colour categories" text="Name and colour the labels you use" run={() => openDialog('categories')} /></div></>;
}
function OpenExport() {
  return <><h1>Open &amp; export</h1><div className="tiles">
    <Tile icon="database" title="Import an Outlook data file" text="Bring in mail from a .pst or .ost file, even a damaged one" run={() => openDialog('import', { kind: 'pst' })} />
    <Tile icon="people_team" title="Open a shared mailbox" text="One you have been given access to, such as info@ or sales@, next to your own" run={() => openDialog('shared-mailbox')} />
    <Tile icon="arrow_import" title="Import other mail" text="From a mailbox file (.mbox) or single messages (.eml)" run={() => openDialog('import', { kind: 'mbox' })} />
    <Tile icon="arrow_export" title="Export a folder" text="Save a copy that other mail programs can open" run={() => openDialog('export', typeof get().query.folder === 'number' ? { folderId: get().query.folder } : undefined)} />
  </div></>;
}
function Print() {
  const id = list.shown(get().selection) ?? get().focused ?? get().selection[0] ?? null, [m, setM] = useState<MessageDetail | null>(null);
  useEffect(() => { if (id !== null) void call('messages.get', id).then(setM).catch(() => {}); }, [id]);
  const several = get().selection.length;
  if (several > 1 && list.shown(get().selection) === null) return <><h1>Print</h1><p>{count(several)} messages are selected. Each one starts on a new sheet of paper.</p><Button primary icon="print" onClick={() => void print(selected())}>Print…</Button></>;
  return <><h1>Print</h1>{m ? <><div className="print-what"><b>{subjectOf(m)}</b><span>{senderOf(m)}</span><span className="muted">{fullTime(m.received)}</span></div><Button primary icon="print" onClick={() => void attempt(call('host.print', m.id))}>Print…</Button></> : <p>Select a message first, then come back here to print it.</p>}</>;
}

const PAGES: [string, string, () => ReactNode][] = [['info', 'Info', () => <Info />], ['open', 'Open & Export', () => <OpenExport />], ['print', 'Print', () => <Print />]];
const LAST: typeof PAGES = [['about', 'About', () => <><h1>About {APP_NAME}</h1><AboutText /></>]];

/** Outlook's File screen: covers the window until you go back. */
export function Backstage({ onClose }: { onClose: () => void }) {
  const [page, setPage] = useState('info'), root = useRef<HTMLDivElement>(null);
  useLeave(root, 'm-away');
  useEffect(() => {
    const was = document.activeElement as HTMLElement | null;
    root.current!.querySelector<HTMLElement>('[role=tab][tabindex="0"]')?.focus();
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog[open], .menu')) { e.preventDefault(); onClose(); } };
    addEventListener('keydown', esc);
    return () => { removeEventListener('keydown', esc); was?.focus?.(); };
  }, []);
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    const d = { ArrowDown: 1, ArrowUp: -1 }[e.key]; if (!d) return;
    e.preventDefault();
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>('button')], next = all[(all.indexOf(document.activeElement as HTMLElement) + d + all.length) % all.length]!;
    next.focus(); if (next.dataset.page) setPage(next.dataset.page);
  };
  const tab = ([id, name]: (typeof PAGES)[number]) => <button key={id} type="button" role="tab" data-page={id} aria-selected={id === page} aria-controls="backstage-page" tabIndex={id === page ? 0 : -1} onClick={() => setPage(id)}>{name}</button>;
  return <div ref={root} className={`backstage${isMac ? ' mac' : ''}`} role="dialog" aria-modal="true" aria-label="File">
    <nav role="tablist" aria-orientation="vertical" aria-label="File" onKeyDown={keys}>
      <button type="button" className="back" aria-label="Back to your mail" title="Back (Esc)" onClick={onClose}><Icon name="arrow_left" size={24} /></button>
      {PAGES.map(tab)}<span className="gap" /><button type="button" onClick={() => openDialog('options')}>Options</button>{LAST.map(tab)}
    </nav>
    <main id="backstage-page" role="tabpanel" key={page}>{[...PAGES, ...LAST].find(p => p[0] === page)![2]()}</main>
  </div>;
}
