import type { Secret } from '../store/mailstore.ts';

export type OAuthProvider = 'microsoft' | 'google';
export interface OAuthApp { provider: OAuthProvider; clientId: string; clientSecret?: string; scopes: string }
export const GRAPH_SCOPES = 'offline_access openid profile email User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite Contacts.ReadWrite Tasks.ReadWrite MailboxSettings.Read';
export const MICROSOFT_MAIL_SCOPES = 'offline_access openid profile email https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send';
export const GOOGLE_SCOPES = 'https://mail.google.com/ openid email profile';

export async function signIn(_o: OAuthApp & { loginHint?: string; openUrl: (url: string) => unknown; signal?: AbortSignal }): Promise<{ secret: Secret; email: string; name: string }> { throw new Error('Signing in is not built yet.'); }
export async function freshToken(_ctx: { secret(): Promise<Secret>; saveSecret(s: Secret): Promise<void> }, _app: OAuthApp): Promise<string> { throw new Error('Signing in is not built yet.'); }
