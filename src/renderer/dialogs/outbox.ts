import { useEffect } from 'react';
import { call, on } from '../lib/api.ts';
import { attempt, dismissToast, get, openDialog, set, toast } from '../lib/store.ts';
import { whenText } from '../mail/format.ts';

interface Sent { outboxId: number; sendAfter: number; subject: string; /** The person chose the time. */ later?: boolean }
const CHANNEL = 'outlookout-outbox';

/** Ask for a moment to send something. at: the one it has now. Resolves to null when nothing was chosen. */
export const askWhen = (at?: number) => new Promise<number | null>(onDone => openDialog('send-later', { at, onDone }));

/** Tell the main window that something was just sent, so it can offer to take it back. */
export function announceSend(s: Sent) { const c = new BroadcastChannel(CHANNEL); c.postMessage(s); c.close(); }

async function undo(outboxId: number) {
  const draft = await attempt(call('compose.recall', outboxId));
  if (draft) await attempt(call('host.openCompose', draft.id));
  else if (draft === null) toast('It was too late to stop that message. It has already been sent.');
}

/** "Message will be sent in 8 s — Undo", and a plain explanation when something in the Outbox didn't go. */
export function useOutboxToasts() {
  useEffect(() => {
    const channel = new BroadcastChannel(CHANNEL), counting = new Map<number, () => void>(), told = new Set<number>();
    channel.onmessage = (e: MessageEvent<Sent>) => {
      const { outboxId, sendAfter } = e.data, left = () => Math.ceil((sendAfter - Date.now()) / 1000);
      told.delete(outboxId);
      if (e.data.later) { const id = toast(`Your message will be sent ${whenText(sendAfter)}. Until then it waits in the Outbox.`, { ms: 8000, action: { label: 'Undo', run: () => void undo(outboxId) } }); counting.set(outboxId, () => { counting.delete(outboxId); dismissToast(id); }); return; }
      if (left() < 1) { toast('Sending your message…', { ms: 3000 }); return; }
      const text = () => `Message will be sent in ${left()} s`;
      const id = toast(text(), { ms: sendAfter - Date.now(), action: { label: 'Undo', run: () => { stop(); void undo(outboxId); } } });
      const timer = setInterval(() => {
        if (left() < 1 || !get().toasts.some(t => t.id === id)) { stop(); dismissToast(id); return; }
        set(s => ({ toasts: s.toasts.map(t => t.id === id ? { ...t, text: text() } : t) }));
      }, 1000);
      const stop = () => { clearInterval(timer); counting.delete(outboxId); };
      counting.set(outboxId, () => { stop(); dismissToast(id); });
    };
    let wait: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      // Taken back some other way, such as from the Outbox itself: nothing left to undo.
      for (const [id, drop] of counting) if (!(await call('messages.get', id))?.outbox) drop();
      for (const box of get().folders.filter(f => f.role === 'outbox' && f.total > 0)) {
        for (const row of await call('messages.page', { folder: box.id, filter: 'all', sort: 'date', desc: true }, 0, 20)) {
          const o = (await call('messages.get', row.id))?.outbox;
          if (!o || (o.state !== 'failed' && o.state !== 'uncertain')) { told.delete(row.id); continue; }
          if (told.has(row.id)) continue;
          told.add(row.id);
          const name = row.subject ? `“${row.subject}”` : 'Your message';
          if (o.state === 'failed') toast(`${name} wasn’t sent. ${o.error ?? ''}`.trim(), { error: true, ms: 20_000, action: { label: 'Open it', run: () => void undo(row.id) } });
          else if (o.unclear) toast(`Outlookout can’t tell whether ${name} has gone. It is in the Outbox until you decide what to do with it.`, { error: true, ms: 30_000 });
          else toast(`The connection dropped while ${name} was being sent, so it may or may not have arrived. Check with the other person before sending it again.`, { error: true, ms: 30_000 });
        }
      }
    };
    const soon = () => { clearTimeout(wait); wait = setTimeout(() => void check().catch(() => {}), 400); };
    const off = [on('folders', soon), on('messages', e => { if (get().folders.some(f => f.role === 'outbox' && e.folderIds.includes(f.id))) soon(); })];
    soon();
    return () => { channel.close(); clearTimeout(wait); for (const drop of counting.values()) drop(); for (const f of off) f(); };
  }, []);
}
