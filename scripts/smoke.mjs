// Starts an installed Outlookout on an empty profile and waits until its window has come up with sample mail in it.
// Usage: node scripts/smoke.mjs <the installed program>
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { kindOf } from '../src/engine/store/db.ts';
import { Look, sampleKey } from '../test/support/mailbox.ts';

const program = process.argv[2], data = mkdtempSync(path.join(tmpdir(), 'outlookout-smoke-')), wait = ms => new Promise(r => setTimeout(r, ms));
const app = spawn(program, [`--data=${data}`, '--hidden=1', '--demo'], { stdio: 'inherit' });
let ended = null; app.on('error', e => { ended = e.message; }); app.on('exit', (code, signal) => { ended ??= `it stopped by itself (${signal ?? code})`; });
// The window writes down its colours once it is showing, so this file means the window, the main process and the mail engine all work.
const shown = path.join(data, 'look.json');
for (const until = Date.now() + 90_000; !ended && !existsSync(shown) && Date.now() < until;) await wait(500);
await wait(3000); const problem = ended ?? (existsSync(shown) ? null : 'no window after 90 seconds');
app.kill(); await wait(2000);
let mail = 0; if (!problem) { const at = path.join(data, 'Mail'), key = sampleKey(at), file = path.join(at, 'index.db'), db = new Look(file, key); if (kindOf(file, key.lock('index')) !== 'sealed') throw new Error('The mail is not encrypted'); mail = db.prepare('SELECT COUNT(*) n FROM messages').get().n; db.close(); }
if (problem || !mail) { console.error(`Outlookout did not start: ${problem ?? 'there is no sample mail'}`); process.exit(1); }
console.log(`Outlookout starts, and shows ${mail} sample messages, which are encrypted. Theme: ${readFileSync(shown, 'utf8').slice(0, 60)}`);
rmSync(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
