// Perps math for shade_pool v3: SOL, BTC and ETH perps margined in USDC, isolated, against the pool's
// SOL/USDC reserve (ROADMAP "Private leverage v1").
//
// This file is the spec. The v3 circuits (solana/pool/encrypted-ixs) and the program mirror it, and
// golden tests hold them together. The browser preview, the liquidation keeper and the tests all call
// these functions, so a change here is a change to the protocol.
//
// Units:
//   - prices: quote base units (USDC micro-units) per whole coin
//   - sizes: 1e-9 of a coin, in every market (SIZE_SCALE), so a hidden market never needs a secret
//     divisor. For SOL that is lamports, so a SOL-backed long's size is also an amount of the reserve
//   - values, collateral, fees: quote base units
//   - borrow indexes: cumulative fraction of value owed, × BORROW_INDEX_SCALE
//
// What backs a position:
//   - a long in the pool's own base asset (SOL) locks its size in SOL. Its profit is paid in SOL and
//     needs no cap: size × (exit − entry) is always worth less than the size itself
//   - everything else locks USDC: its capped maximum profit
//
// Solvency, at every moment: USDC held ≥ traders' collateral + locked USDC, and SOL held ≥ locked SOL.
// `epochLimits` splits the reserve at each settle so that swaps, LP withdrawals and opens, which can't
// see each other inside an epoch, can never break it together. test/perps.test.ts checks it over
// random sequences.
//
// Every rounding favours the pool: what a trader pays rounds up, what a trader receives rounds down.
// Over-limit orders are refused, never reduced (CLAUDE.md rule 2).

import { sha3_256 } from "@noble/hashes/sha3.js";

export const BPS = 10_000n;
export const LEVERAGE_SCALE = 100n;
export const PROFIT_SCALE = 100n;
export const BORROW_INDEX_SCALE = 1_000_000_000n;
export const SIZE_SCALE = 1_000_000_000n;
/** Markets in the encrypted book. Changing it means new circuits. */
export const MARKETS = 3;
export const SECONDS_PER_HOUR = 3_600n;
export const U64_MAX = (1n << 64n) - 1n;

export interface MarketParams {
  symbol: string;
  /** The market's coin is the pool's base asset, so longs are backed by it 1:1. */
  baseBacked: boolean;
  /** Max position value ÷ collateral, × 100. 300 = 3x. */
  maxLeverageX100: bigint;
  /** Liquidatable when equity < this share of the position's value at the mark. */
  maintMarginBps: bigint;
  /** Ceiling on each side's total entry value, so one market can't use the whole pool. 0 takes no new positions. */
  maxSideValueQuote: bigint;
  /** Charged each side of the oracle mid, plus `kConfBps` of the oracle's own confidence. */
  spreadBps: bigint;
  /** Refuse to trade on a price whose confidence interval is wider than this. */
  maxConfBps: bigint;
}

export interface PerpParams {
  /** Charged on the position's value at open and again at close. */
  openCloseFeeBps: bigint;
  /** Taken from a liquidated position's remaining equity, to the reserve. */
  liqFeeBps: bigint;
  /** Opens may lock at most this share of the reserve (USDC net of collateral; SOL). */
  maxUtilizationBps: bigint;
  /** An extra share of free USDC that swaps can't take, so adding collateral works in a full pool. */
  addBufferBps: bigint;
  /** Hourly borrow rate at zero utilization, and its slope per 100% utilization, both in bps. */
  borrowBaseBpsPerHour: bigint;
  borrowSlopeBpsPerHour: bigint;
  /** Max profit of a USDC-backed position as a share of its value at open, × 100. 100 = +100%. */
  maxProfitX100: bigint;
  /** How much of the oracle's confidence is charged as spread, in bps. */
  kConfBps: bigint;
  /** The smallest entry value a position may open with. With the caps, it limits how many can exist. */
  minValueQuote: bigint;
  markets: MarketParams[];
}

/**
 * The most positions of the minimum size that the caps may allow on one side of all markets together.
 * Liquidations run one at a time, and one price move can put a whole side under water (perps-sim.ts).
 */
export const MAX_SIDE_POSITIONS = 100n;

/**
 * For devnet. The maintenance margin is all the time a liquidation has: once the price has moved that far
 * past the level, the collateral no longer covers the loss, whatever the leverage was. solana/pool/scripts/
 * perps-sim.ts set these: with 5%, 50 SOL positions closing one by one could leave 6% of their value uncovered.
 */
