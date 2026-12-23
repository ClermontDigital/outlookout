import { dismissToast, useStore } from '../lib/store.ts';
import { Icon } from '../lib/icons.tsx';

export function Toasts() {
  const toasts = useStore(s => s.toasts);
  return <div className="toasts" role="status">{toasts.map(t => <div key={t.id} className={`toast${t.error ? ' error' : ''}${t.leaving ? ' leaving' : ''}`}>
    {t.error && <Icon name="error_circle" size={16} />}<span>{t.text}</span>
    {t.action && <button type="button" onClick={() => { dismissToast(t.id); t.action!.run(); }}>{t.action.label}</button>}
    <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => dismissToast(t.id)}><Icon name="dismiss" size={14} /></button>
  </div>)}</div>;
}
