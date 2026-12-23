import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { JobProgress } from '../../shared/types.ts';
import type { MailStore } from '../store/mailstore.ts';
import { importEml } from './eml.ts';
import { exportFolder } from './export.ts';
import { count, StoreTrouble, type Run } from './intake.ts';
import { importMbox } from './mbox.ts';
import { describe, importPst, none, type Tally } from './pst.ts';

export type ImportKind = 'pst' | 'mbox' | 'eml';
const IMPORT = { pst: importPst, mbox: importMbox, eml: importEml } as const;

/** Imports and exports. They run in the background, any number at once, and report how far they are. */
export class Jobs {
  private store: MailStore;
  private emit: (job: JobProgress) => void;
  private live = new Map<string, { stop: AbortController; over: Promise<void> }>();
  constructor(store: MailStore, emit: (job: JobProgress) => void) { this.store = store; this.emit = emit; }

  startImport(kind: ImportKind, paths: string[]): string {
    const files = [...new Set(paths)], tally = none(), wrong: string[] = [];
    return this.start('import', files.length === 1 ? `Importing ${path.basename(files[0]!)}` : `Importing ${count(files.length, 'file')}`, async run => {
      if (!files.length) throw new Error('No files were chosen.');
      // Single messages belong together; anything else is a mailbox of its own.
      const rounds = kind === 'eml' ? [files] : files.map(f => [f]);
      for (const [n, round] of rounds.entries()) {
        if (rounds.length > 1) run.progress(0, null, `Importing ${path.basename(round[0]!)} (${n + 1} of ${rounds.length})`);
        try { await (kind === 'eml' ? importEml(this.store, round, run, tally) : IMPORT[kind](this.store, round[0]!, run, tally)); }
        catch (e) { if (run.signal.aborted || rounds.length === 1 || e instanceof StoreTrouble) throw e; wrong.push(`${path.basename(round[0]!)}: ${plain(e)}`); }
      }
      if (wrong.length === rounds.length) throw new Error(wrong.join(' '));
      return { done: tally.messages, message: [describe(tally), ...wrong].join(' ') };
    }, e => sofar(tally, e instanceof StoreTrouble));
  }
  startExport(folderId: number, format: 'mbox' | 'eml', target: string): string {
    return this.start('export', `Exporting ${this.store.folder(folderId).name}`, run => exportFolder(this.store, folderId, format, target, run), () => '');
  }
  cancel(id: string) { this.live.get(id)?.stop.abort(); }
  /** Stop everything, keeping what is in. */
  stop() { for (const j of this.live.values()) j.stop.abort(); return this.idle(); }
  /** Resolves once nothing is running. */
  async idle() { while (this.live.size) await Promise.all([...this.live.values()].map(j => j.over)); }

  private start(kind: JobProgress['kind'], label: string, work: (run: Run) => Promise<{ done: number; message: string }>, kept: (e: unknown) => string): string {
    const id = randomUUID(), stop = new AbortController(), job: JobProgress = { id, kind, label, done: 0, total: null, state: 'running' }; let last = 0;
    const tell = (patch: Partial<JobProgress>) => { Object.assign(job, patch); this.emit({ ...job }); };
    const run: Run = { signal: stop.signal, progress: (done, total, name) => { Object.assign(job, { done, total, label: name ?? (total === null ? job.label : label) }); if (name && name !== job.label || Date.now() - last > 200) { last = Date.now(); tell({}); } } };
    const over = (async () => {
      await null; tell({});
      try { const r = await work(run); tell({ label, state: 'done', done: r.done, total: r.done, message: r.message }); }
      catch (e) { tell(stop.signal.aborted ? { label, state: 'cancelled', message: kept(e) || undefined } : { label, state: 'failed', message: [plain(e), kept(e)].filter(Boolean).join(' ') }); }
      finally { this.live.delete(id); }
    })();
    this.live.set(id, { stop, over }); return id;
  }
}
const sofar = (t: Tally, stopped: boolean) => t.messages + t.events + t.contacts + t.tasks ? `${describe(t)} That is all still here, and importing the same file again carries on from there.` : stopped ? 'Nothing has been imported yet.' : '';
/** What went wrong, for people. */
function plain(e: unknown): string {
  const code = (e as { code?: string }).code ?? '', message = (e as Error).message || 'Something went wrong.', name = (e as { path?: string }).path;
  if (e instanceof StoreTrouble) return message;
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'The disk is full. Free up some space and try again.';
  if (code === 'ENOENT') return `${name ? path.basename(name) : 'The file'} is no longer there.`;
  if (code === 'EACCES' || code === 'EPERM') return `Outlookout isn't allowed to open ${name ? path.basename(name) : 'that file'}. Another program may be using it.`;
  if (code === 'EBUSY') return `${name ? path.basename(name) : 'The file'} is in use by another program. Close it there and try again.`;
  if (code === 'EIO' || code === 'ENXIO' || code === 'ENODEV') return 'The disk or network folder stopped responding.';
  return message;
}
