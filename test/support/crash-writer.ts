// Writes mail as fast as it can and reports each message only once the store says it is saved. The test kills it.
import { MailStore } from '../../src/engine/store/mailstore.ts';
import './mailbox.ts';
const s = new MailStore(process.argv[2]!, { shardLimit: 3_000_000 });
const id = s.accounts().find(a => a.kind === 'graph')?.id ?? s.addAccount({ kind: 'graph', email: 'me@example.com', name: 'Me', config: {} });
const inbox = s.role(id, 'inbox').id, trash = s.role(id, 'trash').id;
let n = Number(process.argv[3]);
process.stdout.write('ready\n');
for (;;) {
  const batch = Array.from({ length: 5 }, () => n++);
  const ids = s.upsert(inbox, batch.map(k => ({ remoteId: `r${k}`, subject: `Subject ${k}`, from: { name: 'A', address: 'a@example.com' }, to: [], received: Date.now(), size: 1, isRead: false, flag: 0, hasAttachments: false })));
  s.saveBodies(ids.map((id, i) => ({ id, raw: Buffer.from(`Subject: Subject ${batch[i]}\r\n\r\n${'body '.repeat(400)}${Math.random()}`) })));
  if (n % 3 === 0) s.move(ids.slice(0, 2), trash);
  if (n % 7 === 0) s.setRead(ids, true);
  process.stdout.write(`${batch.at(-1)}\n`);
  await new Promise(r => setImmediate(r));
}
