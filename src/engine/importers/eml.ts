import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { MailStore } from '../store/mailstore.ts';
import { Intake, type Run } from './intake.ts';
import type { Tally } from './pst.ts';
import { looksLikeMail, MAX_MESSAGE, readMail } from './raw.ts';

interface Found { file: string; folder: string[] }
async function* walk(dir: string, folder: string[] = []): AsyncGenerator<Found> {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) if (e.isFile() && /\.eml$/i.test(e.name)) yield { file: path.join(dir, e.name), folder };
  for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && folder.length < 40) yield* walk(path.join(dir, e.name), [...folder, e.name]);
}

/** Single message files, or folders full of them. A folder keeps its name and its subfolders. */
export async function importEml(store: MailStore, paths: string[], run: Run, tally: Tally): Promise<void> {
  const groups: { source: string; name?: string; files: Found[] }[] = [], single: Found[] = [];
  for (const p of paths) {
    if ((await stat(p)).isDirectory()) { const files: Found[] = []; for await (const f of walk(p)) { files.push(f); run.signal.throwIfAborted(); } groups.push({ source: path.resolve(p), files }); }
    else single.push({ file: p, folder: [] });
  }
  if (single.length) groups.push({ source: 'single messages', name: 'Imported messages', files: single });
  const total = groups.reduce((n, g) => n + g.files.length, 0); let done = 0;
  for (const g of groups) {
    if (!g.files.length) continue;
    const intake = new Intake(store, run, g.source, g.name);
    try {
      for (const { file, folder } of g.files) {
        try {
          const info = await stat(file); if (info.size > MAX_MESSAGE) { tally.unreadable++; continue; }
          let b: Buffer = await readFile(file); if (b[0] === 0xef && b[1] === 0xbb) b = b.subarray(3); if (b.toString('latin1', 0, 5) === 'From ') b = b.subarray(b.indexOf(10) + 1);
          if (!looksLikeMail(b)) { tally.unreadable++; continue; }
          const r = await readMail(b, Math.round(info.mtimeMs)); await intake.add([...folder, ...r.folder], r.raw, r.meta);
        } catch (e) { if (run.signal.aborted || /SQLITE|ENOSPC/.test((e as { code?: string }).code ?? '')) throw e; tally.unreadable++; }
        finally { run.progress(++done, total); }
        run.signal.throwIfAborted();
      }
      await intake.flush();
    } finally { tally.messages += intake.added; tally.known += intake.known; intake.tell(); }
  }
}
