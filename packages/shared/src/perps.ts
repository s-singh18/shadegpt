// Perps math for shade_pool v3: SOL-PERP margined in USDC, isolated, one position per ledger, against
// the pool's reserve (plan: ~/.claude/plans/leverage-first-…, ROADMAP "Private leverage v1").
//
// This file is the spec. The v3 circuits (solana/pool/encrypted-ixs) and the program mirror it
// line for line, and golden tests hold them together. The browser preview, the liquidation keeper
// and the tests all call these functions, so a change here is a change to the protocol.
//
// Units, as in the rest of the pool:
//   - prices: quote base units per whole base token (USDC micro-units per SOL)
//   - sizes: base base units (lamports); `baseScale` = 10^base_decimals
//   - values, collateral, fees: quote base units
//   - borrow index: cumulative fraction of value owed, × BORROW_INDEX_SCALE
//
// Every rounding favours the pool: what a trader pays rounds up, what a trader receives rounds down.
// Over-limit orders are refused, never reduced (CLAUDE.md rule 2).

export const BPS = 10_000n;
export const LEVERAGE_SCALE = 100n;
export const PROFIT_SCALE = 100n;
export const BORROW_INDEX_SCALE = 1_000_000_000n;
export const SECONDS_PER_HOUR = 3_600n;
export const U64_MAX = (1n << 64n) - 1n;

export interface PerpParams {
  /** Max position value ÷ collateral, × 100. 300 = 3x. */
  maxLeverageX100: bigint;
  /** Charged on the position's value at open and again at close. */
  openCloseFeeBps: bigint;
  /** Liquidatable when equity < this share of the position's value at the mark. */
  maintMarginBps: bigint;
  /** Taken from a liquidated position's remaining equity, to the reserve. */
  liqFeeBps: bigint;
  /** Opens are refused once locked USDC would pass this share of the reserve's USDC. */
  maxUtilizationBps: bigint;
  /** Hourly borrow rate at zero utilization, and its slope per 100% utilization, both in bps. */
  borrowBaseBpsPerHour: bigint;
  borrowSlopeBpsPerHour: bigint;
  /** Max profit per position as a share of its value at open, × 100. 100 = +100%. Locked from the reserve. */
  maxProfitX100: bigint;
  /** Flat keeper reward per liquidation, from the reserve. Flat so it never reveals a position's size. */
  liqKeeperFeeQuote: bigint;
}

/** Starting point for devnet (plan, open questions). Tuned during M0/M1. */
export const DEVNET_PERP_PARAMS: PerpParams = {
  maxLeverageX100: 300n,
  openCloseFeeBps: 6n,
  maintMarginBps: 500n,
  liqFeeBps: 50n,
  maxUtilizationBps: 8_000n,
  borrowBaseBpsPerHour: 0n,
  borrowSlopeBpsPerHour: 1n, // 0.01%/h at 100% utilization ≈ 88% a year
  maxProfitX100: 100n,
  liqKeeperFeeQuote: 100_000n, // 0.10 USDC
};

/** The program's `PerpParams::check`, so a bad pool is refused before a wallet is asked to sign. */
export function checkPerpParams(p: PerpParams): string | null {
  if (p.maxLeverageX100 < LEVERAGE_SCALE) return "max leverage must be at least 1x";
  if (p.maxLeverageX100 > 10n * LEVERAGE_SCALE) return "max leverage must be at most 10x";
  if (p.openCloseFeeBps >= BPS || p.liqFeeBps >= BPS) return "fees must be under 100%";
  // A position opened at max leverage must not be liquidatable on the spot: its equity share at open
  // is 1/leverage, less the open fee.
  const equityAtOpenBps = (BPS * LEVERAGE_SCALE) / p.maxLeverageX100 - p.openCloseFeeBps;
  if (p.maintMarginBps <= 0n || p.maintMarginBps >= equityAtOpenBps) return "maintenance margin must be positive and below the equity of a max-leverage position";
  if (p.maxUtilizationBps <= 0n || p.maxUtilizationBps > BPS) return "max utilization must be in (0, 100%]";
  if (p.maxProfitX100 <= 0n) return "max profit must be positive";
  if (p.borrowBaseBpsPerHour + p.borrowSlopeBpsPerHour >= BPS) return "borrow rate must be under 100% an hour";
  return null;
}

export interface Position {
  isLong: boolean;
  /** Base units. 0 means no position. */
  sizeBase: bigint;
  /** Fill price at open. */
  entryPrice: bigint;
  collateralQuote: bigint;
  /** The pool's borrow index when the position opened. */
  borrowIndexAtOpen: bigint;
}

