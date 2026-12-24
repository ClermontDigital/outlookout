import { existsSync } from 'node:fs';
import path from 'node:path';
import type { OutlookoutEvent } from '../shared/types.ts';
import { createEngine } from './engine.ts';
import { isDamage, isStorage, trouble } from './store/db.ts';
import { KeyRing, type Safe } from './store/keys.ts';
import { Unlock } from './unlock.ts';

type Port = { postMessage(m: unknown): void; on(e: 'message', fn: (m: { data: any }) => void): void };
const port = (process as unknown as { parentPort: Port }).parentPort;
const arg = (n: string) => { const i = process.argv.indexOf(n); return i < 0 ? undefined : process.argv[i + 1]; };

const asks = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let nextAsk = 1;
const ask = <T>(what: string, value: unknown) => new Promise<T>((resolve, reject) => { const id = nextAsk++; asks.set(id, { resolve, reject }); port.postMessage({ kind: 'ask', id, what, value }); });
const emit = (event: OutlookoutEvent) => port.postMessage({ kind: 'event', event });
/** Exit without the clean-shutdown mark. The app starts this process again, which checks the store and repairs it. */
const fatal = (e: unknown) => { console.error('stopping to repair the mail store:', (e as Error)?.message ?? e); process.exit(75); };

process.on('uncaughtException', e => { if (e === STOP) return; console.error(e); process.exit(isDamage(e) ? 75 : 1); });
process.on('unhandledRejection', e => { if (isDamage(e)) fatal(e); console.error('unhandled', e); });

/** Can't start: say why, in words the person can do something with. The app tries again by itself. */
const give = (e: unknown): never => { console.error(e); port.postMessage({ kind: 'failed', message: isStorage(e) ? trouble(e) : (e as Error).message }); setTimeout(() => process.exit(isDamage(e) ? 75 : 1), 200); throw STOP; };
const STOP = new Error('stopping');
let engine: ReturnType<typeof createEngine> | null = null;
const dataDir = arg('--data')!, demo = process.argv.includes('--demo'), fresh = process.argv.includes('--fresh');
// Sample mail is nothing to protect, and nobody should be asked for the password of their Mac because of it.
const safe: Safe = demo ? { encrypt: async s => s, decrypt: async s => s }
  : { encrypt: s => ask('lock-key', s), decrypt: s => ask('open-key', s), ...(process.platform === 'win32' ? { spare: () => ask<string | null>('spare', null), decryptWith: (s, spare) => ask<string>('open-key-with', [s, spare]) } : {}) };
const ring = new KeyRing(dataDir, safe), unlock = new Unlock(ring, message => port.postMessage({ kind: 'locked', message }));
async function open() {
  const key = await unlock.key(fresh);
  if (key && !existsSync(path.join(dataDir, 'index.db')) && existsSync(path.join(dataDir, 'mail.db'))) {
    emit({ type: 'engine', state: 'restarting', message: 'Encrypting your mail. This happens once, and can take a few minutes if there is a lot of it.' });
    await new Promise(r => setTimeout(r, 50)); // so that it is on its way before this process is busy
  }
  engine = createEngine({
    dataDir, demo, hung: process.argv.includes('--hung'), fresh, emit, onFatal: fatal, key, ring,
    encrypt: s => ask('encrypt', s), decrypt: async s => s ? ask('decrypt', s) : '', openUrl: url => ask('open-url', url),
  });
  await engine.start(); port.postMessage({ kind: 'ready' });
}

port.on('message', async ({ data: m }) => {
  if (m.kind === 'answer') { const a = asks.get(m.id); asks.delete(m.id); if (m.error) a?.reject(new Error(m.error)); else a?.resolve(m.value); }
  else if (m.kind === 'call') {
    try { port.postMessage({ kind: 'reply', id: m.id, ok: true, value: await (engine ?? unlock).call(m.method, m.args) }); }
    catch (e) { port.postMessage({ kind: 'reply', id: m.id, ok: false, error: (e as Error).message }); }
  } else if (m.kind === 'ping') port.postMessage({ kind: 'pong' });
  else if (m.kind === 'stop') { await engine?.stop().catch(e => console.error(e)); process.exit(0); }
});
void open().catch(give).catch(() => {});
