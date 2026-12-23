import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

type Work = { kind: 'verify'; file: string } | { kind: 'pst'; path: string };

function verify(file: string): string[] {
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare('PRAGMA integrity_check(10)').all() as { integrity_check: string }[];
      const orphans = db.prepare('PRAGMA foreign_key_check').all() as { table: string; parent: string }[];
      return [...rows.map(r => r.integrity_check).filter(r => r !== 'ok'), ...orphans.slice(0, 10).map(o => `A row in ${o.table} points at a missing row in ${o.parent}`)];
    } finally { db.close(); }
  } catch (e) { return [(e as Error).message]; }
}

const work = workerData as Work | null;
if (work?.kind === 'verify') parentPort!.postMessage(verify(work.file));