export const NO_POSITION: Position = { isLong: false, sizeBase: 0n, entryPrice: 0n, collateralQuote: 0n, borrowIndexAtOpen: 0n };

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Value of `size` at `price`, rounded down. */
export const valueDown = (size: bigint, price: bigint, baseScale: bigint) => (size * price) / baseScale;
/** Value of `size` at `price`, rounded up. */
export const valueUp = (size: bigint, price: bigint, baseScale: bigint) => ceilDiv(size * price, baseScale);
/** A fee on `value`, rounded up. */
export const feeOn = (value: bigint, bps: bigint) => ceilDiv(value * bps, BPS);

/** The position's value at open: what leverage, fees, borrow and the profit cap are measured on. */
export const entryValue = (pos: Position, baseScale: bigint) => valueDown(pos.sizeBase, pos.entryPrice, baseScale);

/** USDC locked from the reserve while the position is open: its max profit. */
export const lockedFor = (value: bigint, p: Pick<PerpParams, "maxProfitX100">) => (value * p.maxProfitX100) / PROFIT_SCALE;

/** Long fills at the pool's ask, short at its bid (the pool's spread, fee and confidence included). */
export const openFillPrice = (isLong: boolean, ask: bigint, bid: bigint) => (isLong ? ask : bid);
/** Closing a long sells at the bid; closing a short buys back at the ask. */
export const closeFillPrice = (isLong: boolean, ask: bigint, bid: bigint) => (isLong ? bid : ask);

/**
 * Signed PnL at `price`, before fees, capped at the locked max profit. The trader's side of each
 * value rounds against them: a long's exit value rounds down, a short's buy-back rounds up.
 */
export function pnlAt(pos: Pick<Position, "isLong" | "sizeBase" | "entryPrice">, price: bigint, baseScale: bigint, p: Pick<PerpParams, "maxProfitX100">): bigint {
  const entry = valueDown(pos.sizeBase, pos.entryPrice, baseScale);
  const raw = pos.isLong ? valueDown(pos.sizeBase, price, baseScale) - entry : entry - valueUp(pos.sizeBase, price, baseScale);
  const cap = lockedFor(entry, p);
  return raw > cap ? cap : raw;
}

/** Borrow fee owed since open, rounded up. */
export function borrowFee(pos: Pick<Position, "sizeBase" | "entryPrice" | "borrowIndexAtOpen">, borrowIndexNow: bigint, baseScale: bigint): bigint {
  const delta = borrowIndexNow > pos.borrowIndexAtOpen ? borrowIndexNow - pos.borrowIndexAtOpen : 0n;
  return ceilDiv(valueDown(pos.sizeBase, pos.entryPrice, baseScale) * delta, BORROW_INDEX_SCALE);
}

/** Collateral + PnL − borrow fee at `price`. Negative means bad debt if closed now. */
export function equityAt(pos: Position, price: bigint, borrowIndexNow: bigint, baseScale: bigint, p: Pick<PerpParams, "maxProfitX100">): bigint {
  return pos.collateralQuote + pnlAt(pos, price, baseScale, p) - borrowFee(pos, borrowIndexNow, baseScale);
}

/** The liquidation rule, checked at the oracle mid: equity below the maintenance share of the value at the mark. */
export function isLiquidatable(pos: Position, mid: bigint, borrowIndexNow: bigint, baseScale: bigint, p: Pick<PerpParams, "maintMarginBps" | "maxProfitX100">): boolean {
  if (pos.sizeBase === 0n) return false;
  const markValue = valueDown(pos.sizeBase, mid, baseScale);
  return equityAt(pos, mid, borrowIndexNow, baseScale, p) * BPS < markValue * p.maintMarginBps;
}

/**
 * The mid at which the position becomes liquidatable, ignoring rounding and the profit cap (a
 * preview, not the rule; `isLiquidatable` is the rule). 0 when it can't be liquidated by price
 * alone (a long whose collateral and fees already cover its whole value).
 *   long:  c + s·P − v − b = m·s·P  →  P = (v − c + b) / (s·(1 − m))
 *   short: c + v − s·P − b = m·s·P  →  P = (c + v − b) / (s·(1 + m))
 */
