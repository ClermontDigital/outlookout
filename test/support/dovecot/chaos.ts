import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { MailError } from '../../../src/engine/provider.ts';
import { app, matches, newUser, truth } from './app.ts';
import { startDovecot, type Flavour } from './server.ts';

/** The same "random" numbers for the same seed, so a failure can be run again. */
function dice(seed: number) { return (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return Math.floor(seed / 0x7fffffff * n) % n; }; }

/** Two mail programs busy in the same mailbox while the connection keeps breaking. Afterwards nothing may be lost, doubled or different. */
export async function chaos(flavour: Flavour, seeds: number[]) {
  const s = await startDovecot(flavour), skip = typeof s === 'string' ? s : false, server = s as Exclude<typeof s, string>, top = flavour === 'basic' ? 'INBOX.' : '';
  after(() => skip || server.stop());
  for (const seed of seeds) test(`busy mailbox on a bad connection, number ${seed}`, { skip }, async t => {
    const roll = dice(seed), u = newUser(), alive = new Set<string>(), log: string[] = [];
    const letters = (from: string, n: number) => Array.from({ length: n }, (_, i) => { alive.add(`${from}${i}`); return { subject: `${from}${i}`, id: `${from}${i}`, body: `text of ${from}${i}.` }; });
    await server.seed(u, 'INBOX', letters('i', 300)); await server.seed(u, 'A', letters('a', 40)); await server.seed(u, 'B', letters('b', 5));
    await server.seed(u, 'A', letters('copy', 30).map((x, i) => ({ ...x, id: `i${i}` })), 40); // a stranger's, with Message-IDs copied from mail in the Inbox
    const a = app(t, server, u), c = await server.other(u), folders = ['Inbox', 'A', 'B', 'trash']; let news = 0, offline = 0;
    t.after(() => { server.wire.budget = Infinity; });
    const pick = () => { const all = a.store.db.all<{ id: number; subject: string }>("SELECT id, subject FROM messages WHERE account_id=? AND folder_id IN (SELECT id FROM folders WHERE role IN ('inbox','trash') OR name IN ('A','B')) ORDER BY id", a.id); return Array.from({ length: Math.min(all.length, 1 + roll(4)) }, () => all[roll(all.length)]!); };
    // Contents are downloaded all the while, as in the app.
    let bodies: Promise<unknown> = Promise.resolve();
    const fetchSome = async () => {
      const { store, provider, stop } = a, got = await Promise.allSettled(store.wanted(a.id, 60).map(async m => ({ id: m.id, raw: await provider.fetchBody(m) })));
      if (!stop.signal.aborted) store.saveBodies(got.flatMap(g => g.status === 'fulfilled' && store.message(g.value.id) ? [g.value] : []));
    };
    for (let step = 0; step < 60; step++) {
      const ms = pick(), ids = [...new Set(ms.map(m => m.id))], did = roll(12), to = folders[roll(4)]!;
      if (ids.length) {
        if (did < 2) a.store.setRead(ids, roll(2) === 0); else if (did < 4) a.store.setFlag(ids, roll(3) as 0 | 1 | 2);
        else if (did < 7) a.store.move(ids, a.folder(to).id); else if (did === 7) a.store.undo();
        else if (did === 8) { a.store.remove(ids.slice(0, 1), true); alive.delete(ms.find(m => m.id === ids[0])!.subject); }
        else if (did === 9) { const box = (['INBOX', `${top}A`, `${top}B`] as const)[roll(3)]!; await c.mailboxOpen(box); const list = await c.search({ deleted: false }, { uid: true }) as number[]; if (list.length) await c.messageFlagsAdd(String(list[roll(list.length)]), ['\\Seen', '\\Flagged'], { uid: true }); }
        else if (did === 10) { alive.add(`n${++news}`); await c.append('INBOX', `Subject: n${news}\r\nMessage-ID: <n${news}@example.com>\r\n\r\ntext of n${news}.\r\n`); }
        else if (flavour === 'full') { await c.mailboxOpen('INBOX'); const list = await c.search({ deleted: false }, { uid: true }) as number[]; if (list.length) await c.messageMove(String(list[roll(list.length)]), 'B', { uid: true }); }
        log.push(`${step}: ${did} ${ms.map(m => m.subject)} ${to}`);
      }
      if (roll(3) === 0) bodies = fetchSome();
      if (roll(4) === 0) server.wire.budget = roll(9000);
      if (roll(3) === 0) try { await a.sync(roll(2) === 0); } catch (e) { if ((e as MailError).kind !== 'offline' && (e as MailError).kind !== 'retry') throw e; offline++; }
      if (roll(15) === 0) { await Promise.race([bodies, new Promise(done => setTimeout(done, 1000))]); await a.reopen(); }
    }
    server.wire.budget = Infinity; a.options.sweepMs = 0; await a.reopen(); // see changed marks now rather than within half an hour
    try {
      await a.sync(); await a.sync(); await a.sync(); assert.equal(a.store.pendingOps(a.id), 0); await matches(a, c);
      const left = Object.values(await truth(c)).flat().map(x => x.split(' ')[1]!), all = new Set(left);
      assert.deepEqual([...alive].filter(x => !all.has(x)), [], 'lost'); assert.deepEqual(left.filter((x, i) => left.indexOf(x) !== i), [], 'doubled');
      await fetchSome(); while (a.store.wanted(a.id, 1).length) await fetchSome();
      for (const m of a.store.db.all<{ id: number; subject: string }>('SELECT id, subject FROM messages WHERE account_id=?', a.id)) assert.ok(a.store.raw(m.id)?.toString().includes(`text of ${m.subject}.`), `wrong content for ${m.subject}`);
      // Something deleted here for good while it was being moved elsewhere may survive there; it must never be the other way round.
      const back = left.filter(x => !alive.has(x)); assert.ok(back.length <= 2, `came back: ${back}`);
    } catch (e) { console.log(`seed ${seed}, ${offline} failed syncs\n${log.join('\n')}`); throw e; }
  });
}
