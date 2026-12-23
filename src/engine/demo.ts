import type { MailStore } from './store/mailstore.ts';

export async function seedDemo(_store: MailStore, _now = Date.now()): Promise<void> {}
export async function seedBulk(_store: MailStore, _count: number): Promise<void> {}