export function liquidationPrice(pos: Position, borrowIndexNow: bigint, baseScale: bigint, p: Pick<PerpParams, "maintMarginBps">): bigint {
  if (pos.sizeBase === 0n) return 0n;
  const v = valueDown(pos.sizeBase, pos.entryPrice, baseScale);
  const b = borrowFee(pos, borrowIndexNow, baseScale);
  if (pos.isLong) {
    const num = v - pos.collateralQuote + b;
    if (num <= 0n) return 0n;
    return ceilDiv(num * baseScale * BPS, pos.sizeBase * (BPS - p.maintMarginBps));
  }
  const num = pos.collateralQuote + v - b;
  if (num <= 0n) return 0n;
  return (num * baseScale * BPS) / (pos.sizeBase * (BPS + p.maintMarginBps));
}

/** Aggregate open interest: the pool's persistent `Enc<Mxe, OpenInterest>`, revealed at each settle. */
export interface OpenInterest {
  longSize: bigint;
  longEntryValue: bigint;
  longCollateral: bigint;
  shortSize: bigint;
  shortEntryValue: bigint;
  shortCollateral: bigint;
}

export const EMPTY_OI: OpenInterest = { longSize: 0n, longEntryValue: 0n, longCollateral: 0n, shortSize: 0n, shortEntryValue: 0n, shortCollateral: 0n };

/**
 * USDC locked from the reserve for every open position's max profit, derived from the entry values
 * rather than stored (one ciphertext fewer per perp op). Rounds the sum once, so it is at least the
 * sum of each position's own cap: conservative for the pool.
 */
export const lockedTotal = (oi: Pick<OpenInterest, "longEntryValue" | "shortEntryValue">, p: Pick<PerpParams, "maxProfitX100">) =>
  lockedFor(oi.longEntryValue + oi.shortEntryValue, p);

export interface OpenInput {
  isLong: boolean;
  sizeBase: bigint;
  collateralQuote: bigint;
  /** The pool's quote at queue time. */
  ask: bigint;
  bid: bigint;
  borrowIndex: bigint;
  /** Custody USDC available to the ledger. */
  custodyQuote: bigint;
  /** Reserve USDC at queue time, for the utilization check. */
  reserveQuote: bigint;
  /** The caller is the delegate (refused in v1: humans first). */
  isDelegate: boolean;
}

export type OpenRefusal = "delegate" | "has-position" | "empty" | "leverage" | "balance" | "utilization" | "overflow";

export interface OpenResult {
  ok: boolean;
  refusal?: OpenRefusal;
  position: Position;
  fee: bigint;
  /** Custody USDC debited: collateral + fee. */
  debit: bigint;
  /** USDC into the reserve this epoch (collateral + fee: the reserve holds the collateral while open). */
  reserveIn: bigint;
  oi: OpenInterest;
}

/** `perp_v3` open: refused, with nothing changed, unless every check passes. */
export function openPosition(current: Position, oi: OpenInterest, input: OpenInput, baseScale: bigint, p: PerpParams): OpenResult {
  const refuse = (refusal: OpenRefusal): OpenResult => ({ ok: false, refusal, position: current, fee: 0n, debit: 0n, reserveIn: 0n, oi });
  if (input.isDelegate) return refuse("delegate");
  if (current.sizeBase !== 0n) return refuse("has-position");
  if (input.sizeBase === 0n || input.collateralQuote === 0n) return refuse("empty");
  const price = openFillPrice(input.isLong, input.ask, input.bid);
  const value = valueDown(input.sizeBase, price, baseScale);
  if (value === 0n) return refuse("empty");
  // value / collateral ≤ max_leverage / 100
  if (value * LEVERAGE_SCALE > input.collateralQuote * p.maxLeverageX100) return refuse("leverage");
  const fee = feeOn(value, p.openCloseFeeBps);
  const debit = input.collateralQuote + fee;
  if (debit > input.custodyQuote) return refuse("balance");
  const next: OpenInterest = input.isLong
    ? { ...oi, longSize: oi.longSize + input.sizeBase, longEntryValue: oi.longEntryValue + value, longCollateral: oi.longCollateral + input.collateralQuote }
    : { ...oi, shortSize: oi.shortSize + input.sizeBase, shortEntryValue: oi.shortEntryValue + value, shortCollateral: oi.shortCollateral + input.collateralQuote };
  if (lockedTotal(next, p) * BPS > input.reserveQuote * p.maxUtilizationBps) return refuse("utilization");
  if (Object.values(next).some((x) => x > U64_MAX)) return refuse("overflow");
  const position: Position = { isLong: input.isLong, sizeBase: input.sizeBase, entryPrice: price, collateralQuote: input.collateralQuote, borrowIndexAtOpen: input.borrowIndex };
  return { ok: true, position, fee, debit, reserveIn: debit, oi: next };
}

