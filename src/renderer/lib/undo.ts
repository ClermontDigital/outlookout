import { call } from './api.ts';
import { attempt, dismissToast, toast } from './store.ts';

/** The notice that offers to undo each action, so it goes when that has been undone another way. */
const offers = new Map<number, number>();

/** For the button. last: what it would take back. */
export const undoName = (last: string | null) => last ? `Undo: ${last}` : 'Undo';
/** Takes back the last thing done to mail, or exactly the thing this number was given for. */
export async function undo(id?: number) {
  const done = await attempt(call('messages.undo', id));
  if (done === undefined) return;
  if (done) { const offer = offers.get(done.id); if (offer !== undefined) { offers.delete(done.id); dismissToast(offer); } }
  toast(done ? `Undone: ${done.label}` : id === undefined ? 'There is nothing to undo.' : 'That has already been undone.');
}
/** Says what was done, with a button that takes back exactly that. id: what the engine returned, or null if there is nothing to take back. */
export function offerUndo(text: string, id: number | null) {
  if (id === null) { toast(text); return; }
  offers.set(id, toast(text, { action: { label: 'Undo', run: () => { offers.delete(id); void undo(id); } }, ms: 7000 }));
  if (offers.size > 20) offers.delete(offers.keys().next().value!);
}