export const DEVNET_PERP_PARAMS: PerpParams = {
  openCloseFeeBps: 6n,
  liqFeeBps: 50n,
  maxUtilizationBps: 8_000n,
  addBufferBps: 500n,
  borrowBaseBpsPerHour: 0n,
  borrowSlopeBpsPerHour: 1n, // 0.01%/h at 100% utilization ≈ 88% a year
  maxProfitX100: 100n,
  kConfBps: 10_000n,
  minValueQuote: 30_000_000n,
  markets: [
    { symbol: "SOL", baseBacked: true, maxLeverageX100: 300n, maintMarginBps: 1_000n, maxSideValueQuote: 1_000_000_000n, spreadBps: 2n, maxConfBps: 50n },
    { symbol: "BTC", baseBacked: false, maxLeverageX100: 300n, maintMarginBps: 750n, maxSideValueQuote: 1_000_000_000n, spreadBps: 2n, maxConfBps: 50n },
    { symbol: "ETH", baseBacked: false, maxLeverageX100: 300n, maintMarginBps: 1_000n, maxSideValueQuote: 1_000_000_000n, spreadBps: 2n, maxConfBps: 50n },
  ],
};

/** The program's parameter check, so a bad pool is refused before a wallet is asked to sign. */
export function checkPerpParams(p: PerpParams): string | null {
  if (p.openCloseFeeBps < 0n || p.liqFeeBps < 0n || p.openCloseFeeBps >= BPS || p.liqFeeBps >= BPS) return "fees must be under 100%";
  if (p.maxUtilizationBps <= 0n || p.addBufferBps < 0n || p.maxUtilizationBps + p.addBufferBps > BPS) return "max utilization plus the collateral buffer must be in (0, 100%]";
  if (p.maxProfitX100 <= 0n) return "max profit must be positive";
  if (p.borrowBaseBpsPerHour < 0n || p.borrowSlopeBpsPerHour < 0n || p.borrowBaseBpsPerHour + p.borrowSlopeBpsPerHour >= BPS) return "borrow rate must be under 100% an hour";
  // The circuits are compiled for exactly this shape: market 0 is the pool's own base asset.
  if (p.markets.length !== MARKETS) return `exactly ${MARKETS} markets are needed`;
  if (p.markets.some((m, i) => m.baseBacked !== (i === 0))) return "market 0, and only market 0, must be backed by the pool's base asset";
  for (const m of p.markets) {
    if (m.maxLeverageX100 < LEVERAGE_SCALE) return `${m.symbol}: max leverage must be at least 1x`;
    if (m.maxLeverageX100 > 10n * LEVERAGE_SCALE) return `${m.symbol}: max leverage must be at most 10x`;
    // A position opened at max leverage must not be liquidatable on the spot.
    if (m.spreadBps < 0n || m.maxConfBps < 0n || p.kConfBps < 0n || widenBps(m.maxConfBps, m, p) >= BPS / 10n) return `${m.symbol}: the widest spread must be under 10%`;
    const equityAtOpenBps = (BPS * LEVERAGE_SCALE) / m.maxLeverageX100 - p.openCloseFeeBps - widenBps(m.maxConfBps, m, p);
    if (m.maintMarginBps <= 0n || m.maintMarginBps >= equityAtOpenBps) return `${m.symbol}: maintenance margin must be positive and below the equity of a max-leverage position`;
    if (m.maxSideValueQuote < 0n || m.maxSideValueQuote > U64_MAX) return `${m.symbol}: the open interest cap must be a u64`;
  }
  if (p.minValueQuote <= 0n || p.minValueQuote > U64_MAX) return "the smallest position must be a positive u64";
  if (p.markets.reduce((sum, m) => sum + m.maxSideValueQuote, 0n) / p.minValueQuote > MAX_SIDE_POSITIONS) return `the caps leave room for more than ${MAX_SIDE_POSITIONS} of the smallest positions on one side`;
  return null;
}

/**
 * Whether a pool with positions open may move from `now` to `next` (perps.rs `check_change`). The feeds,
 * which aren't in these parameters, can't change either.
 */
export function checkPerpParamsChange(now: PerpParams, next: PerpParams): string | null {
  if (now.maxProfitX100 !== next.maxProfitX100) return "the profit cap can't change: open positions locked their profit under it";
  return checkPerpParams(next);
}

/** The parameters an order meets while the pool is paused: every cap is 0, so only opens are refused. */
export const pausedParams = (p: PerpParams): PerpParams => ({ ...p, markets: p.markets.map((m) => ({ ...m, maxSideValueQuote: 0n })) });

