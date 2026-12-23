import { lazy, Suspense, useEffect, useRef, type ComponentType } from 'react';
import { on } from '../lib/api.ts';
import { closeDialog, get, openDialog, toast, useStore } from '../lib/store.ts';
import { AskHost } from './ask.tsx';
import { useOutboxToasts } from './outbox.ts';
import '../styles/dialogs.css';
import '../styles/brand-font.css';

// Each dialog receives its own props plus onClose.
type Body = ComponentType<Record<string, unknown>>;
const load = (get: () => Promise<object>, name: string) => lazy(async () => ({ default: (await get() as Record<string, Body>)[name]! }));
const DIALOGS: Record<string, Body> = {
  'add-account': load(() => import('./AddAccount.tsx'), 'AddAccount'), 'reauth': load(() => import('./AddAccount.tsx'), 'SignInAgain'),
  'shared-mailbox': load(() => import('./SharedMailbox.tsx'), 'SharedMailbox'),
  'options': load(() => import('./Options.tsx'), 'Options'),
  'rules': load(() => import('./Rules.tsx'), 'Rules'), 'categories': load(() => import('./Categories.tsx'), 'Categories'),
  'new-folder': load(() => import('./Folders.tsx'), 'NewFolder'), 'rename-folder': load(() => import('./Folders.tsx'), 'RenameFolder'), 'move-to': load(() => import('./Folders.tsx'), 'MoveTo'),
  'follow-up': load(() => import('./FollowUp.tsx'), 'FollowUp'),
  'health': load(() => import('./Health.tsx'), 'Health'),
  'import': load(() => import('./Transfer.tsx'), 'Import'), 'export': load(() => import('./Transfer.tsx'), 'Export'),
  'shortcuts': load(() => import('./Help.tsx'), 'Shortcuts'), 'about': load(() => import('./Help.tsx'), 'About'),
  'send-later': load(() => import('./SendLater.tsx'), 'SendLater'),
  'replies': load(() => import('./Replies.tsx'), 'Replies'),
  'recipients': load(() => import('./AddressBook.tsx'), 'AddressBook'),
};
const isMain = (new URLSearchParams(location.search).get('view') ?? 'main') === 'main';

function MainOnly() {
  const ready = useStore(s => s.ready);
  useOutboxToasts();
  // Imports and exports carry on after their dialog is closed, so say when they finish.
  useEffect(() => on('job', ({ job }) => { if (job.state !== 'running' && !/^(im|ex)port$/.test(get().dialog?.name ?? '')) toast(job.message ?? `${job.label}: ${job.state === 'done' ? 'finished' : job.state === 'failed' ? 'didn’t finish' : 'stopped'}.`, { error: job.state === 'failed', ms: 8000 }); }), []);
  // Nothing to show until there's an account, so start there.
  useEffect(() => { if (ready && !get().dialog && get().accounts.every(a => a.kind === 'local' && !a.email)) openDialog('add-account'); }, [ready]);
  return null;
}

/** Shows whichever dialog openDialog() asked for. Render once per window. */
export function DialogHost() {
  // Menus in the main process open a dialog with "dialog:health", or "dialog:options {"page":"mail"}".
  useEffect(() => on('command', ({ command: c }) => { const m = /^dialog:([a-z-]+)(?: (\{.*\}))?$/.exec(c); if (m && DIALOGS[m[1]!]) openDialog(m[1]!, m[2] ? JSON.parse(m[2]) : undefined); }), []);
  const dialog = useStore(s => s.dialog), Open = dialog && DIALOGS[dialog.name];
  // Asking for a dialog again starts it afresh, even when it's already open on another page.
  const turn = useRef({ dialog, n: 0 }); if (turn.current.dialog !== dialog) turn.current = { dialog, n: turn.current.n + 1 };
  return <>
    {Open && <Suspense fallback={null}><Open key={turn.current.n} {...dialog.props} onClose={closeDialog} /></Suspense>}
    <AskHost />
    {isMain && <MainOnly />}
  </>;
}
