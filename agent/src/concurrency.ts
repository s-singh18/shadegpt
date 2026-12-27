// Bounded concurrency for the tick loop, one account at a time.
//
// Strategies on the same account share its balances, and the loop caches those balances per tick
// (cleared after a fill). If two of them ran at once, both could see the same pre-trade balance and
// both pass the guardrails, spending money that isn't there. So the unit of concurrency is the
// account: up to `limit` accounts run at once, and each account's strategies still run one after
// another, in their original order. With limit 1 this is exactly the old sequential loop.

/** Run `fn` over `items`, at most `limit` keys at a time, items with the same key in order. */
export async function forEachByKey<T>(items: Iterable<T>, key: (item: T) => string, limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    const g = groups.get(k);
    if (g) g.push(it);
    else groups.set(k, [it]);
  }
  const queue = [...groups.values()];
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const group = queue[next++]!;
      for (const it of group) await fn(it);
    }
  };
  const n = Math.max(1, Math.min(Math.floor(limit) || 1, queue.length));
  await Promise.all(Array.from({ length: n }, worker));
}
