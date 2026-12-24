import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GraphHttp } from '../../src/engine/sync/graph-http.ts';

test('everything asked of another mailbox goes to that mailbox, one by one and in batches', async () => {
  const asked: string[] = [], inside: string[] = [];
  const fake = (async (url: string, init: RequestInit) => { asked.push(url); const b = init.body ? JSON.parse(String(init.body)) : null; for (const r of b?.requests ?? []) inside.push(r.url); return new Response(JSON.stringify(b?.requests ? { responses: b.requests.map((r: any) => ({ id: r.id, status: 200, body: {} })) } : {})); }) as typeof fetch;
  const ctx = { signal: new AbortController().signal, secret: async () => ({ accessToken: 'a', refreshToken: 'r', expires: Date.now() + 3_600_000 }), saveSecret: async () => {} };
  const go = async (mailbox?: string) => { const g = new GraphHttp(ctx, { clientId: 'x', fetch: fake, baseUrl: 'https://graph.example/v1.0', mailbox }); await g.get('/me/messages/1'); await g.get('/me?$select=id'); await g.get('/users?$search=me'); await g.get('https://graph.example/v1.0/me/next'); await g.batch([{ method: 'GET', url: '/me/mailFolders' }]); return [asked.splice(0).map(u => u.replace('https://graph.example/v1.0', '')), inside.splice(0)]; };
  assert.deepEqual(await go("o'neil+info@contoso.com"), [["/users/o'neil%2Binfo%40contoso.com/messages/1", "/users/o'neil%2Binfo%40contoso.com?$select=id", '/users?$search=me', '/me/next', '/$batch'], ["/users/o'neil%2Binfo%40contoso.com/mailFolders"]]);
  assert.deepEqual(await go(), [['/me/messages/1', '/me?$select=id', '/users?$search=me', '/me/next', '/$batch'], ['/me/mailFolders']]);
});
