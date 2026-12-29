// Constant-product (x·y=k) curve pools inside shade_pool: the v4 circuits `swap_amm_v4` and
// `provide_amm_v4` (solana/pool/encrypted-ixs) and the program's `init_amm_pool` mirror this file
// line for line, with the same rounding, and golden tests hold them together. The app's quotes call
// these functions, so a change here is a change to the protocol. Design: docs/dex-pool-creation.md.
//
// Why a curve fits an encrypted pool: fills inside an epoch are computed in MPC against the
// reserves as they stood at the epoch's start; the curve itself moves only at settle, by the
// epoch's net flow, which the token transfers reveal anyway. So no single order's size leaks.
//
// The circuits may only divide by public numbers. The exact curve payout R_out·a/(R_in + P + a)
// divides by a hidden amount, so swaps are priced with its second-order expansion instead:
//
//   g(q)   = R_out·(q/R_in − q²/R_in²)          cumulative payout for q paid in this epoch
//   out    = g(P + a) − g(P) = R_out·a/R_in − R_out·(a·(2P + a)/R_in)/R_in
//
// where P is what the epoch's earlier orders on the same side paid in and a is this order after
// the fee. g′(q) = R_out(1 − 2u)/R_in ≤ R_out/(R_in(1 + u)²), the exact curve's marginal price, for
// every u = q/R_in ≥ 0, so every fill is at most what the exact curve pays: the pool is never
// undercharged. The cost is a worse fill late in a busy epoch: at u = 10% of the reserve the
// marginal price is 1 − 2u = 0.80 against the exact 1/(1 + u)² = 0.83, about 3% under. g′ stays
// positive only while u < ½, hence the per-epoch flow cap (MAX_FLOW_BPS_LIMIT).
//
// Units are base units of each mint. Every rounding favours the pool. Over-limit orders are
// refused, never reduced (CLAUDE.md rule 2).

export const BPS = 10_000n;
export const U64_MAX = (1n << 64n) - 1n;

/** Shares locked forever at creation: never removable, so a pool can't be emptied to zero shares. */
export const MIN_LOCKED_SHARES = 1_000n;
/** Fee tiers a pool may be created with, in bps. Each pair has at most one pool per tier. */
export const AMM_FEE_TIERS_BPS = [5n, 30n, 100n] as const;
/** The per-epoch flow cap may not exceed this share of the reserve (the expansion needs u < ½). */
export const MAX_FLOW_BPS_LIMIT = 2_500n;
/** Seeds of a curve pool's PDA and its side account. */
export const AMM_POOL_SEED = "amm_v1";
export const AMM_CONFIG_SEED = "amm";

export interface AmmParams {
  feeBps: bigint;
  /** Settle is allowed once an epoch is this many slots old (about 150 = 1 minute). */
  epochSlots: bigint;
  /** How long a request may go unserved before anyone can enter exit mode. */
  stallSlots: bigint;
  /** In exit mode, how long owners have before the creator may take its liquidity back. */
  lpExitDelaySlots: bigint;
  /** Per epoch and per direction, the most that may be paid in, in bps of the reserve paid into. */
  maxFlowBps: bigint;
  /** The creator's own liquidity can't be removed for this long after creation. */
  creatorLockSecs: bigint;
}

/** Devnet defaults: about a 1-minute epoch, 10% of the reserve per side per epoch, a 1-day lock. */
export const DEVNET_AMM_PARAMS: AmmParams = {
  feeBps: 30n,
  epochSlots: 150n,
  stallSlots: 216_000n, // ~1 day
  lpExitDelaySlots: 216_000n,
  maxFlowBps: 1_000n,
  creatorLockSecs: 86_400n,
};

