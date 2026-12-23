// Bundles everything into dist/, so the packaged app ships no node_modules and no native modules.
import { build as esbuild, context } from 'esbuild';
import { build as vite } from 'vite';
import react from '@vitejs/plugin-react';
import { rm, cp, readFile } from 'node:fs/promises';
import path from 'node:path';

const watch = process.argv.includes('--watch');
const dev = watch || process.argv.includes('--dev');
// OUTLOOKOUT_OUT lets several builds exist side by side (tests, parallel work).
const out = path.resolve(process.env.OUTLOOKOUT_OUT ?? 'dist');
/** For scripts/try-update.ts: a copy that looks for updates somewhere else and believes other keys. Never set for anything people get. */
const test = process.env.OUTLOOKOUT_UPDATE_TEST ? await readFile(process.env.OUTLOOKOUT_UPDATE_TEST, 'utf8') : '';
if (test) console.warn('This copy takes its updates from a test server. Never give it to anyone.');
const only = process.argv.find(a => a.startsWith('--only='))?.slice(7);

const node = {
  bundle: true, platform: 'node', target: 'node24', format: 'cjs', external: ['electron'],
  sourcemap: dev ? 'inline' : false, minify: !dev, legalComments: 'none', logLevel: 'warning', logOverride: { 'empty-import-meta': 'silent' },
  define: {
    'process.env.OUTLOOKOUT_MS_CLIENT_ID': JSON.stringify(process.env.OUTLOOKOUT_MS_CLIENT_ID ?? ''),
    'process.env.OUTLOOKOUT_GOOGLE_CLIENT_ID': JSON.stringify(process.env.OUTLOOKOUT_GOOGLE_CLIENT_ID ?? ''),
    'process.env.OUTLOOKOUT_UPDATE_TEST': JSON.stringify(test),
  },
};
const targets = [
  { entryPoints: ['src/main/main.ts'], outfile: path.join(out, 'main/main.cjs') },
  { entryPoints: ['src/main/preload.ts'], outfile: path.join(out, 'main/preload.cjs') },
  { entryPoints: ['src/engine/index.ts'], outfile: path.join(out, 'engine/engine.cjs') },
  { entryPoints: ['src/engine/worker.ts'], outfile: path.join(out, 'engine/worker.cjs') },
];
const renderer = {
  root: 'src/renderer', base: './', configFile: false, logLevel: 'warn', plugins: [react()],
  build: { outDir: path.join(out, 'renderer'), emptyOutDir: true, target: 'chrome150', minify: !dev, sourcemap: dev, assetsInlineLimit: 0, modulePreload: false, watch: watch ? {} : null },
};

if (!only && !watch) await rm(out, { recursive: true, force: true });
const jobs = [];
if (only !== 'renderer') {
  if (watch) for (const t of targets) jobs.push(context({ ...node, ...t }).then(c => c.watch()));
  else jobs.push(...targets.map(t => esbuild({ ...node, ...t })));
}
if (only !== 'node') jobs.push(vite(renderer));
await Promise.all(jobs);
await cp('build/icon.png', path.join(out, 'main/icon.png')).catch(() => {});
if (!watch) console.log(`Built ${out}`);
