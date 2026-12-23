import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { boot, get, openDialog, saveSettings, set, useStore } from '../lib/store.ts';
import { Toasts } from '../dialogs/Toasts.tsx';
import { FolderPane } from './FolderPane.tsx';
import { AppBar, Banner, MainTitle, Splitter, StatusBar, useBadge } from './Frame.tsx';
import { Icon } from '../lib/icons.tsx';
import { isMailbox } from './folders.ts';
import { useMainKeys } from './keys.ts';
import { MailDialogs } from './MailDialogs.tsx';
import { MessageList } from './MessageList.tsx';
import { ReadingPane } from './ReadingPane.tsx';
import { Ribbon } from './Ribbon.tsx';
import { useMailTabs } from './tabs.ts';
import { setUi, useUi } from './ui-state.ts';
import '../styles/mail.css';

const openFile = () => setUi({ backstage: true });
const DialogHost = lazy(() => import('../dialogs/DialogHost.tsx').then(m => ({ default: m.DialogHost })));
const Backstage = lazy(() => import('../dialogs/Backstage.tsx').then(m => ({ default: m.Backstage })));
// Each module brings its own ribbon, so the two always arrive together.
const Calendar = lazy(() => import('../calendar/CalendarModule.tsx').then(m => ({ default: () => <Shell ribbon={<Ribbon tabs={m.useCalendarRibbon()} onFile={openFile} />}><m.default /></Shell> })));
const People = lazy(() => import('../people/PeopleModule.tsx').then(m => ({ default: () => <Shell ribbon={<Ribbon tabs={m.usePeopleRibbon()} onFile={openFile} />}><m.default /></Shell> })));
const Tasks = lazy(() => import('../tasks/TasksModule.tsx').then(m => ({ default: () => <Shell ribbon={<Ribbon tabs={m.useTasksRibbon()} onFile={openFile} />}><m.default /></Shell> })));

const Shell = ({ ribbon, children }: { ribbon: ReactNode; children: ReactNode }) => <><div className="mw-ribbon-slot">{ribbon}</div><main className="mw-module">{children}</main></>;

function MailRibbon() {
  const tab = useUi(u => u.tab);
  return <Ribbon tabs={useMailTabs()} onFile={openFile} active={tab} onActive={id => setUi({ tab: id })} />;
}

function Mail() {
  const pane = useStore(s => s.settings.readingPane), open = useStore(s => s.settings.folderPaneOpen), skin = useStore(s => s.settings.skin);
  return <div className={`mw-mail mw-pane-${pane}${open ? '' : ' mw-folders-closed'}`}>
    {open ? <div className="mw-folder-side"><FolderPane />{skin === 'classic' && <AppBar />}</div>
      : <div className="mw-folder-strip"><button type="button" className="icon-btn" aria-label="Show the folder pane" title="Show the folder pane" onClick={() => void saveSettings({ folderPaneOpen: true })}><Icon name="chevron_right" size={14} /></button><span>Folders</span>{skin === 'classic' && <AppBar />}</div>}
    {open && <Splitter name="folderPaneWidth" label="Folder pane width" min={170} max={460} or={230} />}
    <div className="mw-reading-split"><MessageList />
      {pane !== 'off' && <>{pane === 'right' ? <Splitter name="listWidth" label="Message list width" min={270} max={900} or={380} /> : <Splitter name="listHeight" label="Message list height" min={140} max={1200} or={320} upright={false} />}<ReadingPane /></>}</div>
  </div>;
}

export default function MainWindow() {
  const ready = useStore(s => s.ready), module = useStore(s => s.module), skin = useStore(s => s.settings?.skin), backstage = useUi(u => u.backstage);
  const [error, setError] = useState('');
  useEffect(() => { boot().then(() => {
    const real = get().accounts.filter(isMailbox);
    // One account opens straight to its own inbox, as Outlook does.
    if (real.length === 1) { const i = get().folders.find(f => f.role === 'inbox' && f.accountId === real[0]!.id); if (i) set(s => ({ query: { ...s.query, folder: i.id } })); }
    if (!real.length) openDialog('add-account', { firstRun: true });
  }, e => setError((e as Error).message)); }, []);
  useMainKeys();
  if (!ready) return error ? <div className="mw-reading mw-none"><Icon name="warning" size={48} /><p>{error}</p></div> : null;
  return <Ready module={module} skin={skin} backstage={backstage} />;
}

function Ready({ module, skin, backstage }: { module: string; skin: string; backstage: boolean }) {
  useBadge();
  const Other = module === 'calendar' ? Calendar : module === 'people' ? People : module === 'tasks' ? Tasks : null;
  return <div className={`mw-main-window${skin === 'classic' && module !== 'mail' ? ' mw-rail-below' : ''}`}>
    <MainTitle /><Banner />
    {(skin !== 'classic' || module !== 'mail') && <AppBar />}
    {/* Mail stays alive behind the other modules, so its place in the list is kept. */}
    <div className="mw-keep" hidden={!!Other}><Shell ribbon={<MailRibbon />}><Mail /></Shell></div>
    {Other && <Suspense fallback={<Shell ribbon={<Ribbon tabs={[]} onFile={openFile} />}>{null}</Shell>}><Other /></Suspense>}
    <StatusBar /><Toasts /><MailDialogs />
    <Suspense fallback={null}><DialogHost />{backstage && <Backstage onClose={() => setUi({ backstage: false })} />}</Suspense>
  </div>;
}
