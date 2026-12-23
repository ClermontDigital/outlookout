import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { call, command, on } from '../lib/api.ts';
import { Toasts } from '../dialogs/Toasts.tsx';
import { attempt, boot, useStore } from '../lib/store.ts';
import * as act from './actions.ts';
import { subjectOf } from './format.ts';
import { TitleBar } from './Frame.tsx';
import { cyclePane, messageKey, turnPage, useKeys, type Press } from './keys.ts';
import { MailDialogs } from './MailDialogs.tsx';
import { Message, useDetail } from './ReadingPane.tsx';
import { Ribbon } from './Ribbon.tsx';
import { CREATE, messageGroups } from './tabs.ts';
import '../styles/mail.css';

const DialogHost = lazy(() => import('../dialogs/DialogHost.tsx').then(m => ({ default: m.DialogHost })));
const close = () => void call('host.closeWindow');

/** One message in a window of its own. */
export default function MessageWindow({ id }: { id: number }) {
  const ready = useStore(s => s.ready), categories = useStore(s => s.categories), folders = useStore(s => s.folders);
  const { detail } = useDetail(id), [failed, setFailed] = useState('');
  useEffect(() => { boot().catch(e => setFailed((e as Error).message)); }, []);
  useEffect(() => { document.title = detail ? subjectOf(detail) : 'Message'; }, [detail]);
  const unread = detail ? !detail.isRead : false;
  useEffect(() => { if (unread) void call('messages.setRead', [id], true, true).catch(() => {}); /* Only when it opens: marking it unread from here must stick. */ }, [detail === null]);
  const target = useMemo<act.Target>(() => ({ ids: [id], rows: detail ? [detail] : [], gone: close }), [id, detail]);
  const keys = useCallback((p: Press) => { if (p.key === 'Escape') { close(); return true; } if (p.key === 'F6') { cyclePane(p.shift ? -1 : 1); return true; } if (p.key === ' ' && !p.mod && !p.alt) { void turnPage(id, p.shift ? -1 : 1); return true; } if (p.mod && p.shift && !p.alt && CREATE[p.key]) { void attempt(call('host.inMain', `create-${CREATE[p.key]}`)); return true; } return messageKey(p, target); }, [id, target]);
  useKeys(keys);
  useEffect(() => on('command', e => { if (e.command === 'print') void act.print(target); else if (e.command === 'new-mail') act.compose('new'); }), [target]);
  const tabs = useMemo(() => {
    const g = messageGroups(target, true);
    return [{ id: 'message', label: 'Message', groups: [g.delete, g.respond, g.move, g.tags, { label: 'Print', items: [{ id: 'print', label: 'Print', icon: 'print', size: 'large' as const, run: () => act.print(target) }, { id: 'save', label: 'Save As', icon: 'save', disabled: !detail, run: () => void act.saveAs(detail!) }] }, { label: 'Editing', items: [{ id: 'find', label: 'Find', icon: 'search', size: 'large' as const, run: () => command('find') }] }] }];
  }, [target, detail, categories, folders]);
  if (!ready) return failed ? <div className="mw-reading mw-none"><p>{failed}</p></div> : null;
  return <div className="mw-message-window"><TitleBar><span className="mw-window-title" dir="auto">{detail ? subjectOf(detail) : ''}</span></TitleBar><div className="mw-ribbon-slot"><Ribbon tabs={tabs} /></div><Message id={id} onGone={close} /><Toasts /><MailDialogs /><Suspense fallback={null}><DialogHost /></Suspense></div>;
}
