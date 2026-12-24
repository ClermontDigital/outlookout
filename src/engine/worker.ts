import { parentPort, workerData } from 'node:worker_threads';
import { isDamage, openRaw, type Lock } from './store/db.ts';
import { PstReader, type PstItem, type PstPlan } from './importers/pst-items.ts';

export type Work = { kind: 'verify'; file: string; lock: Lock | null } | { kind: 'pst'; path: string; from: number; skip: number[]; shared: Int32Array };
export type PstMessage = { type: 'scan'; done: number; total: number } | ({ type: 'plan' } & PstPlan) | { type: 'items'; items: PstItem[] } | { type: 'end' } | { type: 'fail'; message: string; code?: string };
/** Places in the shared memory: the item being read, a sign of life, batches used by the other side, whether we are waiting for it, and whether it wants us to stop. */
export const AT = 0, BEAT = 1, USED = 2, WAITING = 3, STOP = 4;

/** What is wrong with a database file, or null if it couldn't be looked at. */
function verify(file: string, lock: Lock | null): string[] | null {
  try {
    const db = openRaw(file, lock, { readonly: true });
    try {
      const rows = db.prepare('PRAGMA integrity_check(10)').all() as { integrity_check: string }[];
      const orphans = db.prepare('PRAGMA foreign_key_check').all() as { table: string; parent: string }[];
      return [...rows.map(r => r.integrity_check).filter(r => r !== 'ok'), ...orphans.slice(0, 10).map(o => `A row in ${o.table} points at a missing row in ${o.parent}`)];
    } finally { db.close(); }
  } catch (e) { return isDamage(e) ? [(e as Error).message] : null; } // damaged, or not a database
}

/** At most two batches are ever on their way, so memory stays level however slowly they are used. */
function pst({ path, from, skip, shared }: Extract<Work, { kind: 'pst' }>) {
  const post = (m: PstMessage, move: ArrayBuffer[] = []) => parentPort!.postMessage(m, move), own = (b: Uint8Array) => b.byteLength === b.buffer.byteLength ? b : Uint8Array.prototype.slice.call(b);
  let batch: PstItem[] = [], bytes = 0, sent = 0, last = 0;
  const check = () => { if (Atomics.load(shared, STOP)) process.exit(); }; // ends this thread only
  const send = () => {
    for (let used = Atomics.load(shared, USED); sent - used >= 2; used = Atomics.load(shared, USED)) { Atomics.store(shared, WAITING, 1); Atomics.wait(shared, USED, used); check(); }
    Atomics.store(shared, WAITING, 0); last = Date.now();
    if (batch.length) { post({ type: 'items', items: batch }, batch.flatMap(i => i.type === 'message' ? [i.raw.buffer as ArrayBuffer, i.gz.buffer as ArrayBuffer] : [])); sent++; }
    batch = []; bytes = 0;
  };
  try {
    const reader = new PstReader(path, (done, total) => { check(); Atomics.add(shared, BEAT, 1); if (Date.now() - last > 200) { last = Date.now(); post({ type: 'scan', done, total }); } });
    post({ type: 'plan', ...reader.plan });
    for (const i of reader.items(from, new Set(skip), at => { check(); Atomics.store(shared, AT, at); Atomics.add(shared, BEAT, 1); })) {
      if (i.type === 'message') { i.raw = own(i.raw); i.gz = own(i.gz); bytes += i.raw.length + i.gz.length; }
      batch.push(i); if (batch.length >= 50 || bytes > 8e6 || Date.now() - last > 500) send();
    }
    send(); reader.close(); post({ type: 'end' });
  } catch (e) { post({ type: 'fail', message: (e as Error).message, code: (e as { code?: string }).code }); }
}

const work = workerData as Work | null;
if (work?.kind === 'verify') parentPort!.postMessage(verify(work.file, work.lock)); else if (work?.kind === 'pst') pst(work);
