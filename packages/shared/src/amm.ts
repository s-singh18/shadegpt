// Constant-product (x·y=k) curve pools inside shade_pool, full range or within a pool-wide price range: the v4 circuits `swap_amm_v4` and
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
  /**
   * The pool-wide price range, in the pool's price units (quote base units per whole base token).
   * Both 0: full range (plain x·y=k). Otherwise 0 < priceMin < priceMax, at least 1% apart and less
   * than RANGE_MAX_RATIO apart. See `rangeOffsets`.
   */
  priceMin: bigint;
  priceMax: bigint;
}

/** The program's: the shortest stall period and LP exit delay a new pool may have, about a day. */
export const MIN_STALL_SLOTS = 216_000n;

/** Devnet defaults: about a 1-minute epoch, 10% of the reserve per side per epoch, a 1-day lock. */
export const DEVNET_AMM_PARAMS: AmmParams = {
  feeBps: 30n,
  epochSlots: 150n,
  stallSlots: MIN_STALL_SLOTS,
  lpExitDelaySlots: MIN_STALL_SLOTS,
  maxFlowBps: 1_000n,
  creatorLockSecs: 86_400n,
  priceMin: 0n,
  priceMax: 0n,
};

/** The program's `AmmParams::check`, so a bad pool is refused before a wallet is asked to sign. */
export function checkAmmParams(p: AmmParams): string | null {
  if (!AMM_FEE_TIERS_BPS.includes(p.feeBps as (typeof AMM_FEE_TIERS_BPS)[number])) return `the fee must be one of ${AMM_FEE_TIERS_BPS.join(", ")} bps`;
  if (p.epochSlots <= 0n) return "the epoch must be positive";
  if (p.stallSlots < MIN_STALL_SLOTS) return `the stall period must be at least ${MIN_STALL_SLOTS} slots, about a day`;
  if (p.lpExitDelaySlots < p.stallSlots) return "the exit delay must be at least the stall period";
  if (p.maxFlowBps <= 0n || p.maxFlowBps > MAX_FLOW_BPS_LIMIT) return `the flow cap must be between 1 and ${MAX_FLOW_BPS_LIMIT} bps`;
  if (p.creatorLockSecs < 0n) return "the lock can't be negative";
  return checkRange(p.priceMin, p.priceMax);
}

/** A range narrower than 1% is refused: its virtual reserves would dwarf the real ones. */
export const RANGE_MIN_WIDTH_BPS = 100n;
/** priceMax / priceMin must stay under this (2^31): the range math's fixed-point bounds. Wider is full range in all but name. */
export const RANGE_MAX_RATIO = 1n << 31n;

/** The program's range check: both zero (full range), or a valid [priceMin, priceMax]. */
export function checkRange(priceMin: bigint, priceMax: bigint): string | null {
  if (priceMin === 0n && priceMax === 0n) return null;
  if (priceMin <= 0n || priceMax <= priceMin) return "the range needs 0 < min < max";
  if (priceMax > U64_MAX) return "the range's max is too large";
  if (priceMax * BPS < priceMin * (BPS + RANGE_MIN_WIDTH_BPS)) return "the range must be at least 1% wide";
  if (priceMax >= priceMin * RANGE_MAX_RATIO) return "the range is too wide: use full range";
  return null;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

// ---- price range (Phase B) -----------------------------------------------------------------------
//
// A ranged pool is x·y=k on virtual reserves: X = x + vx, Y = y + vy, where x and y are the real
// reserves (base, quote) and the offsets are vx = L/√p_max, vy = L·√p_min (raw prices, quote units
// per base unit). The pool's price stays inside [p_min, p_max]: it reaches p_max when the real base
// runs out and p_min when the real quote does. That is the circuit's solvency check against the
// real reserves, so a swap that would cross a bound is refused. Nothing about the range is stored
// but the two bounds: L follows from the real reserves every time, so liquidity moves (pro rata
// on the real reserves) and the epoch's net flow need no extra bookkeeping.
//
// Solving (x + L/√p_max)(y + L·√p_min) = L² for vy, with g = √(p_min·p_max) and m = √(p_max/p_min) − 1:
//
//   m·vy² − (X′ + y)·vy − X′·y = 0,   X′ = x·g (the base at the range's geometric-mean price)
//   vy = (X′ + y)·(1 + √(1 + t)) / (2m),   t = 4m·X′·y / (X′ + y)²,   vx = vy / g
//
// Everything is in quote units except vx. The integer steps below keep every intermediate inside
// u128, so lib.rs `amm_offsets` mirrors them exactly; golden tests hold the two together. Offsets
// are rounded down. The error is a few parts in 10^12 of the pricing reserves, far under any fee.

const Q48 = 1n << 48n;
const Q64 = 1n << 64n;
const U128_MAX = (1n << 128n) - 1n;

const bitLength = (n: bigint) => (n === 0n ? 0 : n.toString(2).length);

/** floor(√n), for 0 ≤ n < 2^128. Newton from above, as lib.rs `isqrt_u128`. */
export function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.floor((bitLength(n) + 1) / 2));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** √(priceMax / priceMin) in Q48, rounded down. The range must have passed `checkRange`. */
export function rangeRoot(priceMin: bigint, priceMax: bigint): bigint {
  // floor(priceMax · 2^96 / priceMin) by long division, so no step passes 2^128.
  const q = priceMax / priceMin;
  const r = priceMax % priceMin;
  const d1 = (r << 64n) / priceMin;
  const r1 = (r << 64n) % priceMin;
  const d2 = (r1 << 32n) / priceMin;
  return isqrt((q << 96n) + (d1 << 32n) + d2);
}

