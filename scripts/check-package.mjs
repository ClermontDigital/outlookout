// Looks into what electron-builder has made, before it goes into anybody's hands: each kind of computer needs its own file with the database library,
// and with the wrong one, or none, the app would come up without mail. Most of them can't be started where they are made.
// Usage: node scripts/check-package.mjs <release> <how many there should be>
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const [release, wanted] = process.argv.slice(2); let checked = 0;
const all = d => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? all(path.join(d, e.name)) : [path.join(d, e.name)]);
for (const dir of readdirSync(release).filter(d => /^(mac|win)(-\w+)?(-unpacked)?$/.test(d)).map(d => path.join(release, d))) {
  const app = readdirSync(dir).find(f => f.endsWith('.app')), res = app ? path.join(dir, app, 'Contents/Resources') : path.join(dir, 'resources'); if (!existsSync(path.join(res, 'app.asar'))) continue;
  const kind = `${app ? 'darwin' : 'win32'}-${/arm64/.test(path.basename(dir)) ? 'arm64' : 'x64'}`, files = all(path.join(res, 'app.asar.unpacked')).map(f => path.basename(f)), b = readFileSync(path.join(res, 'app.asar.unpacked/dist/engine', `sqlite-${kind}.node`));
  const machine = app ? b.readUInt32LE(4) : b.readUInt16LE(b.readUInt32LE(60) + 4), right = { 'darwin-arm64': 0x0100000c, 'darwin-x64': 0x01000007, 'win32-arm64': 0xaa64, 'win32-x64': 0x8664 }[kind];
  if (files.length !== 1 || machine !== right) { console.error(`${dir}: ${files.join(', ')} is not what ${kind} needs`); process.exit(1); }
  console.log(`${dir} has the database library for ${kind}.`); checked++;
}
if (checked !== Number(wanted)) { console.error(`There should be ${wanted} of them, and there ${checked === 1 ? 'is' : 'are'} ${checked}.`); process.exit(1); }