/** Remove a position from the aggregate (close or liquidation). */
export function removeFromOi(oi: OpenInterest, pos: Position, baseScale: bigint): OpenInterest {
  const value = entryValue(pos, baseScale);
  const sub = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  return pos.isLong
    ? { ...oi, longSize: sub(oi.longSize, pos.sizeBase), longEntryValue: sub(oi.longEntryValue, value), longCollateral: sub(oi.longCollateral, pos.collateralQuote) }
    : { ...oi, shortSize: sub(oi.shortSize, pos.sizeBase), shortEntryValue: sub(oi.shortEntryValue, value), shortCollateral: sub(oi.shortCollateral, pos.collateralQuote) };
}

export interface CloseResult {
  ok: boolean;
  /** USDC credited to custody (out of the reserve). */
  payout: bigint;
  pnl: bigint;
  fee: bigint;
  borrow: bigint;
  oi: OpenInterest;
}

/** `perp_v3` close, at the closing side of the pool's quote. The payout is floored at 0. */
export function closePosition(pos: Position, oi: OpenInterest, ask: bigint, bid: bigint, borrowIndexNow: bigint, baseScale: bigint, p: PerpParams): CloseResult {
  if (pos.sizeBase === 0n) return { ok: false, payout: 0n, pnl: 0n, fee: 0n, borrow: 0n, oi };
  const price = closeFillPrice(pos.isLong, ask, bid);
  const pnl = pnlAt(pos, price, baseScale, p);
  const fee = feeOn(valueDown(pos.sizeBase, price, baseScale), p.openCloseFeeBps);
  const borrow = borrowFee(pos, borrowIndexNow, baseScale);
  const net = pos.collateralQuote + pnl - fee - borrow;
  return { ok: true, payout: net > 0n ? net : 0n, pnl, fee, borrow, oi: removeFromOi(oi, pos, baseScale) };
}

/** `perp_v3` add collateral: moves custody USDC into the position (and the reserve). */
export function addCollateral(pos: Position, oi: OpenInterest, amount: bigint, custodyQuote: bigint): { ok: boolean; position: Position; oi: OpenInterest } {
  if (pos.sizeBase === 0n || amount === 0n || amount > custodyQuote) return { ok: false, position: pos, oi };
  const position = { ...pos, collateralQuote: pos.collateralQuote + amount };
  const next = pos.isLong ? { ...oi, longCollateral: oi.longCollateral + amount } : { ...oi, shortCollateral: oi.shortCollateral + amount };
  return { ok: true, position, oi: next };
}

export interface LiquidationResult {
  liquidated: boolean;
  /** Remaining equity less the liquidation fee, back to the owner's custody. */
  refund: bigint;
  oi: OpenInterest;
}

/** `liquidate_v3` at the oracle mid. A healthy position is left exactly as it was. */
export function liquidate(pos: Position, oi: OpenInterest, mid: bigint, borrowIndexNow: bigint, baseScale: bigint, p: PerpParams): LiquidationResult {
  if (!isLiquidatable(pos, mid, borrowIndexNow, baseScale, p)) return { liquidated: false, refund: 0n, oi };
  const equity = equityAt(pos, mid, borrowIndexNow, baseScale, p);
  const left = equity - feeOn(valueDown(pos.sizeBase, mid, baseScale), p.liqFeeBps);
  return { liquidated: true, refund: left > 0n ? left : 0n, oi: removeFromOi(oi, pos, baseScale) };
}

/** Utilization in bps: locked ÷ reserve USDC. */
export function utilizationBps(locked: bigint, reserveQuote: bigint): bigint {
  if (reserveQuote === 0n) return locked === 0n ? 0n : BPS;
  const u = (locked * BPS) / reserveQuote;
  return u > BPS ? BPS : u;
}

/** Hourly borrow rate in bps at `utilization`. */
export const borrowRateBpsPerHour = (utilBps: bigint, p: Pick<PerpParams, "borrowBaseBpsPerHour" | "borrowSlopeBpsPerHour">) =>
  p.borrowBaseBpsPerHour + (p.borrowSlopeBpsPerHour * utilBps) / BPS;

/** The settle callback's index step over `elapsedSecs` at the utilization just revealed. */
export function advanceBorrowIndex(index: bigint, elapsedSecs: bigint, utilBps: bigint, p: Pick<PerpParams, "borrowBaseBpsPerHour" | "borrowSlopeBpsPerHour">): bigint {
  if (elapsedSecs <= 0n) return index;
  return index + (borrowRateBpsPerHour(utilBps, p) * elapsedSecs * BORROW_INDEX_SCALE) / (BPS * SECONDS_PER_HOUR);
}

