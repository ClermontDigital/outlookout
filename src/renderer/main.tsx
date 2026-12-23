import { StrictMode, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/base.css';
import './styles/motion.css';
import { MenuHost } from './lib/ui.tsx';

const query = new URLSearchParams(location.search), view = query.get('view') ?? 'main', id = Number(query.get('id')), page = query.get('page') ?? '';
// The colour from last time, until the settings arrive with the rest of the theme.
if (/^#[0-9a-f]{6}$/i.test(page)) document.documentElement.style.setProperty('--app-bg', page);
// Each window loads only the code it needs.
const MainWindow = lazy(() => import('./mail/MainWindow.tsx'));
const ComposeWindow = lazy(() => import('./compose/ComposeWindow.tsx'));
const MessageWindow = lazy(() => import('./mail/MessageWindow.tsx'));
const RemindersWindow = lazy(() => import('./calendar/RemindersWindow.tsx'));
const QuitWindow = lazy(() => import('./dialogs/Quit.tsx'));

createRoot(document.getElementById('root')!).render(<StrictMode>
  <Suspense fallback={null}>
    {view === 'compose' ? <ComposeWindow id={id} /> : view === 'message' ? <MessageWindow id={id} /> : view === 'reminders' ? <RemindersWindow /> : view === 'quit' ? <QuitWindow /> : <MainWindow />}
  </Suspense>
  <MenuHost />
</StrictMode>);
