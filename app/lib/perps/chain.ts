// The real pool as the Perps page sees it: pure functions over what was read from the chain and opened
// in this tab. perpsChain.ts reads and sends.
import { EMPTY_FLOW, type PerpParams, type PoolSide, type Position, addCollateral, entryValue, feeOn, perpQuote } from "@shade/shared";
import { type PerpBookState, type PerpOrder, bookMids, indexesAt, unpricedMarkets } from "@shade/shared/shadePerps";
import type { LedgerState, PoolState } from "@shade/shared/shadePool";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { type OrderInput, REFUSAL_TEXT, previewOn } from "./view";

type Reserves = { base: bigint; quote: bigint };

/** Prices, limits and totals, as the next order would meet them. The totals are the last settle's. */
export function market(book: PerpBookState, pool: PoolState, reserves: Reserves, now: bigint) {
  const { params } = book;
  const mids = bookMids(book, pool);
  const quotes = mids.map((m, i) => perpQuote(m, BigInt(i === 0 ? pool.confBps : book.prices[i]!.confBps), params.markets[i]!, params));
  const side: PoolSide = { reserves, limits: { openCapQuote: book.openCapQuote, holdQuote: book.holdQuote, holdBase: book.holdBase }, flow: EMPTY_FLOW, book: book.revealed };
  return { params, mids, quotes, side, idx: indexesAt(book, now) };
}

/** Why the program would refuse any order now, or null (perps.rs `start_perp`). */
export function orderBlock(book: PerpBookState, pool: PoolState, ledger: Pick<LedgerState, "pendingSince"> | null, now: bigint): string | null {
  if (pool.exitMode) return "The pool is in exit mode. No new orders.";
  if (now < book.startsAt) return `Perps open on ${new Date(Number(book.startsAt) * 1000).toLocaleString("en-US")}. Liquidity providers have until then to leave.`;
  if (pool.settleSince !== 0n || pool.closing) return "The epoch is settling. Orders reopen in a few seconds.";
  if (!book.seeded && book.seedingSince !== 0n) return "The pool's first order is landing. Try again in a few seconds.";
  if (ledger && ledger.pendingSince !== 0n) return "Your last request is still landing.";
  const stale = unpricedMarkets(book, pool, now);
  if (stale.length) return `No usable ${stale.map((i) => book.params.markets[i]!.symbol).join(", ")} price right now. Every market needs one, because which market you trade is hidden.`;
  return null;
}

const FALLBACK = "most likely the price moved, or other orders in this epoch took the room.";

/**
 * Why an order was probably refused. The chain says only that it was, so this repeats the checks: first
 * against the last revealed totals, then with your own positions since then added (`unsettled`).
 */
export function likelyRefusal(order: PerpOrder, input: OrderInput | null, m: ReturnType<typeof market>, usdc: bigint, position: Position | null, unsettled: Position[]): string {
  const lower = (s: string) => `most likely: ${s[0]!.toLowerCase()}${s.slice(1)}`;
  if (order.kind === "close") return "the position may already have been closed or liquidated.";
  if (order.kind === "add") {
    if (order.collateral > usdc) return lower(REFUSAL_TEXT.balance);
    if (!position || addCollateral(position, m.side, order.collateral, usdc, m.params).ok) return FALLBACK;
    return "most likely the pool has no room for more collateral until the epoch settles.";
  }
  if (!input) return FALLBACK;
  const mine = unsettled.reduce((book, p) => book.map((oi, i) => (i === p.market ? addTo(oi, p) : oi)), m.side.book);
  for (const book of [m.side.book, mine]) {
    const p = previewOn({ ...m, usdc, side: { ...m.side, book } }, input);
    if (p.refusal) return lower(REFUSAL_TEXT[p.refusal]);
  }
  return FALLBACK;
}

function addTo(oi: PoolSide["book"][number], p: Position): PoolSide["book"][number] {
  return p.isLong
    ? { ...oi, longSize: oi.longSize + p.size, longEntryValue: oi.longEntryValue + entryValue(p), longCollateral: oi.longCollateral + p.collateral }
    : { ...oi, shortSize: oi.shortSize + p.size, shortEntryValue: oi.shortEntryValue + entryValue(p), shortCollateral: oi.shortCollateral + p.collateral };
}

export const openFeeOf = (pos: Position, p: Pick<PerpParams, "openCloseFeeBps">) => feeOn(entryValue(pos), p.openCloseFeeBps);

const event = (name: string) => sha256(utf8ToBytes(`event:${name}`)).slice(0, 8);
const PERP_UPDATED = event("PerpUpdated");
const LIQUIDATION_CHECKED = event("LiquidationChecked");

/**
 * What one transaction's logs say last changed a position: an order of the owner's, or a liquidation.
 * null when it changed nothing (it only queued something, or the check found the position healthy).
 */
export function lastChange(logs: readonly string[]): "order" | "liquidated" | null {
  for (const line of logs) {
    if (!line.startsWith("Program data: ")) continue;
    let data: Uint8Array;
    try {
      data = Uint8Array.from(atob(line.slice("Program data: ".length).split(" ")[0]!), (c) => c.charCodeAt(0));
    } catch {
      continue;
    }
    const is = (d: Uint8Array) => d.every((b, i) => b === data[i]);
    if (is(PERP_UPDATED)) return "order";
    if (is(LIQUIDATION_CHECKED) && data[40] === 1) return "liquidated";
  }
  return null;
}
