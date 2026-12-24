import type { Lock } from '../store/db.ts';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { PstMessage, Work } from '../worker.ts';
import type { PstItem, PstPlan } from './pst-items.ts';

/** Built: worker.cjs beside engine.cjs. From source: worker.ts, one folder up. */
export function workerFile(): string {
  const here = typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url));
  const built = path.join(here, 'worker.cjs');
  return existsSync(built) ? built : path.join(here, '..', 'worker.ts');
}

/** Check a database file from end to end without holding up anything else. An empty list means it is sound, null that it couldn't be checked. */
export function runVerify(file: string, lock: Lock | null = null): Promise<string[] | null> {
  return new Promise(resolve => {
    const w = new Worker(workerFile(), { workerData: { kind: 'verify', file, lock } satisfies Work });
    let result: string[] | null = null;
    w.on('message', (m: string[] | null) => { result = m; });
    w.on('error', e => { console.error('the check could not be completed', e.message); resolve(null); });
    w.on('exit', () => resolve(result));
  });
}

const AT = 0, BEAT = 1, USED = 2, WAITING = 3, STOP = 4; // as in worker.ts, which can't be loaded here without starting it
export type StreamItem = { type: 'scan'; done: number; total: number } | ({ type: 'plan' } & PstPlan) | PstItem;

/** Everything in an Outlook data file, read in a worker no faster than it is used. If the worker dies or gets stuck on an item, that item is given up and the rest still comes. */
export async function* streamPst(file: string, signal: AbortSignal, opts: { stall?: number; worker?: string } = {}): AsyncGenerator<StreamItem> {
  const skip: number[] = [], stall = opts.stall ?? 600_000; let next = 0, planned = false;
  for (;;) {
    const shared = new Int32Array(new SharedArrayBuffer(20)), queue: PstMessage[] = []; let wake = () => {}, gone = false, beat = -1, quiet = Date.now();
    shared[AT] = -1;
    const w = new Worker(opts.worker ?? workerFile(), { workerData: { kind: 'pst', path: file, from: next, skip, shared } satisfies Work, resourceLimits: { maxOldGenerationSizeMb: 1024 } });
    w.on('message', (m: PstMessage) => { queue.push(m); wake(); }); w.on('error', () => { gone = true; wake(); });
    const over = new Promise<void>(done => w.on('exit', () => { gone = true; wake(); done(); }));
    const watch = setInterval(() => { const b = Atomics.load(shared, BEAT); if (b !== beat || Atomics.load(shared, WAITING)) { beat = b; quiet = Date.now(); } else if (Date.now() - quiet > stall) void w.terminate(); }, Math.min(1000, stall / 4)), aborted = () => wake();
    signal.addEventListener('abort', aborted);
    try {
      for (;;) {
        signal.throwIfAborted();
        const m = queue.shift();
        if (!m) { if (gone) break; await new Promise<void>(done => { wake = done; }); continue; }
        if (m.type === 'end') return;
        if (m.type === 'fail') throw Object.assign(new Error(m.message), { code: m.code });
        if (m.type === 'items') { for (const i of m.items) { yield i; next = i.at + 1; } Atomics.add(shared, USED, 1); Atomics.notify(shared, USED); }
        else if (m.type === 'scan' || !planned) { yield m; planned ||= m.type === 'plan'; }
      }
    } finally {
      clearInterval(watch); signal.removeEventListener('abort', aborted);
      // It stops by itself before its next item. Node 24 brings down this whole process when a worker is ended from outside
      // just as it starts to compress something, so that is only for one that no longer answers.
      Atomics.store(shared, STOP, 1); Atomics.add(shared, USED, 1); Atomics.notify(shared, USED);
      const force = setTimeout(() => void w.terminate(), 10_000); await over; clearTimeout(force);
    }
    const at = Atomics.load(shared, AT);
    if (!planned || at < next || skip.includes(at) || skip.length >= 100) throw new Error('The reader stopped working on this file, and starting it again did not help.');
    skip.push(at);
  }
}
