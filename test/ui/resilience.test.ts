import assert from 'node:assert/strict';
import { closeSync, openSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import { launch } from './app.ts';

const call = <T>(page: Page, method: string, ...args: unknown[]) => page.evaluate(([m, a]) => (window as unknown as { lookout: { call(m: string, a: unknown[]): Promise<unknown> } }).lookout.call(m, a), [method, args] as const) as Promise<T>;
const enginePid = (app: ElectronApplication) => app.evaluate(({ app }) => app.getAppMetrics().find(m => m.name === 'Lookout Mail Engine')?.pid);
const totals = async (page: Page) => (await call<{ name: string; total: number; unread: number }[]>(page, 'folders.list')).map(f => [f.name, f.total, f.unread]);

test('the window stays open and mail is back within seconds when the mail engine is killed', async t => {
  const { app, page, data } = await launch(); t.after(async () => { await app.close(); rmSync(data, { recursive: true, force: true }); });
  await page.waitForSelector('[role=option]'); const before = await totals(page), pid = (await enginePid(app))!;
  for (let i = 0; i < 3; i++) {
    const now = i ? (await enginePid(app))! : pid; process.kill(now, 'SIGKILL');
    await page.waitForFunction(async () => { try { return (await (window as any).lookout.call('folders.list', [])).length > 0; } catch { return false; } }, undefined, { timeout: 20_000 });
  }
  assert.notEqual(await enginePid(app), pid); assert.deepEqual(await totals(page), before);
  assert.ok(await page.locator('[role=option]').count());
});

test('with the database file wrecked, the next start repairs it and every message is still there', async t => {
  const first = await launch(); t.after(() => rmSync(first.data, { recursive: true, force: true }));
  await first.page.waitForSelector('[role=option]'); const before = await totals(first.page);
  await call(first.page, 'health.backup'); await first.app.close();
  const mail = path.join(first.data, 'Mail'), file = path.join(mail, 'mail.db'), size = statSync(file).size, fd = openSync(file, 'r+');
  for (let at = 0; at < size; at += 16384) writeSync(fd, Buffer.alloc(6000, 0x5a), 0, 6000, at); closeSync(fd);

  const again = await launch({ data: first.data }); t.after(() => again.app.close());
  await again.page.waitForSelector('[role=option]', { timeout: 30_000 });
  assert.deepEqual(await totals(again.page), before);
  const health = await call<{ events: { level: string; text: string }[] }>(again.page, 'health.status');
  assert.ok(health.events.some(e => e.level === 'repair' && /Restored/.test(e.text)), JSON.stringify(health.events));
  assert.ok(readdirSync(path.join(mail, 'quarantine')).length);
});
