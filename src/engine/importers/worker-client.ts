import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

/** Built: worker.cjs beside engine.cjs. From source: worker.ts, one folder up. */
export function workerFile(): string {
  const here = typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url));
  const built = path.join(here, 'worker.cjs');
  return existsSync(built) ? built : path.join(here, '..', 'worker.ts');
}

/** Check a database file from end to end without holding up anything else. An empty list means it is sound. */
export function runVerify(file: string): Promise<string[]> {
  return new Promise(resolve => {
    const w = new Worker(workerFile(), { workerData: { kind: 'verify', file } });
    let result: string[] | null = null;
    w.on('message', (m: string[]) => { result = m; });
    w.on('error', e => resolve([`The check could not be completed (${e.message}).`]));
    w.on('exit', () => resolve(result ?? ['The check stopped before it finished.']));
  });
}
