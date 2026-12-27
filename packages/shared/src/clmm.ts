// Concentrated-liquidity math, pure and in floating point: for the LP policy, the mock venue and the
// fine-tune data. The Orca adapter uses the SDK's exact integer math for anything it signs.
//
// Prices are human units of token B per token A. Liquidity is in human units too:
// L_human = L_raw × 10^-(decimalsA + decimalsB)/2, so amounts come out in whole tokens.
// The same formulas as findings/research/lp-backtest/harness.py, checked against it in the tests.

/** Orca's tick base: raw price = 1.0001^tick. */
const TICK_BASE = 1.0001;

export function tickToPrice(tick: number, decimalsA: number, decimalsB: number): number {
  return TICK_BASE ** tick * 10 ** (decimalsA - decimalsB);
}

/** The tick at or below a price. */
export function priceToTick(price: number, decimalsA: number, decimalsB: number): number {
  return Math.floor(Math.log(price / 10 ** (decimalsA - decimalsB)) / Math.log(TICK_BASE) + 1e-9);
}

/** Round a tick to the pool's spacing: down for a lower bound, up for an upper bound. */
export function alignTick(tick: number, spacing: number, side: "lower" | "upper"): number {
  const q = tick / spacing;
  return (side === "lower" ? Math.floor(q) : Math.ceil(q)) * spacing;
}

/** Token amounts (A, B) a position of liquidity L holds at price P in [pa, pb]. */
export function amountsForLiquidity(L: number, P: number, pa: number, pb: number): { a: number; b: number } {
  const pc = Math.min(Math.max(P, pa), pb);
  return { a: L * (1 / Math.sqrt(pc) - 1 / Math.sqrt(pb)), b: L * (Math.sqrt(pc) - Math.sqrt(pa)) };
}

/** Value in token B of a position of liquidity L at price P. */
export function positionValue(L: number, P: number, pa: number, pb: number): number {
  const { a, b } = amountsForLiquidity(L, P, pa, pb);
  return a * P + b;
}

/** The liquidity a value (in token B) buys in [pa, pb] at price P, once swapped to the right ratio. */
export function liquidityForValue(valueB: number, P: number, pa: number, pb: number): number {
  const per = positionValue(1, P, pa, pb);
  return per > 0 ? valueB / per : 0;
}

/** The share of a value that must be token A for a range at price P (0..1). */
export function shareInA(P: number, pa: number, pb: number): number {
  const { a, b } = amountsForLiquidity(1, P, pa, pb);
  const v = a * P + b;
  return v > 0 ? (a * P) / v : 0;
}

/** A range of ±w around P, as the backtests use it: [P/(1+w), P×(1+w)]. */
export function symmetricRange(P: number, widthPct: number): { lower: number; upper: number } {
  const w = widthPct / 100;
  return { lower: P / (1 + w), upper: P * (1 + w) };
}

/** Geometric half-width of a range in %: sqrt(upper/lower) - 1. ±5% opened at the price gives 5. */
export function rangeHalfWidthPct(lower: number, upper: number): number {
  return (Math.sqrt(upper / lower) - 1) * 100;
}

/** Realized daily volatility (a fraction) from a sum of squared log returns over `bars` bars. */
export function dailySigma(varianceSum: number, bars: number, barsPerDay: number): number {
  return Math.sqrt(Math.max(varianceSum, 1e-12) * (barsPerDay / Math.max(1, bars)));
}

export interface FeesOverLvrInput {
  /** Pool fee as a fraction, and the protocol's cut of it as a fraction. */
  feeRate: number;
  protocolFeeRate: number;
  /** Volume over the window, token B. */
  volumeB: number;
  /** Sum of squared log returns over the same window. */
  varianceSum: number;
  /** The pool's active liquidity (human units) and price. */
  activeLiquidity: number;
  price: number;
}

/**
 * Trailing fees against estimated arbitrage loss (LVR) for liquidity at the current price.
 * Fees per unit of value: fee × (1 - cut) × volume / (2 L √P). LVR per unit of value: σ²/8.
 * Above 1, fees out-earned the loss to arbitrage over the window.
 */
export function feesOverLvr(x: FeesOverLvrInput): number {
  const feeRate = (x.feeRate * (1 - x.protocolFeeRate) * x.volumeB) / (2 * x.activeLiquidity * Math.sqrt(x.price));
  const lvr = Math.max(x.varianceSum, 1e-14) / 8;
  return feeRate / lvr;
}

/** Estimated LVR of a position over a window, in token B: σ²/8 × the value of its liquidity priced as full range. */
export function lvrEstimate(L: number, P: number, varianceSum: number): number {
  return (varianceSum / 8) * 2 * L * Math.sqrt(P);
}
