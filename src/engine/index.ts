import type { OutlookoutEvent } from '../shared/types.ts';
import { createEngine } from './engine.ts';
import { isDamage, isStorage, trouble } from './store/db.ts';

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
let engine: ReturnType<typeof createEngine>;
try {
  engine = createEngine({
    dataDir: arg('--data')!, demo: process.argv.includes('--demo'), hung: process.argv.includes('--hung'), fresh: process.argv.includes('--fresh'), emit, onFatal: fatal,
    encrypt: s => ask('encrypt', s), decrypt: async s => s ? ask('decrypt', s) : '', openUrl: url => ask('open-url', url),
  });
} catch (e) { give(e); }

port.on('message', async ({ data: m }) => {
  if (m.kind === 'answer') { const a = asks.get(m.id); asks.delete(m.id); if (m.error) a?.reject(new Error(m.error)); else a?.resolve(m.value); }
  else if (m.kind === 'call') {
    try { port.postMessage({ kind: 'reply', id: m.id, ok: true, value: await engine.call(m.method, m.args) }); }
    catch (e) { port.postMessage({ kind: 'reply', id: m.id, ok: false, error: (e as Error).message }); }
  } else if (m.kind === 'ping') port.postMessage({ kind: 'pong' });
  else if (m.kind === 'stop') { await engine.stop().catch(e => console.error(e)); process.exit(0); }
});
void engine!.start().then(() => port.postMessage({ kind: 'ready' }), give).catch(() => {});
