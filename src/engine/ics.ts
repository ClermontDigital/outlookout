import type { Address, InviteInfo } from '../shared/types.ts';

export type Response = 'accepted' | 'tentative' | 'declined';
export function readInvite(_ics: string): InviteInfo | null { return null; }
export function buildReply(ics: string, _attendee: Address, _response: Response): string { return ics; }