const checked = (n: bigint) => (n > U128_MAX ? null : n);

export interface RangeOffsets {
  /** Added to the real base reserve. */
  vx: bigint;
  /** Added to the real quote reserve. */
  vy: bigint;
}

/**
 * The virtual offsets of a ranged pool (both 0 at full range). null when the reserve is empty or a
 * step would pass u128 (an absurd pool: refused, never approximated).
 */
export function rangeOffsets(reserveBase: bigint, reserveQuote: bigint, priceMin: bigint, priceMax: bigint, baseScale: bigint): RangeOffsets | null {
  if (priceMin === 0n) return { vx: 0n, vy: 0n };
  const r = rangeRoot(priceMin, priceMax);
  const m = r - Q48;
  // X′ = x · priceMin · √(max/min) / baseScale: the base valued at √(min·max), in quote units.
  // Exact floor: the remainder of the first division is carried, not dropped.
  const n = reserveBase * priceMin;
  const wr = checked((n / baseScale) * r);
  if (wr === null) return null;
  const sum = checked(wr + ((n % baseScale) * r) / baseScale);
  if (sum === null) return null;
  const xv = sum >> 48n;
  const b = xv + reserveQuote;
  if (b === 0n) return null;
  // Scale both down to 62 bits (vy is linear in them), solve, scale back.
  const shift = BigInt(Math.max(0, bitLength(b) - 62));
  const xn = xv >> shift;
  const yn = reserveQuote >> shift;
  const bn = xn + yn;
  const fx = (xn << 64n) / bn;
  const fy = (yn << 64n) / bn;
  const u = (fx * fy) >> 64n; // X′y / B² in Q64, at most ¼
  const t = (((u << 2n) >> 16n) * m) >> 32n; // 4m·X′y / B² in Q64
  const root = isqrt((Q64 + t) << 32n); // √(1 + t) in Q48
  const vyn = (bn * (Q48 + root)) / (2n * m);
  const vy = checked(vyn << shift);
  if (vy === null) return null;
  // vx = vy / g = vy · baseScale · 2^48 / (priceMin · r): multiply before each division.
  const k = checked(vy * baseScale);
  if (k === null) return null;
  const a = checked((k / priceMin) << 48n);
  if (a === null) return null;
  return { vx: a / r, vy };
}

export interface PricingReserves {
  priceBase: bigint;
  priceQuote: bigint;
}

/**
 * The reserves a swap is priced from: the real ones plus the range's offsets. null when either would
 * pass u64 (the circuit takes u64) or the reserve is empty; swaps are then refused.
 */
export function pricingReserves(reserveBase: bigint, reserveQuote: bigint, priceMin: bigint, priceMax: bigint, baseScale: bigint): PricingReserves | null {
  const o = rangeOffsets(reserveBase, reserveQuote, priceMin, priceMax, baseScale);
  if (!o) return null;
  const priceBase = reserveBase + o.vx;
  const priceQuote = reserveQuote + o.vy;
  if (priceBase === 0n || priceQuote === 0n || priceBase > U64_MAX || priceQuote > U64_MAX) return null;
  return { priceBase, priceQuote };
}

/** A curve pool's spot price from its real reserves and range, held inside the range (lib.rs `amm_spot`). */
export function curveSpotPrice(reserveBase: bigint, reserveQuote: bigint, priceMin: bigint, priceMax: bigint, baseScale: bigint): bigint | null {
  const p = pricingReserves(reserveBase, reserveQuote, priceMin, priceMax, baseScale);
  if (!p) return null;
  const spot = spotPrice(p.priceQuote, p.priceBase, baseScale);
  if (priceMin === 0n) return spot;
  return spot < priceMin ? priceMin : spot > priceMax ? priceMax : spot;
}

// ---- creation ------------------------------------------------------------------------------------

export interface InitResult {
  /** Every share minted: one per quote base unit of value at the initial price (2 × quote at full range). */
  totalShares: bigint;
  /** The creator's part: total minus MIN_LOCKED_SHARES. */
  creatorShares: bigint;
}

/**
 * `init_amm_pool`'s mint: quote plus the base at the opening price, read from the pricing reserves
 * (for a full-range pool those are the real ones, so it is exactly 2 × quote). Refused (null) when
 * either side is zero or the pool would be all lock.
 */
export function initShares(baseAmount: bigint, quoteAmount: bigint, pricing?: PricingReserves): InitResult | null {
  if (baseAmount <= 0n || quoteAmount <= 0n) return null;
  const pb = pricing?.priceBase ?? baseAmount;
  const pq = pricing?.priceQuote ?? quoteAmount;
  const totalShares = quoteAmount + (baseAmount * pq) / pb;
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
  /** Epoch-start reserves the price is read from: `pricingReserves` (the real ones at full range). */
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
