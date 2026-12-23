/**
 * For questions that follow each other quickly, as while someone types. One is on its way at a time; of those that come meanwhile only the
 * newest is asked after it. Only the answer to the newest counts, and none does once nobody waits any more.
 */
export function newest<Q, A>(ask: (q: Q) => Promise<A>, tell: (q: Q, a: A) => void, failed: (q: Q, e: Error) => void = () => {}) {
  let busy = false, wanted: { q: Q } | null = null;
  const go = async (mine: { q: Q }) => {
    busy = true;
    const say = await ask(mine.q).then(a => () => tell(mine.q, a), (e: Error) => () => failed(mine.q, e));
    busy = false;
    if (wanted === mine) { wanted = null; say(); } else if (wanted) void go(wanted);
  };
  return {
    ask(q: Q) { wanted = { q }; if (!busy) void go(wanted); },
    stop() { wanted = null; },
  };
}
