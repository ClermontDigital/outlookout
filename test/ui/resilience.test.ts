import assert from 'node:assert/strict';
import { closeSync, existsSync, openSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { ElectronApplication, Page } from 'playwright-core';
import { launch } from './app.ts';

const call = <T>(page: Page, method: string, ...args: unknown[]) => page.evaluate(([m, a]) => (window as unknown as { outlookout: { call(m: string, a: unknown[]): Promise<unknown> } }).outlookout.call(m, a), [method, args] as const) as Promise<T>;
/** The engine's process. It can answer calls slightly before the system's list shows it. */
async function enginePid(app: ElectronApplication, not?: number) {
  let seen: unknown;
  for (let i = 0; i < 400; i++) {
    const all = await app.evaluate(({ app }) => app.getAppMetrics().map(m => ({ pid: m.pid, type: m.type, name: m.name, serviceName: m.serviceName })));
    const pid = all.find(m => m.name === 'Outlookout Mail Engine')?.pid;
    if (pid && pid !== not) return pid;
    seen = all; await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`No mail engine among ${JSON.stringify(seen)}`);
}
/** Ask until the answer is yes. The engine may be starting again meanwhile. */
const until = async (what: () => Promise<boolean>, ms = 60_000) => { for (const t = Date.now(); !await what().catch(() => false);) { if (Date.now() - t > ms) throw new Error(`waited too long for ${what}`); await new Promise(r => setTimeout(r, 100)); } };
const answers = (page: Page) => until(async () => (await call<unknown[]>(page, 'folders.list')).length > 0, 20_000);
const totals = async (page: Page) => (await call<{ name: string; total: number; unread: number }[]>(page, 'folders.list')).map(f => [f.name, f.total, f.unread]);

test('the window stays open and mail is back within seconds when the mail engine is killed', async () => {
  const { app, page } = await launch();
  await page.waitForSelector('[role=option]'); const before = await totals(page), pid = await enginePid(app);
  let last = pid;
  for (let i = 0; i < 3; i++) {
    if (i) last = await enginePid(app, last);
    process.kill(last, 'SIGKILL');
    await answers(page);
  }
  assert.notEqual(await enginePid(app, last), pid); assert.deepEqual(await totals(page), before);
  assert.ok(await page.locator('[role=option]').count());
});

test('an engine that dies while the app is starting is no reason to stay without mail', async () => {
  const { app, page } = await launch(); let pid = await enginePid(app); process.kill(pid, 'SIGKILL');
  // The second time, the window is already waiting for its first answers.
  pid = await enginePid(app, pid); process.kill(pid, 'SIGKILL'); assert.equal(await page.locator('.mw-row').count(), 0, 'nothing could be shown yet');
  await page.locator('.mw-row:not(.mw-skeleton)').first().waitFor({ timeout: 60_000 }); assert.notEqual(await enginePid(app, pid), pid);
});

test('with the database file wrecked, the next start repairs it and every message is still there', async () => {
  const first = await launch();
  await first.page.waitForSelector('[role=option]'); const before = await totals(first.page);
  await call(first.page, 'health.backup'); await first.app.close();
  const mail = path.join(first.data, 'Mail'); assert.ok(existsSync(path.join(mail, 'closed-cleanly')), 'closing the app closes the mail store properly');
  const file = path.join(mail, 'index.db'), size = statSync(file).size, fd = openSync(file, 'r+');
  for (let at = 0; at < size; at += 16384) writeSync(fd, Buffer.alloc(6000, 0x5a), 0, 6000, at); closeSync(fd);

  const again = await launch({ data: first.data });
  await again.page.waitForSelector('[role=option]', { timeout: 60_000 });
  assert.deepEqual(await totals(again.page), before);
  const health = await call<{ events: { level: string; text: string }[] }>(again.page, 'health.status');
  assert.ok(health.events.some(e => e.level === 'repair' && /Restored/.test(e.text)), JSON.stringify(health.events));
  assert.ok(readdirSync(path.join(mail, 'quarantine')).length);
});

test('with the database and its backups gone, mail comes back while the app is in use', async () => {
  const first = await launch();
  await first.page.waitForSelector('[role=option]'); const before = (await totals(first.page)).filter(f => f[1]);
  await first.app.close(); const mail = path.join(first.data, 'Mail');
  for (const f of ['index.db', 'mail.db', 'search.db', 'backup']) rmSync(path.join(mail, f), { recursive: true, force: true });
  const again = await launch({ data: first.data });
  await until(async () => (await call<{ events: { text: string }[] }>(again.page, 'health.status')).events.some(e => /^Put back/.test(e.text)));
  const sum = (list: unknown[][]) => list.reduce((n, f) => n + (f[1] as number), 0);
  assert.equal(sum(await totals(again.page)), sum(before)); await again.page.waitForSelector('[role=option]');
});

test('an engine that stops answering is replaced', { skip: process.platform === 'win32' && 'a process can\'t be paused from here' }, async () => {
  const { app, page } = await launch({ env: { OUTLOOKOUT_PING_MS: '300' } });
  await page.waitForSelector('[role=option]'); const pid = await enginePid(app);
  process.kill(pid, 'SIGSTOP');
  assert.notEqual(await enginePid(app, pid), pid);
  await answers(page);
});
