import type { ConnectionOptions } from 'node:tls';
import { MailError, type Context, type Envelope, type Provider } from '../provider.ts';
import type { MessageRec, Op } from '../store/mailstore.ts';

export interface ImapOptions { token?: () => Promise<string>; tlsOptions?: ConnectionOptions }
const notReady = () => new MailError('offline', 'Mail for this kind of account isn\'t ready yet.');

export class ImapProvider implements Provider {
  constructor(_ctx: Context, _options: ImapOptions = {}) {}
  async sync(_quick: boolean): Promise<void> { throw notReady(); }
  async wait(_ms: number, _signal: AbortSignal): Promise<void> { throw notReady(); }
  async execute(_op: Op): Promise<void> { throw notReady(); }
  async fetchBody(_m: MessageRec): Promise<Buffer> { throw notReady(); }
  async send(_raw: Buffer, _envelope: Envelope): Promise<{ savedToSent: boolean }> { throw notReady(); }
  async close(): Promise<void> {}
}
