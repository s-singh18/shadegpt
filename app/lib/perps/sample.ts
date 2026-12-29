// The Perps page's sample account and sample pool, until shade_pool v3 is live. Everything here is
// made up except the prices passed in, and every trade goes through the protocol's own rules
// (@shade/shared perps.ts), so refusals, liquidations and SOL payouts are what the program will do.
// Pure functions over one state object; perpsStore.ts keeps it in this tab's memory.
import {
  type Book,
  type BorrowIndexes,
  EMPTY_FLOW,
  type MarketQuote,
  NO_POSITION,
  type OpenPreview,
  type OpenRefusal,
  type Payout,
  type PoolSide,
  type Position,
  type Reserves,
  SIZE_SCALE,
  addCollateral,
  advanceBorrowIndex,
  bookTotals,
  borrowFee,
  closePosition,
  epochLimits,
  liquidate,
  openPosition,
  pnlAt,
  poolUtilization,
  previewOpen,
} from "@shade/shared";
import { PERP_PARAMS as P } from "./markets";

export const SAMPLE_BALANCE_USDC = 1_000_000_000n;
/** The sample pool's fill spread, each side of the mark. */
export const SAMPLE_SPREAD_BPS = 5n;
/** One open position per slot, as in the plan: any market can use any slot. */
export const MAX_POSITIONS = 3;

export interface OpenedPosition {
  id: number;
  pos: Position;
  openedAt: number;
  openFee: bigint;
}

export interface HistoryRow {
  id: number;
  at: number;
  kind: "opened" | "closed" | "liquidated" | "added";
  market: number;
  isLong: boolean;
  size: bigint;
  price: bigint;
  /** Realized, after every fee. Null for an open or added collateral. */
  net: bigint | null;
  payout: Payout | null;
  amount: bigint | null;
}

export interface SampleState {
  reserves: Reserves;
  book: Book;
  idx: BorrowIndexes;
  /** The sample private balance. */
  usdc: bigint;
  sol: bigint;
  positions: OpenedPosition[];
  history: HistoryRow[];
  nextId: number;
  accruedAt: number;
}

export type Refusal = OpenRefusal | "slots" | "no-position";

const toMicros = (usd: number) => BigInt(Math.round(usd * 1e6));
export const quotesOf = (mids: bigint[]): MarketQuote[] => mids.map((m) => ({ ask: m + (m * SAMPLE_SPREAD_BPS) / 10_000n, bid: m - (m * SAMPLE_SPREAD_BPS) / 10_000n }));
export const midsOf = (prices: number[]) => prices.map(toMicros);

/** A pool with other traders in it, sized in dollars at the first prices seen. */
export function seedSample(mids: bigint[], now: number): SampleState {
  const usd = (n: number) => BigInt(n) * 1_000_000n;
  // Long and short interest per market, in dollars, at about 2.5x.
  const interest = [
    [48_000, 21_000],
    [36_000, 24_000],
    [15_000, 17_000],
  ] as const;
  const side = (value: number, mid: bigint) => ({ size: (usd(value) * SIZE_SCALE) / mid, value: usd(value), coll: (usd(value) * 2n) / 5n });
  const book: Book = interest.map(([l, s], i) => {
    const long = side(l, mids[i]!);
    const short = side(s, mids[i]!);
    return { longSize: long.size, longEntryValue: long.value, longCollateral: long.coll, shortSize: short.size, shortEntryValue: short.value, shortCollateral: short.coll };
  });
  const collateral = bookTotals(book, P).collateral;
  return {
    reserves: { quote: usd(250_000) + collateral, base: (usd(150_000) * SIZE_SCALE) / mids[0]! },
    book,
    idx: { quote: 0n, base: 0n },
    usdc: SAMPLE_BALANCE_USDC,
    sol: 0n,
    positions: [],
    history: [],
    nextId: 1,
    accruedAt: now,
  };
}

/** The pool as an order sees it. The sample settles after every action, so an epoch is one order. */
export const poolSide = (s: SampleState): PoolSide => ({ reserves: s.reserves, book: s.book, flow: EMPTY_FLOW, limits: epochLimits(s.reserves, bookTotals(s.book, P), P) });

const settled = (s: SampleState, r: Pick<PoolSide, "flow" | "book">): Pick<SampleState, "reserves" | "book"> => ({
  reserves: { quote: s.reserves.quote + r.flow.quoteIn - r.flow.quoteOut, base: s.reserves.base + r.flow.baseIn - r.flow.baseOut },
  book: r.book,
});

const HISTORY_MAX = 50;
const log = (s: SampleState, row: Omit<HistoryRow, "id">) => ({ history: [{ ...row, id: s.nextId }, ...s.history].slice(0, HISTORY_MAX), nextId: s.nextId + 1 });

/** What a payout is worth at the mark. */
export const payoutValue = (p: Payout, mids: bigint[]) => p.quote + (p.base * mids[0]!) / SIZE_SCALE;

export interface OrderInput {
  market: number;
  isLong: boolean;
  collateral: bigint;
  leverageX100: bigint;
}

export const preview = (s: SampleState, o: OrderInput, mids: bigint[]): OpenPreview => previewOpen({ ...o, quotes: quotesOf(mids), idx: s.idx, custodyQuote: s.usdc, side: poolSide(s) }, P);

