import { closeSync, copyFileSync, fsyncSync, openSync, renameSync, writeSync } from 'node:fs';

const nap = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** On Windows a virus scanner or backup program may hold a file for a moment. Give it up to about a second. */
export function renamePatiently(from: string, to: string) {
  for (let i = 0; ; i++) {
    try { renameSync(from, to); return; }
    catch (e) { if (i >= 9 || !/^E(PERM|ACCES|BUSY)$/.test((e as { code?: string }).code ?? '')) throw e; nap(20 * (i + 1)); }
  }
}
export function flush(file: string) { const fd = openSync(file, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); } }
/** Replace a small file so that a crash leaves either the old version or the new one, never half of each. */
export function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`, fd = openSync(tmp, 'w');
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renamePatiently(tmp, file);
}
export function copyFlushed(from: string, to: string) { copyFileSync(from, to); flush(to); }
