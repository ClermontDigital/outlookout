import { StrictMode, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/base.css';
import { MenuHost } from './lib/ui.tsx';

const view = new URLSearchParams(location.search).get('view') ?? 'main';
const id = Number(new URLSearchParams(location.search).get('id'));
// Each window loads only the code it needs.
const MainWindow = lazy(() => import('./mail/MainWindow.tsx'));
const ComposeWindow = lazy(() => import('./compose/ComposeWindow.tsx'));
const MessageWindow = lazy(() => import('./mail/MessageWindow.tsx'));
const PrintView = lazy(() => import('./mail/PrintView.tsx'));

createRoot(document.getElementById('root')!).render(<StrictMode>
  <Suspense fallback={null}>
    {view === 'compose' ? <ComposeWindow id={id} /> : view === 'message' ? <MessageWindow id={id} /> : view === 'print' ? <PrintView id={id} /> : <MainWindow />}
  </Suspense>
  <MenuHost />
</StrictMode>);
