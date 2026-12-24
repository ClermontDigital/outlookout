import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { boot, get, openDialog, saveSettings, set, useStore, type Module } from '../lib/store.ts';
import { on } from '../lib/api.ts';
import { Toasts } from '../dialogs/Toasts.tsx';
import { FolderPane } from './FolderPane.tsx';
import { AppBar, Banner, MainTitle, Splitter, StatusBar, useBadge } from './Frame.tsx';
import { Icon } from '../lib/icons.tsx';
import { home, isMailbox } from './folders.ts';
import { list, setQuery } from './list.ts';
import { focusList, useMainKeys } from './keys.ts';
import { Locked } from './Locked.tsx';
import { MailDialogs } from './MailDialogs.tsx';
import { MessageList } from './MessageList.tsx';
import { ReadingPane } from './ReadingPane.tsx';
import { Ribbon } from './Ribbon.tsx';
import { useMailTabs } from './tabs.ts';
import { setUi, useUi } from './ui-state.ts';
import '../styles/mail.css';

const openFile = () => setUi({ backstage: true });
/**
 * A part of the window whose code arrives after the inbox is on screen. By the time someone asks for it, it is normally
 * there, and then it opens in the same frame: a lazy component would always show an empty page first.
 */
function later<P extends object>(load: () => Promise<ComponentType<P>>) {
  let ready: ComponentType<P> | undefined, coming: Promise<ComponentType<P>> | undefined;
  const warm = () => coming ??= load().then(c => ready = c, e => { coming = undefined; throw e; });
  const Waiting = lazy(() => warm().then(c => ({ default: c })));
  return { warm, get: () => ready ?? Waiting as unknown as ComponentType<P> };
}
const DialogHost = lazy(() => import('../dialogs/DialogHost.tsx').then(m => ({ default: m.DialogHost })));
const backstagePage = later(() => import('../dialogs/Backstage.tsx').then(m => m.Backstage));
// Each module brings its own ribbon, so the two always arrive together.
const modules: Record<string, ReturnType<typeof later<object>>> = {
  calendar: later(() => import('../calendar/CalendarModule.tsx').then(m => () => <Shell land ribbon={<Ribbon tabs={m.useCalendarRibbon()} onFile={openFile} />}><m.default /></Shell>)),
  people: later(() => import('../people/PeopleModule.tsx').then(m => () => <Shell land ribbon={<Ribbon tabs={m.usePeopleRibbon()} onFile={openFile} />}><m.default /></Shell>)),
  tasks: later(() => import('../tasks/TasksModule.tsx').then(m => () => <Shell land ribbon={<Ribbon tabs={m.useTasksRibbon()} onFile={openFile} />}><m.default /></Shell>)),
};

/** The keyboard goes along into a module that opens, unless it stays where it was, on the bar with the modules. */
function Landing() {
  useEffect(() => {
    let tries = 20, timer = 0;
    const land = () => {
      const at = document.activeElement; if (document.querySelector('dialog[open]') || (at && at !== document.body && at.checkVisibility())) return;
      const el = document.querySelector<HTMLElement>('.mw-module .cal-view [data-cell][tabindex="0"], .mw-module .contacts, .mw-module .task[tabindex="0"]');
      if (el) el.focus({ preventScroll: true }); else if (tries--) timer = window.setTimeout(land, 50); // its contents are still on their way
    };
    land();
    return () => clearTimeout(timer);
  }, []);
  return null;
}
const Shell = ({ ribbon, land, children }: { ribbon: ReactNode; land?: boolean; children: ReactNode }) => <><div className="mw-ribbon-slot">{ribbon}</div><main className="mw-module">{children}</main>{land && <Landing />}</>;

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

/** Something that was asked for elsewhere: in a notification or the reminders window. */
function show(what: string, id: number) {
  if (what === 'message') void list.showMessage(id);
  else if (what === 'event') void import('../calendar/store.ts').then(m => m.openEvent(id));
  else set({ module: `${what}s` as Module });
}

export default function MainWindow() {
  const ready = useStore(s => s.ready), engine = useStore(s => s.engine), module = useStore(s => s.module), skin = useStore(s => s.settings?.skin), backstage = useUi(u => u.backstage);
  const [error, setError] = useState('');
  useEffect(() => { void boot(setError).then(() => {
    set(s => ({ query: { ...s.query, folder: home() } }));
    if (!get().accounts.some(isMailbox)) openDialog('add-account', { firstRun: true });
    const asked = /^(\w+):(-?\d+)$/.exec(new URLSearchParams(location.search).get('show') ?? ''); if (asked) show(asked[1]!, Number(asked[2]));
  }); }, []);
  useEffect(() => on('show', e => show(e.what, e.id)), []);
  useMainKeys();
  if (engine.state === 'locked') return <Locked why={engine.message} />;
  const why = engine.state !== 'ready' && engine.message || error;
  if (!ready) return why ? <div className="mw-reading mw-none"><Icon name={error ? 'warning' : 'shield_lock'} size={48} /><p role="status">{why}</p></div> : null;
  return <Ready module={module} skin={skin} backstage={backstage} />;
}

function Ready({ module, skin, backstage }: { module: string; skin: string; backstage: boolean }) {
  useBadge();
  // The arrow keys work from the start, and again on coming back from another module.
  useEffect(() => { if (module === 'mail') focusList(); }, [module]);
  // The folder on screen can go away: its mailbox is closed, or somebody deletes it in another program.
  const folder = useStore(s => s.query.folder), there = useStore(s => folder === 'inboxes' || s.folders.some(f => f.id === folder)), seen = useRef<typeof folder>(null);
  useEffect(() => { if (there) seen.current = folder; else if (seen.current === folder) setQuery({ folder: home(), search: undefined, scope: undefined, everywhere: undefined, filter: 'all' }); }, [folder, there]);
  // Chosen once per visit, so a page that finishes loading while it is open isn't started afresh.
  const Other = useMemo(() => modules[module]?.get(), [module]), Backstage = useMemo(() => backstagePage.get(), [backstage]);
  useEffect(() => { const t = setTimeout(() => { for (const p of [...Object.values(modules), backstagePage]) p.warm().catch(() => {}); }, 400); return () => clearTimeout(t); }, []);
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