export interface Position {
  /** Index into PerpParams.markets. */
  market: number;
  isLong: boolean;
  /** 1e-9 coins. 0 means no position. */
  size: bigint;
  /** Fill price at open. */
  entryPrice: bigint;
  collateral: bigint;
  /** The borrow index of the asset backing it (`borrowIndexFor`) when it opened. */
  borrowIndexAtOpen: bigint;
}

export const NO_POSITION: Position = { market: 0, isLong: false, size: 0n, entryPrice: 0n, collateral: 0n, borrowIndexAtOpen: 0n };

/** One cumulative index per backing asset, since each has its own utilization. */
export interface BorrowIndexes {
  quote: bigint;
  base: bigint;
}

/** A market's prices when an order is queued. */
export interface MarketQuote {
  ask: bigint;
  bid: bigint;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const subFloor = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

/** What is charged each side of the mid, in bps. */
export const widenBps = (confBps: bigint, m: Pick<MarketParams, "spreadBps">, p: Pick<PerpParams, "kConfBps">) => m.spreadBps + (p.kConfBps * confBps) / BPS;
/** A market's quote from the oracle's price and confidence: the ask rounds up, the bid down. */
export function perpQuote(mid: bigint, confBps: bigint, m: Pick<MarketParams, "spreadBps">, p: Pick<PerpParams, "kConfBps">): MarketQuote {
  const w = widenBps(confBps, m, p);
  return { ask: ceilDiv(mid * (BPS + w), BPS), bid: (mid * (BPS - w)) / BPS };
}

/** Value of `size` at `price`, rounded down. */
export const valueDown = (size: bigint, price: bigint) => (size * price) / SIZE_SCALE;
/** Value of `size` at `price`, rounded up. */
export const valueUp = (size: bigint, price: bigint) => ceilDiv(size * price, SIZE_SCALE);
/** A fee on `value`, rounded up. */
export const feeOn = (value: bigint, bps: bigint) => ceilDiv(value * bps, BPS);

/** Backed by the reserve's SOL rather than its USDC. */
export const isBaseBacked = (pos: Pick<Position, "market" | "isLong">, p: PerpParams) => pos.isLong && (p.markets[pos.market]?.baseBacked ?? false);
export const borrowIndexFor = (pos: Pick<Position, "market" | "isLong">, idx: BorrowIndexes, p: PerpParams) => (isBaseBacked(pos, p) ? idx.base : idx.quote);

/** The position's value at open: what leverage, fees, borrow and the profit cap are measured on. */
export const entryValue = (pos: Pick<Position, "size" | "entryPrice">) => valueDown(pos.size, pos.entryPrice);
/** The capped maximum profit of USDC-backed entry value. */
export const maxProfitOn = (value: bigint, p: Pick<PerpParams, "maxProfitX100">) => (value * p.maxProfitX100) / PROFIT_SCALE;

/** Long fills at the ask, short at the bid. */
export const openFillPrice = (isLong: boolean, q: MarketQuote) => (isLong ? q.ask : q.bid);
/** Closing a long sells at the bid; closing a short buys back at the ask. */
export const closeFillPrice = (isLong: boolean, q: MarketQuote) => (isLong ? q.bid : q.ask);

/** Signed PnL at `price` before fees, capped unless the position is SOL-backed. */
export function pnlAt(pos: Position, price: bigint, p: PerpParams): bigint {
  const entry = entryValue(pos);
  const raw = pos.isLong ? valueDown(pos.size, price) - entry : entry - valueUp(pos.size, price);
  return isBaseBacked(pos, p) ? raw : min(raw, maxProfitOn(entry, p));
}

/** Borrow fee owed since open, rounded up. */
export function borrowFee(pos: Position, idx: BorrowIndexes, p: PerpParams): bigint {
  return ceilDiv(entryValue(pos) * subFloor(borrowIndexFor(pos, idx, p), pos.borrowIndexAtOpen), BORROW_INDEX_SCALE);
}

/** Collateral + PnL − borrow fee at `price`. Negative means bad debt if closed now. */
export const equityAt = (pos: Position, price: bigint, idx: BorrowIndexes, p: PerpParams) => pos.collateral + pnlAt(pos, price, p) - borrowFee(pos, idx, p);

/** The liquidation rule, checked at the oracle mid: equity below the maintenance share of the value at the mark. */
export function isLiquidatable(pos: Position, mid: bigint, idx: BorrowIndexes, p: PerpParams): boolean {
  if (pos.size === 0n) return false;
  return equityAt(pos, mid, idx, p) * BPS < valueDown(pos.size, mid) * p.markets[pos.market]!.maintMarginBps;
}

/**
 * The mid at which the position becomes liquidatable, ignoring rounding and the profit cap (a
 * preview, not the rule). 0 when price alone can't liquidate it.
 *   long:  c + s·P − v − b = m·s·P  →  P = (v − c + b) / (s·(1 − m))
 *   short: c + v − s·P − b = m·s·P  →  P = (c + v − b) / (s·(1 + m))
 */
export function liquidationPrice(pos: Position, idx: BorrowIndexes, p: PerpParams): bigint {
  if (pos.size === 0n) return 0n;
  const m = p.markets[pos.market]!.maintMarginBps;
  const v = entryValue(pos);
  const b = borrowFee(pos, idx, p);
  if (pos.isLong) {
    const num = v - pos.collateral + b;
    return num <= 0n ? 0n : ceilDiv(num * SIZE_SCALE * BPS, pos.size * (BPS - m));
  }
  const num = pos.collateral + v - b;
  return num <= 0n ? 0n : (num * SIZE_SCALE * BPS) / (pos.size * (BPS + m));
}

/** One market's aggregate. The pool keeps one per market, encrypted together; each settle reveals them. */
export interface OpenInterest {
  longSize: bigint;
  longEntryValue: bigint;
  longCollateral: bigint;
  shortSize: bigint;
  shortEntryValue: bigint;
  shortCollateral: bigint;
}
export type Book = OpenInterest[];

export const EMPTY_OI: OpenInterest = { longSize: 0n, longEntryValue: 0n, longCollateral: 0n, shortSize: 0n, shortEntryValue: 0n, shortCollateral: 0n };
export const emptyBook = (p: PerpParams): Book => p.markets.map(() => EMPTY_OI);

export interface BookTotals {
  /** Traders' USDC collateral, held in the reserve but not the LPs'. */
  collateral: bigint;
  /** USDC locked for the capped profit of every USDC-backed position, across markets. */
  lockedQuote: bigint;
  /** SOL locked for SOL longs. */
  lockedBase: bigint;
}

/** Derived, never stored. Rounds the USDC sum once, so it is at least the sum of each position's cap. */
export function bookTotals(book: Book, p: PerpParams): BookTotals {
  let collateral = 0n;
  let quoteBacked = 0n;
  let lockedBase = 0n;
  book.forEach((oi, i) => {
    collateral += oi.longCollateral + oi.shortCollateral;
    quoteBacked += oi.shortEntryValue;
    if (p.markets[i]!.baseBacked) lockedBase += oi.longSize;
    else quoteBacked += oi.longEntryValue;
  });
  return { collateral, lockedQuote: maxProfitOn(quoteBacked, p), lockedBase };
}

export interface Reserves {
  quote: bigint;
  base: bigint;
}

/** Fixed at each settle from the revealed book, and public until the next one. */
export interface EpochLimits {
  /** Opens are refused once collateral + locked USDC would pass this. */
  openCapQuote: bigint;
  /** Swaps, LP withdrawals and protocol withdrawals must leave this much USDC. */
  holdQuote: bigint;
  /** The same for SOL; also the ceiling on locked SOL. */
  holdBase: bigint;
}

export function epochLimits(r: Reserves, t: BookTotals, p: Pick<PerpParams, "maxUtilizationBps" | "addBufferBps">): EpochLimits {
  const free = subFloor(r.quote, t.collateral);
  const openCapQuote = t.collateral + (free * p.maxUtilizationBps) / BPS;
  const held = max(t.collateral + t.lockedQuote, openCapQuote) + (free * p.addBufferBps) / BPS;
  return {
    openCapQuote,
    holdQuote: min(r.quote, held),
    holdBase: min(r.base, max(t.lockedBase, (r.base * p.maxUtilizationBps) / BPS)),
  };
}

/** What the program passes swap_v2 and provide_v2 as the reserve: only what they may take. */
export const swappableReserves = (r: Reserves, l: Pick<EpochLimits, "holdQuote" | "holdBase">): Reserves => ({ quote: subFloor(r.quote, l.holdQuote), base: subFloor(r.base, l.holdBase) });

/** The epoch's running totals (the circuits' `Flow`): swaps, liquidity moves and perp cash together. */
export interface EpochFlow {
  quoteIn: bigint;
  quoteOut: bigint;
  baseIn: bigint;
  baseOut: bigint;
}
export const EMPTY_FLOW: EpochFlow = { quoteIn: 0n, quoteOut: 0n, baseIn: 0n, baseOut: 0n };

/** The pool side of a perp op: public reserves and limits, and the encrypted epoch flow and book. */
export interface PoolSide {
  reserves: Reserves;
  limits: EpochLimits;
  flow: EpochFlow;
  book: Book;
}

export interface OpenInput {
  market: number;
  isLong: boolean;
  size: bigint;
  collateral: bigint;
  /** One per market: the circuit doesn't know in public which one it needs. */
  quotes: MarketQuote[];
  idx: BorrowIndexes;
  /** Custody USDC available to the ledger. */
  custodyQuote: bigint;
  /** The caller is the delegate (refused in v1: humans first). */
  isDelegate: boolean;
}

export type OpenRefusal = "delegate" | "market" | "has-position" | "empty" | "min-size" | "leverage" | "balance" | "market-cap" | "utilization" | "overflow";

export interface OpenResult {
  ok: boolean;
  refusal?: OpenRefusal;
  position: Position;
  fee: bigint;
  /** Custody USDC debited: collateral + fee. */
  debit: bigint;
  flow: EpochFlow;
  book: Book;
}

const withMarket = (book: Book, i: number, oi: OpenInterest): Book => book.map((x, j) => (j === i ? oi : x));

/** `perp_v3` open: refused, with nothing changed, unless every check passes. */
export function openPosition(current: Position, side: PoolSide, input: OpenInput, p: PerpParams): OpenResult {
  const refuse = (refusal: OpenRefusal): OpenResult => ({ ok: false, refusal, position: current, fee: 0n, debit: 0n, flow: side.flow, book: side.book });
  if (input.isDelegate) return refuse("delegate");
  const m = p.markets[input.market];
  const q = input.quotes[input.market];
  const oi = side.book[input.market];
  if (!m || !q || !oi) return refuse("market");
  if (current.size !== 0n) return refuse("has-position");
  if (input.size === 0n || input.collateral === 0n) return refuse("empty");
  const price = openFillPrice(input.isLong, q);
  const value = valueDown(input.size, price);
  if (value === 0n) return refuse("empty");
  if (value < p.minValueQuote) return refuse("min-size");
  if (value * LEVERAGE_SCALE > input.collateral * m.maxLeverageX100) return refuse("leverage");
  const fee = feeOn(value, p.openCloseFeeBps);
  const debit = input.collateral + fee;
  if (debit > input.custodyQuote) return refuse("balance");

  const next: OpenInterest = input.isLong
    ? { ...oi, longSize: oi.longSize + input.size, longEntryValue: oi.longEntryValue + value, longCollateral: oi.longCollateral + input.collateral }
    : { ...oi, shortSize: oi.shortSize + input.size, shortEntryValue: oi.shortEntryValue + value, shortCollateral: oi.shortCollateral + input.collateral };
  if ((input.isLong ? next.longEntryValue : next.shortEntryValue) > m.maxSideValueQuote) return refuse("market-cap");
  const book = withMarket(side.book, input.market, next);
  const flow = { ...side.flow, quoteIn: side.flow.quoteIn + debit };
  const t = bookTotals(book, p);
  const owed = t.collateral + t.lockedQuote;
  if (owed > side.limits.openCapQuote || t.lockedBase > side.limits.holdBase) return refuse("utilization");
  if (owed + flow.quoteOut > side.reserves.quote + flow.quoteIn || t.lockedBase + flow.baseOut > side.reserves.base + flow.baseIn) return refuse("utilization");
  if (flow.quoteIn > U64_MAX || Object.values(next).some((x) => x > U64_MAX)) return refuse("overflow");

  const position: Position = { market: input.market, isLong: input.isLong, size: input.size, entryPrice: price, collateral: input.collateral, borrowIndexAtOpen: 0n };
  position.borrowIndexAtOpen = borrowIndexFor(position, input.idx, p);
  return { ok: true, position, fee, debit, flow, book };
}

/** Remove a position from the book (close or liquidation). */
export function removeFromBook(book: Book, pos: Position): Book {
  const oi = book[pos.market]!;
  const v = entryValue(pos);
  return withMarket(
    book,
    pos.market,
    pos.isLong
      ? { ...oi, longSize: subFloor(oi.longSize, pos.size), longEntryValue: subFloor(oi.longEntryValue, v), longCollateral: subFloor(oi.longCollateral, pos.collateral) }
      : { ...oi, shortSize: subFloor(oi.shortSize, pos.size), shortEntryValue: subFloor(oi.shortEntryValue, v), shortCollateral: subFloor(oi.shortCollateral, pos.collateral) },
  );
}

export interface Payout {
  quote: bigint;
  base: bigint;
}

/**
 * What a position pays out given its signed PnL and what it owes. USDC-backed: all in USDC. SOL-backed:
 * charges come out of the collateral first, then the gain, and what is left of the gain is paid in SOL
 * at the pool's ask. So neither asset ever pays more than the position locked in it.
 */
export function splitPayout(collateral: bigint, pnl: bigint, charges: bigint, baseBacked: boolean, ask: bigint): Payout {
  const gain = pnl > 0n ? pnl : 0n;
  const owed = charges + (pnl < 0n ? -pnl : 0n);
  if (!baseBacked) return { quote: subFloor(collateral + gain, owed), base: 0n };
  // The circuit bounds the gain to u64 ($18 trillion) to keep the division cheap.
  const gainLeft = min(subFloor(gain, subFloor(owed, collateral)), U64_MAX);
  return { quote: subFloor(collateral, owed), base: (gainLeft * SIZE_SCALE) / ask };
}

export interface CloseResult {
  ok: boolean;
  /** Credited to custody, out of the reserve. */
  payout: Payout;
  pnl: bigint;
  fee: bigint;
  borrow: bigint;
  flow: EpochFlow;
  book: Book;
}

const payFrom = (flow: EpochFlow, payout: Payout): EpochFlow => ({ ...flow, quoteOut: flow.quoteOut + payout.quote, baseOut: flow.baseOut + payout.base });

/** `perp_v3` close, at the closing side of the quote. The payout is floored at 0. */
export function closePosition(pos: Position, side: PoolSide, quotes: MarketQuote[], idx: BorrowIndexes, p: PerpParams): CloseResult {
  if (pos.size === 0n) return { ok: false, payout: { quote: 0n, base: 0n }, pnl: 0n, fee: 0n, borrow: 0n, flow: side.flow, book: side.book };
  const q = quotes[pos.market]!;
  const price = closeFillPrice(pos.isLong, q);
  const pnl = pnlAt(pos, price, p);
  const fee = feeOn(valueDown(pos.size, price), p.openCloseFeeBps);
  const borrow = borrowFee(pos, idx, p);
  const payout = splitPayout(pos.collateral, pnl, fee + borrow, isBaseBacked(pos, p), q.ask);
  return { ok: true, payout, pnl, fee, borrow, flow: payFrom(side.flow, payout), book: removeFromBook(side.book, pos) };
}

export interface AddResult {
  ok: boolean;
  position: Position;
  flow: EpochFlow;
  book: Book;
}

/** `perp_v3` add collateral: custody USDC into the position (and the reserve). */
export function addCollateral(pos: Position, side: PoolSide, amount: bigint, custodyQuote: bigint, p: PerpParams): AddResult {
  const refused: AddResult = { ok: false, position: pos, flow: side.flow, book: side.book };
  if (pos.size === 0n || amount === 0n || amount > custodyQuote) return refused;
  const oi = side.book[pos.market]!;
  const book = withMarket(side.book, pos.market, pos.isLong ? { ...oi, longCollateral: oi.longCollateral + amount } : { ...oi, shortCollateral: oi.shortCollateral + amount });
  const flow = { ...side.flow, quoteIn: side.flow.quoteIn + amount };
  const t = bookTotals(book, p);
  const owed = t.collateral + t.lockedQuote;
  if (owed > side.limits.holdQuote || owed + flow.quoteOut > side.reserves.quote + flow.quoteIn) return refused;
  return { ok: true, position: { ...pos, collateral: pos.collateral + amount }, flow, book };
}

export interface LiquidationResult {
  liquidated: boolean;
  /** Remaining equity less the liquidation fee, back to the owner's custody. */
  refund: Payout;
  flow: EpochFlow;
  book: Book;
}

/** `liquidate_v3` at the oracle mid. A healthy position is left exactly as it was. */
export function liquidate(pos: Position, side: PoolSide, mids: bigint[], idx: BorrowIndexes, p: PerpParams): LiquidationResult {
  const mid = mids[pos.market] ?? 0n;
  if (!isLiquidatable(pos, mid, idx, p)) return { liquidated: false, refund: { quote: 0n, base: 0n }, flow: side.flow, book: side.book };
  const charges = borrowFee(pos, idx, p) + feeOn(valueDown(pos.size, mid), p.liqFeeBps);
  const refund = splitPayout(pos.collateral, pnlAt(pos, mid, p), charges, isBaseBacked(pos, p), mid);
  return { liquidated: true, refund, flow: payFrom(side.flow, refund), book: removeFromBook(side.book, pos) };
}

/** Utilization in bps, capped at 100%. */
export function utilizationBps(locked: bigint, available: bigint): bigint {
  if (available === 0n) return locked === 0n ? 0n : BPS;
  return min((locked * BPS) / available, BPS);
}

/** Per backing asset. USDC is measured on the LPs' own money, net of collateral. */
export const poolUtilization = (r: Reserves, t: BookTotals) => ({ quote: utilizationBps(t.lockedQuote, subFloor(r.quote, t.collateral)), base: utilizationBps(t.lockedBase, r.base) });

/** Hourly borrow rate in bps at `utilization`, rounded down (display). */
export const borrowRateBpsPerHour = (utilBps: bigint, p: Pick<PerpParams, "borrowBaseBpsPerHour" | "borrowSlopeBpsPerHour">) => p.borrowBaseBpsPerHour + (p.borrowSlopeBpsPerHour * utilBps) / BPS;

/**
 * The index after `elapsedSecs` at `utilBps`. The program stores the index and the utilization revealed
 * at the last settle, and every order and settle advances from there to its own time, so borrow is owed
 * for quiet hours too, when no epoch settles.
 */
export function advanceBorrowIndex(index: bigint, elapsedSecs: bigint, utilBps: bigint, p: Pick<PerpParams, "borrowBaseBpsPerHour" | "borrowSlopeBpsPerHour">): bigint {
  if (elapsedSecs <= 0n) return index;
  // Multiply before dividing: with a 1 bp slope, a rate rounded to whole bps would be 0 below 100%.
  const rate = p.borrowBaseBpsPerHour * BPS + p.borrowSlopeBpsPerHour * utilBps;
  return index + (rate * elapsedSecs * BORROW_INDEX_SCALE) / (BPS * BPS * SECONDS_PER_HOUR);
}

/**
 * What the reserve owes traders at the mids, from the revealed book: per side, collateral plus PnL,
 * floored at 0 and capped at the profit that side locked. Unpaid borrow fees are left out, so LP share
 * value is conservative there. Netting inside a side can understate it by positions already past zero.
 */
export function traderLiability(book: Book, mids: bigint[], p: PerpParams): bigint {
  const owed = (collateral: bigint, pnl: bigint, cap: bigint | null) => max(collateral + (cap === null ? pnl : min(pnl, cap)), 0n);
  return book.reduce((sum, oi, i) => {
    const long = owed(oi.longCollateral, valueDown(oi.longSize, mids[i]!) - oi.longEntryValue, p.markets[i]!.baseBacked ? null : maxProfitOn(oi.longEntryValue, p));
    const short = owed(oi.shortCollateral, oi.shortEntryValue - valueUp(oi.shortSize, mids[i]!), maxProfitOn(oi.shortEntryValue, p));
    return sum + long + short;
  }, 0n);
}

/** The LPs' value: the reserve at the mid less what it owes traders. Floored at 0. */
export const lpNav = (reserveValue: bigint, book: Book, mids: bigint[], p: PerpParams) => subFloor(reserveValue, traderLiability(book, mids, p));

/** The largest position value a new trader could open now, ignoring their own balance (display). */
export function availableToOpen(market: number, isLong: boolean, side: PoolSide, quotes: MarketQuote[], p: PerpParams): bigint {
  const m = p.markets[market]!;
  const oi = side.book[market]!;
  const t = bookTotals(side.book, p);
  const headroom = subFloor(side.limits.openCapQuote, t.collateral + t.lockedQuote);
  const cap = subFloor(m.maxSideValueQuote, isLong ? oi.longEntryValue : oi.shortEntryValue);
  // Each dollar of value also brings at least 1/leverage of collateral, which uses headroom too.
  if (isBaseBacked({ market, isLong }, p)) {
    return min(cap, min(valueDown(subFloor(side.limits.holdBase, t.lockedBase), quotes[market]!.ask), (headroom * m.maxLeverageX100) / LEVERAGE_SCALE));
  }
  return min(cap, (headroom * PROFIT_SCALE * m.maxLeverageX100) / (p.maxProfitX100 * m.maxLeverageX100 + PROFIT_SCALE * LEVERAGE_SCALE));
}

export interface OpenPreview {
  ok: boolean;
  refusal?: OpenRefusal;
  size: bigint;
  entryPrice: bigint;
  value: bigint;
  fee: bigint;
  liquidationPrice: bigint;
  /** Borrow fee per hour at the utilization after this open, rounded up. */
  borrowPerHour: bigint;
  /** Half the ask–bid gap, in bps of the mid. */
  spreadBps: bigint;
  /** Profit is paid in SOL and isn't capped; otherwise USDC, capped at `maxProfit`. */
  paidInBase: boolean;
  maxProfit: bigint | null;
}

/** The order panel's preview: collateral × leverage at the fill price gives the size. Runs the circuit's checks. */
export function previewOpen(
  args: { market: number; isLong: boolean; collateral: bigint; leverageX100: bigint; quotes: MarketQuote[]; idx: BorrowIndexes; custodyQuote: bigint; side: PoolSide },
  p: PerpParams,
): OpenPreview {
  const { market, isLong, collateral, quotes, idx, custodyQuote, side } = args;
  const q = quotes[market]!;
  const price = openFillPrice(isLong, q);
  const size = price === 0n ? 0n : (((collateral * args.leverageX100) / LEVERAGE_SCALE) * SIZE_SCALE) / price;
  const r = openPosition(NO_POSITION, side, { market, isLong, size, collateral, quotes, idx, custodyQuote, isDelegate: false }, p);
  const pos: Position = { market, isLong, size, entryPrice: price, collateral, borrowIndexAtOpen: borrowIndexFor({ market, isLong }, idx, p) };
  const value = entryValue(pos);
  const paidInBase = isBaseBacked(pos, p);
  const t = bookTotals(side.book, p);
  const after = poolUtilization(
    { quote: side.reserves.quote + collateral, base: side.reserves.base },
    { collateral: t.collateral + collateral, lockedQuote: t.lockedQuote + (paidInBase ? 0n : maxProfitOn(value, p)), lockedBase: t.lockedBase + (paidInBase ? size : 0n) },
  );
  const mid = (q.ask + q.bid) / 2n;
  return {
    ok: r.ok,
    refusal: r.refusal,
    size,
    entryPrice: price,
    value,
    fee: feeOn(value, p.openCloseFeeBps),
    liquidationPrice: liquidationPrice(pos, idx, p),
    borrowPerHour: ceilDiv(value * advanceBorrowIndex(0n, SECONDS_PER_HOUR, paidInBase ? after.base : after.quote, p), BORROW_INDEX_SCALE),
    spreadBps: mid === 0n ? 0n : ((q.ask - q.bid) * BPS) / (2n * mid),
    paidInBase,
    maxProfit: paidInBase ? null : maxProfitOn(value, p),
  };
}

/** What an exit-mode close pays: `closePosition` with both sides of the quote at the frozen mid. */
export function exitPayout(pos: Position, mids: bigint[], idx: BorrowIndexes, p: PerpParams): Payout {
  if (pos.size === 0n) return { quote: 0n, base: 0n };
  const mid = mids[pos.market]!;
  const charges = feeOn(valueDown(pos.size, mid), p.openCloseFeeBps) + borrowFee(pos, idx, p);
  return splitPayout(pos.collateral, pnlAt(pos, mid, p), charges, isBaseBacked(pos, p), mid);
}

/** `traderLiability` split by the asset it is paid in: what exit mode keeps back from LP redemptions. */
export function exitOwed(book: Book, mids: bigint[], p: PerpParams): Payout {
  let quote = 0n;
  let base = 0n;
  book.forEach((oi, i) => {
    const long = valueDown(oi.longSize, mids[i]!) - oi.longEntryValue;
    if (p.markets[i]!.baseBacked) {
      quote += max(oi.longCollateral + min(long, 0n), 0n);
      if (long > 0n) base += ceilDiv(long * SIZE_SCALE, mids[i]!);
    } else quote += max(oi.longCollateral + min(long, maxProfitOn(oi.longEntryValue, p)), 0n);
    const short = oi.shortEntryValue - valueUp(oi.shortSize, mids[i]!);
    quote += max(oi.shortCollateral + min(short, maxProfitOn(oi.shortEntryValue, p)), 0n);
  });
  return { quote, base };
}

/** SHA3-256(market ‖ is_long ‖ size ‖ entry ‖ collateral ‖ borrow index ‖ salt), 50 bytes: what exit mode opens. */
export function positionCommitment(pos: Position, salt: bigint): Uint8Array {
  const msg = new Uint8Array(50);
  const v = new DataView(msg.buffer);
  msg[0] = pos.market;
  msg[1] = pos.isLong ? 1 : 0;
  [pos.size, pos.entryPrice, pos.collateral, pos.borrowIndexAtOpen].forEach((n, i) => v.setBigUint64(2 + 8 * i, n, true));
  v.setBigUint64(34, salt & U64_MAX, true);
  v.setBigUint64(42, salt >> 64n, true);
  return sha3_256(msg);
}