/** The program's `AmmParams::check`, so a bad pool is refused before a wallet is asked to sign. */
export function checkAmmParams(p: AmmParams): string | null {
  if (!AMM_FEE_TIERS_BPS.includes(p.feeBps as (typeof AMM_FEE_TIERS_BPS)[number])) return `the fee must be one of ${AMM_FEE_TIERS_BPS.join(", ")} bps`;
  if (p.epochSlots <= 0n || p.stallSlots <= 0n) return "epoch and stall periods must be positive";
  if (p.lpExitDelaySlots < p.stallSlots) return "the exit delay must be at least the stall period";
  if (p.maxFlowBps <= 0n || p.maxFlowBps > MAX_FLOW_BPS_LIMIT) return `the flow cap must be between 1 and ${MAX_FLOW_BPS_LIMIT} bps`;
  if (p.creatorLockSecs < 0n) return "the lock can't be negative";
  return null;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

// ---- creation ------------------------------------------------------------------------------------

export interface InitResult {
  /** Every share minted: one per quote base unit of value at the initial price (2 × quote). */
  totalShares: bigint;
  /** The creator's part: total minus MIN_LOCKED_SHARES. */
  creatorShares: bigint;
}

/** `init_amm_pool`'s mint. Refused (null) when either side is zero or the pool would be all lock. */
export function initShares(baseAmount: bigint, quoteAmount: bigint): InitResult | null {
  if (baseAmount <= 0n || quoteAmount <= 0n) return null;
  const totalShares = 2n * quoteAmount;
  if (totalShares > U64_MAX || totalShares <= MIN_LOCKED_SHARES) return null;
  return { totalShares, creatorShares: totalShares - MIN_LOCKED_SHARES };
}

/** The pool's spot price from its reserves: quote base units per whole base token. Rounded down. */
export function spotPrice(reserveQuote: bigint, reserveBase: bigint, baseScale: bigint): bigint {
  return reserveBase === 0n ? 0n : (reserveQuote * baseScale) / reserveBase;
}

// ---- swaps ---------------------------------------------------------------------------------------

export interface SwapInput {
  /** true: pay quote, receive base. */
  buyBase: boolean;
  /** Paid in, before the fee. */
  amount: bigint;
  /** Refuse unless at least this much is received. */
  minOut: bigint;
  /** Epoch-start reserves the price is read from (Phase B passes virtual ones). */
  priceQuote: bigint;
  priceBase: bigint;
  /** This epoch's earlier gross inflow on the side this order pays into (Flow.quote_in or base_in). */
  prevIn: bigint;
  feeBps: bigint;
  maxFlowBps: bigint;
}

export type SwapRefusal = "zero_reserve" | "over_flow_cap" | "dust" | "below_min_out";

export interface SwapQuote {
  ok: boolean;
  reason: SwapRefusal | null;
  /** Received, when ok. */
  out: bigint;
  /** The amount after the fee, the part that moves the curve. */
  afterFee: bigint;
}

/**
 * `swap_amm_v4`'s fill, before the balance, cap and solvency checks the circuit shares with swap_v2.
 * A zero amount is a valid no-op (keeper dummies): ok with out = 0.
 */
export function quoteSwap(i: SwapInput): SwapQuote {
  const rIn = i.buyBase ? i.priceQuote : i.priceBase;
  const rOut = i.buyBase ? i.priceBase : i.priceQuote;
  const afterFee = (i.amount * (BPS - i.feeBps)) / BPS;
  const refuse = (reason: SwapRefusal): SwapQuote => ({ ok: false, reason, out: 0n, afterFee });
  if (rIn === 0n || rOut === 0n) return refuse("zero_reserve");
  if (i.amount === 0n) return { ok: true, reason: null, out: 0n, afterFee: 0n };
  if ((i.prevIn + i.amount) * BPS > rIn * i.maxFlowBps) return refuse("over_flow_cap");
  const first = (rOut * afterFee) / rIn;
  const t = ceilDiv(afterFee * (2n * i.prevIn + afterFee), rIn);
  const second = ceilDiv(rOut * t, rIn);
  const out = first > second ? first - second : 0n;
  if (out === 0n) return refuse("dust");
  if (out < i.minOut) return refuse("below_min_out");
  return { ok: true, reason: null, out, afterFee };
}

/** The exact x·y=k payout for `a` paid in after `prev` already was: a reference for tests and UI. */
export function exactCurveOut(rIn: bigint, rOut: bigint, prev: bigint, a: bigint): number {
  const G = (q: number) => (Number(rOut) * q) / (Number(rIn) + q);
  return G(Number(prev) + Number(a)) - G(Number(prev));
}

// ---- liquidity -----------------------------------------------------------------------------------

export interface LpInput {
  reserveQuote: bigint;
  reserveBase: bigint;
  totalShares: bigint;
}

export interface LpAdd {
  ok: boolean;
  minted: bigint;
  /** What is actually taken from custody; the rest of the offer stays there. */
  usedQuote: bigint;
  usedBase: bigint;
}

/** `provide_amm_v4`, add: mint at the pool ratio, take only what the mint needs, rounded up. */
export function lpAdd(quote: bigint, base: bigint, p: LpInput): LpAdd {
  const none = { ok: false, minted: 0n, usedQuote: 0n, usedBase: 0n };
  if (p.reserveQuote === 0n || p.reserveBase === 0n || p.totalShares === 0n) return none;
  const byQuote = (quote * p.totalShares) / p.reserveQuote;
  const byBase = (base * p.totalShares) / p.reserveBase;
  const minted = byQuote < byBase ? byQuote : byBase;
  if (minted === 0n) return none;
  return {
    ok: true,
    minted,
    usedQuote: ceilDiv(minted * p.reserveQuote, p.totalShares),
    usedBase: ceilDiv(minted * p.reserveBase, p.totalShares),
  };
}

export interface LpRemove {
  ok: boolean;
  quote: bigint;
  base: bigint;
}

/** `provide_amm_v4`, remove: burn shares for both assets pro rata, rounded down. */
export function lpRemove(shares: bigint, p: LpInput): LpRemove {
  if (shares === 0n || p.totalShares === 0n) return { ok: false, quote: 0n, base: 0n };
  const quote = (shares * p.reserveQuote) / p.totalShares;
  const base = (shares * p.reserveBase) / p.totalShares;
  return { ok: quote > 0n || base > 0n, quote, base };
}