export function openSample(s: SampleState, o: OrderInput, mids: bigint[], now: number): { state: SampleState; refusal?: Refusal } {
  if (s.positions.length >= MAX_POSITIONS) return { state: s, refusal: "slots" };
  const size = preview(s, o, mids).size;
  const r = openPosition(NO_POSITION, poolSide(s), { ...o, size, quotes: quotesOf(mids), idx: s.idx, custodyQuote: s.usdc, isDelegate: false }, P);
  if (!r.ok) return { state: s, refusal: r.refusal };
  const logged = log(s, { at: now, kind: "opened", market: o.market, isLong: o.isLong, size, price: r.position.entryPrice, net: null, payout: null, amount: o.collateral });
  return {
    state: { ...s, ...settled(s, r), ...logged, usdc: s.usdc - r.debit, positions: [...s.positions, { id: logged.nextId, pos: r.position, openedAt: now, openFee: r.fee }], nextId: logged.nextId + 1 },
  };
}

export function closeSample(s: SampleState, id: number, mids: bigint[], now: number): { state: SampleState; refusal?: Refusal } {
  const p = s.positions.find((x) => x.id === id);
  if (!p) return { state: s, refusal: "no-position" };
  const quotes = quotesOf(mids);
  const r = closePosition(p.pos, poolSide(s), quotes, s.idx, P);
  const q = quotes[p.pos.market]!;
  return {
    state: {
      ...s,
      ...settled(s, r),
      ...log(s, {
        at: now,
        kind: "closed",
        market: p.pos.market,
        isLong: p.pos.isLong,
        size: p.pos.size,
        price: p.pos.isLong ? q.bid : q.ask,
        net: payoutValue(r.payout, mids) - p.pos.collateral - p.openFee,
        payout: r.payout,
        amount: null,
      }),
      usdc: s.usdc + r.payout.quote,
      sol: s.sol + r.payout.base,
      positions: s.positions.filter((x) => x.id !== id),
    },
  };
}

export function addSample(s: SampleState, id: number, amount: bigint, now: number): { state: SampleState; refusal?: Refusal } {
  const p = s.positions.find((x) => x.id === id);
  if (!p) return { state: s, refusal: "no-position" };
  if (amount <= 0n) return { state: s, refusal: "empty" };
  if (amount > s.usdc) return { state: s, refusal: "balance" };
  const r = addCollateral(p.pos, poolSide(s), amount, s.usdc, P);
  if (!r.ok) return { state: s, refusal: "utilization" };
  return {
    state: {
      ...s,
      ...settled(s, r),
      ...log(s, { at: now, kind: "added", market: p.pos.market, isLong: p.pos.isLong, size: p.pos.size, price: p.pos.entryPrice, net: null, payout: null, amount }),
      usdc: s.usdc - amount,
      positions: s.positions.map((x) => (x.id === id ? { ...x, pos: r.position } : x)),
    },
  };
}

/** New prices: accrue borrow, then liquidate what the rule says is underwater. */
export function onPrices(s: SampleState, mids: bigint[], now: number): SampleState {
  const secs = BigInt(Math.max(0, Math.floor((now - s.accruedAt) / 1000)));
  let next = s;
  if (secs > 0n) {
    const u = poolUtilization(s.reserves, bookTotals(s.book, P));
    next = { ...s, idx: { quote: advanceBorrowIndex(s.idx.quote, secs, u.quote, P), base: advanceBorrowIndex(s.idx.base, secs, u.base, P) }, accruedAt: s.accruedAt + Number(secs) * 1000 };
  }
  for (const p of next.positions) {
    const r = liquidate(p.pos, poolSide(next), mids, next.idx, P);
    if (!r.liquidated) continue;
    next = {
      ...next,
      ...settled(next, r),
      ...log(next, {
        at: now,
        kind: "liquidated",
        market: p.pos.market,
        isLong: p.pos.isLong,
        size: p.pos.size,
        price: mids[p.pos.market]!,
        net: payoutValue(r.refund, mids) - p.pos.collateral - p.openFee,
        payout: r.refund,
        amount: null,
      }),
      usdc: next.usdc + r.refund.quote,
      sol: next.sol + r.refund.base,
      positions: next.positions.filter((x) => x.id !== p.id),
    };
  }
  return next;
}

/** A position's profit at the mark after borrow, before the closing fee. */
export const livePnl = (s: SampleState, p: OpenedPosition, mids: bigint[]) => pnlAt(p.pos, mids[p.pos.market]!, P) - borrowFee(p.pos, s.idx, P);

export const REFUSAL_TEXT: Record<Refusal, string> = {
  delegate: "Agents can't open positions yet.",
  market: "This market isn't open.",
  "has-position": "That slot already holds a position.",
  empty: "Enter an amount.",
  leverage: "That's over this market's maximum leverage.",
  balance: "Not enough USDC in your balance for the collateral and the fee.",
  "market-cap": "This side of the market is at its limit. Try a smaller size.",
  utilization: "The pool can't back a position that size right now. Try a smaller one.",
  overflow: "That amount is too large.",
  slots: `You can hold ${MAX_POSITIONS} positions at once. Close one first.`,
  "no-position": "That position is already closed.",
};
