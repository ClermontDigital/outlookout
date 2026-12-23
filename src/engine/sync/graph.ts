import type { Context, Envelope, Provider } from '../provider.ts';
import type { MessageRec, Op } from '../store/mailstore.ts';

export { GRAPH_SCOPES } from './oauth.ts';
export interface GraphOptions { clientId: string; baseUrl?: string; fetch?: typeof fetch }

export class GraphProvider implements Provider {
  constructor(_ctx: Context, _o: GraphOptions) {}
  async sync(_quick: boolean): Promise<void> { throw new Error('not built yet'); }
  async wait(_ms: number, _signal: AbortSignal): Promise<void> {}
  async execute(_op: Op): Promise<void> { throw new Error('not built yet'); }
  async fetchBody(_m: MessageRec): Promise<Buffer> { throw new Error('not built yet'); }
  async send(_raw: Buffer, _envelope: Envelope): Promise<{ savedToSent: boolean }> { throw new Error('not built yet'); }
  async close(): Promise<void> {}
}
