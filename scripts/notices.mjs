// Collects the licence of every package that ends up inside the app, and stops the build if one isn't permissive.
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
const ALLOWED = /^(MIT|MIT-0|ISC|0BSD|BSD-[23]-Clause|Apache-2\.0|OFL-1\.1|BlueOak-1\.0\.0|CC0-1\.0|Unlicense|Python-2\.0)$/;
const SHIPPED = ['react', 'react-dom', 'imapflow', 'mailparser', 'nodemailer', 'dompurify', 'better-sqlite3-multiple-ciphers', '@fluentui/svg-icons', '@fontsource/poppins', '@fontsource/albert-sans', '@sigstore/bundle', '@sigstore/protobuf-specs', '@sigstore/tuf', '@sigstore/verify', 'tuf-js', 'electron'];
const seen = new Map();
function find(name, from) { for (let d = from; ; d = path.dirname(d)) { const p = path.join(d, 'node_modules', name); if (existsSync(path.join(p, 'package.json'))) return p; if (d === path.dirname(d)) return null; } }
function visit(name, from) {
  const dir = find(name, from); if (!dir || seen.has(dir)) return;
  const p = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const licence = typeof p.license === 'object' ? p.license.type : p.license ?? p.licenses?.[0]?.type;
  const file = readdirSync(dir).find(f => /^(licen[cs]e|copying)/i.test(f));
  const more = name === 'better-sqlite3-multiple-ciphers' ? `\n\n${readFileSync('build/sqlite-notices.txt', 'utf8').trim()}` : '';
  seen.set(dir, { name: p.name, version: p.version, licence, text: (file ? readFileSync(path.join(dir, file), 'utf8').trim() : `Licensed under ${licence}.`) + more });
  if (name !== 'electron') for (const d of Object.keys(p.dependencies ?? {})) visit(d, dir);
}
for (const n of SHIPPED) visit(n, process.cwd());
const bad = [...seen.values()].filter(p => !String(p.licence).replace(/[()]/g, '').split(/ OR /).some(l => ALLOWED.test(l)));
if (bad.length) { console.error('These licences need a decision before shipping:', bad.map(b => `${b.name} ${b.licence}`)); process.exit(1); }
writeFileSync('THIRD-PARTY-NOTICES.txt', 'Outlookout is MIT licensed. It includes the following open-source software.\n\n' + [...seen.values()].sort((a, b) => a.name.localeCompare(b.name)).map(p => `${'='.repeat(78)}\n${p.name} ${p.version} (${p.licence})\n${'='.repeat(78)}\n${p.text}\n`).join('\n'));
console.log(`${seen.size} packages, all permissive: ${[...new Set([...seen.values()].map(p => p.licence))].join(', ')}`);