/**
 * What the reserve owes traders at the mid, from the revealed aggregate: each side's collateral plus
 * its PnL, floored at 0 per side (a side can't owe less than nothing) and capped at its collateral
 * plus all locked USDC. Borrow fees not yet paid are left out, so the LP's NAV is conservative.
 */
export function traderLiability(oi: OpenInterest, mid: bigint, baseScale: bigint, p: Pick<PerpParams, "maxProfitX100">): bigint {
  const locked = lockedTotal(oi, p);
  const longPnl = valueDown(oi.longSize, mid, baseScale) - oi.longEntryValue;
  const shortPnl = oi.shortEntryValue - valueUp(oi.shortSize, mid, baseScale);
  const side = (collateral: bigint, pnl: bigint) => {
    const owed = collateral + pnl;
    if (owed <= 0n) return 0n;
    const cap = collateral + locked;
    return owed > cap ? cap : owed;
  };
  return side(oi.longCollateral, longPnl) + side(oi.shortCollateral, shortPnl);
}

/** The LP's NAV: the reserve at the mid less what it owes traders. Floored at 0. */
export function lpNav(reserveValue: bigint, oi: OpenInterest, mid: bigint, baseScale: bigint, p: Pick<PerpParams, "maxProfitX100">): bigint {
  const nav = reserveValue - traderLiability(oi, mid, baseScale, p);
  return nav > 0n ? nav : 0n;
}

/** USDC the reserve can still lock for new positions. */
export function availableLiquidity(reserveQuote: bigint, locked: bigint, p: Pick<PerpParams, "maxUtilizationBps">): bigint {
  const cap = (reserveQuote * p.maxUtilizationBps) / BPS;
  return cap > locked ? cap - locked : 0n;
}

export interface OpenPreview {
  ok: boolean;
  refusal?: OpenRefusal;
  sizeBase: bigint;
  entryPrice: bigint;
  value: bigint;
  fee: bigint;
  liquidationPrice: bigint;
  /** Borrow fee per hour at the current utilization. */
  borrowPerHour: bigint;
  /** Half the ask–bid gap, in bps of the mid: what the oracle fill costs versus the mid. */
  spreadBps: bigint;
}

/**
 * The order panel's preview: collateral × leverage at the fill price gives the size. `leverageX100`
 * between 100 and `maxLeverageX100`. Runs the same checks as the circuit.
 */
export function previewOpen(
  args: { isLong: boolean; collateralQuote: bigint; leverageX100: bigint; ask: bigint; bid: bigint; borrowIndex: bigint; custodyQuote: bigint; reserveQuote: bigint; oi: OpenInterest },
  baseScale: bigint,
  p: PerpParams,
): OpenPreview {
  const price = openFillPrice(args.isLong, args.ask, args.bid);
  const mid = (args.ask + args.bid) / 2n;
  const spreadBps = mid === 0n ? 0n : ((args.ask - args.bid) * BPS) / (2n * mid);
  const targetValue = (args.collateralQuote * args.leverageX100) / LEVERAGE_SCALE;
  const sizeBase = price === 0n ? 0n : (targetValue * baseScale) / price;
  const r = openPosition(
    NO_POSITION,
    args.oi,
    { isLong: args.isLong, sizeBase, collateralQuote: args.collateralQuote, ask: args.ask, bid: args.bid, borrowIndex: args.borrowIndex, custodyQuote: args.custodyQuote, reserveQuote: args.reserveQuote, isDelegate: false },
    baseScale,
    p,
  );
  const value = valueDown(sizeBase, price, baseScale);
  const fee = feeOn(value, p.openCloseFeeBps);
  const util = utilizationBps(lockedTotal(args.oi, p) + lockedFor(value, p), args.reserveQuote);
  const borrowPerHour = ceilDiv(value * borrowRateBpsPerHour(util, p), BPS);
  const pos = r.ok ? r.position : { isLong: args.isLong, sizeBase, entryPrice: price, collateralQuote: args.collateralQuote, borrowIndexAtOpen: args.borrowIndex };
  return {
    ok: r.ok,
    refusal: r.refusal,
    sizeBase,
    entryPrice: price,
    value,
    fee,
    liquidationPrice: liquidationPrice(pos, args.borrowIndex, baseScale, p),
    borrowPerHour,
    spreadBps,
  };
}
