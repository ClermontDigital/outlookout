import { randomUUID } from 'node:crypto';
import type { JobProgress } from '../../shared/types.ts';
import type { MailStore } from '../store/mailstore.ts';

export type ImportKind = 'pst' | 'mbox' | 'eml';
export class Jobs {
  private store: MailStore;
  private emit: (job: JobProgress) => void;
  constructor(store: MailStore, emit: (job: JobProgress) => void) { this.store = store; this.emit = emit; }
  startImport(_kind: ImportKind, _paths: string[]): string { return this.soon('import', 'Importing mail'); }
  startExport(folderId: number, _format: 'mbox' | 'eml', _path: string): string { return this.soon('export', `Exporting ${this.store.folder(folderId).name}`); }
  cancel(_id: string) {}
  async idle() {}
  private soon(kind: JobProgress['kind'], label: string) {
    const id = randomUUID();
    queueMicrotask(() => this.emit({ id, kind, label, done: 0, total: 0, state: 'failed', message: 'This isn\'t ready yet.' }));
    return id;
  }
}
