import type { AccountConfig, Detected } from '../../shared/types.ts';
import { MailError } from '../provider.ts';

/** Work out an account's servers from its email address. */
export async function detect(_email: string): Promise<Detected> {
  return { kind: 'unknown', provider: '', config: {} };
}

/** Sign in to both servers without changing anything. Rejects with a plain-language reason. */
export async function checkLogin(_config: AccountConfig, _password: string): Promise<void> {
  throw new MailError('rejected', 'Adding this kind of account isn\'t ready yet.');
}
