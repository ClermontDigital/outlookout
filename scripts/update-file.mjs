// Makes the one file in a release that installed copies of Outlookout look at. It uses nothing but Node, because the job that runs it may write to the repository.
//   node scripts/update-file.mjs list <folder with the installers> <version>   what GitHub is asked to vouch for
//   node scripts/update-file.mjs offer <that list> <the proof>                 both together, so nobody ever gets a list with the proof of another one
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function list(folder, version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`"${version}" isn't a version Outlookout understands. It has to be three numbers.`);
  const names = readdirSync(folder).filter(f => /^Outlookout-(Windows|Mac)-(x64|arm64)\.(exe|dmg)$/.test(f)).sort();
  if (!names.length) throw new Error(`There are no installers in ${folder}`);
  return JSON.stringify({ version, files: Object.fromEntries(names.map(n => { const data = readFileSync(path.join(folder, n)); return [n, { size: data.length, sha256: createHash('sha256').update(data).digest('hex') }]; })) }, null, 1);
}
export const offer = (list, proof) => JSON.stringify({ list, proof: JSON.parse(proof) });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [what, a, b] = process.argv.slice(2);
  if (what !== 'list' && what !== 'offer') throw new Error('Say list or offer');
  process.stdout.write(what === 'list' ? list(a, b) : offer(readFileSync(a, 'utf8'), readFileSync(b, 'utf8')));
}
