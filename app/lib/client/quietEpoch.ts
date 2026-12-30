// Only each epoch's net settles on chain. When yours is the epoch's only order, that net is your
// order: its size and direction become public. The pool counts sealed orders (swaps and liquidity
// orders, not shields) in `ordersInEpoch`; the note subtracts the ones that are yours.

/** Orders this tab sent on each pool that landed, by epoch: a ledger records only that you ordered this epoch, not how often. */
const sent = new Map<string, { epoch: bigint; count: number }>();

/** Note an order of yours that landed in the pool's epoch `epoch`. */
export function noteOrderSent(pool: string, epoch: bigint) {
  const m = sent.get(pool);
  sent.set(pool, { epoch, count: m && m.epoch === epoch ? m.count + 1 : 1 });
}

/** How many of the epoch's orders were someone else's, as far as this tab can tell. */
export function othersInEpoch(pool: string, s: { epoch: bigint; ordersInEpoch: number }, ledgerSwapEpoch: bigint | null): number {
  const m = sent.get(pool);
  return otherOrders(s, ledgerSwapEpoch, m && m.epoch === s.epoch ? m.count : 0);
}

/**
 * The epoch's orders that weren't yours. A ledger's `swapEpoch` is the epoch its last order
 * settles in (the open one plus one), so at least one order is yours when it is `epoch + 1`;
 * `sentHere` counts the ones this tab sent, which can be more. Counting your own too high only
 * shows the note more often.
 */
export function otherOrders(s: { epoch: bigint; ordersInEpoch: number }, ledgerSwapEpoch: bigint | null, sentHere: number): number {
  const ledgerOwn = ledgerSwapEpoch === s.epoch + 1n ? 1 : 0;
  return Math.max(0, s.ordersInEpoch - Math.max(ledgerOwn, sentHere));
}

/** What the note says, for a swap or a liquidity order. */
export function quietEpochText(kind: "swap" | "lp"): string {
  const shows =
    kind === "swap" ? "the net that settles on chain is your order, so its size and direction show" : "the reserves change by your order when the epoch settles, so its size shows";
  return `No one else has ordered in this epoch yet. If yours stays the only order, ${shows}. To blend in, wait until the epoch shows other orders.`;
}
