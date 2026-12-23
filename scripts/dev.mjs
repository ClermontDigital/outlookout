// Rebuild on change and keep the app open; reload the window (Cmd/Ctrl+R) to see renderer changes.
import { spawn } from 'node:child_process';
import electron from 'electron';
await import('./build.mjs').catch(e => { console.error(e); process.exit(1); });
spawn(electron, ['.', ...process.argv.slice(2).filter(a => a !== '--watch')], { stdio: 'inherit', env: { ...process.env, OUTLOOKOUT_DEV: '1' } }).on('exit', c => process.exit(c ?? 0));
