// Reads a release the way installed copies of Outlookout do, and fails if they wouldn't take it.
//   node scripts/check-update.ts                                      the newest release on GitHub
//   node scripts/check-update.ts <Outlookout-Update.json> <folder>    one that isn't out yet, against its installers
import { readFile } from 'node:fs/promises';
import { fileFor, OFFER, source } from '../src/main/update.ts';
import { newerKeys, readRelease } from '../src/main/update-trust.ts';
// @ts-expect-error Plain JavaScript, because the job that makes a release runs it without installing anything.
import { list } from './update-file.mjs';

const [file, folder] = process.argv.slice(2), from = await source(), get = async (url: string) => { const r = await fetch(url); return { status: r.status, body: r.body as unknown as AsyncIterable<Uint8Array> }; };
const text = file ? await readFile(file, 'utf8') : await fetch(`${from.base}latest/download/${OFFER}`).then(r => { if (!r.ok) throw new Error(`The newest release has no ${OFFER}`); return r.text(); });
const release = readRelease(text, from.keys); readRelease(text, await newerKeys(from.newerKeys!, get)); // with the keys built in, and with today's
for (const p of ['win32', 'darwin']) for (const a of ['x64', 'arm64']) if (!release.files[fileFor(p, a)]) throw new Error(`There is no ${fileFor(p, a)} in it`);
if (folder && (JSON.parse(text) as { list: string }).list !== list(folder, release.version)) throw new Error('The installers aren’t those in the list');
console.log(`Installed copies will take ${release.version}.`);
