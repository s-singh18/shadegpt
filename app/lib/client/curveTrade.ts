// Pure helpers for trading on a curve pool from the browser: units for any mint's decimals, what a
// wallet can shield, and the minimum fill a sealed order carries. No chain access here, so it's tested
// on its own (test/curveTrade.test.ts).
import { quoteSwap } from "@shade/shared/amm";

/** SOL left in the wallet for fees and computation rent when shielding SOL. */
export const SOL_FEE_RESERVE_LAMPORTS = 20_000_000n;

/** Slippage choices for a curve swap, in bps. The sealed order is refused below its minimum, never filled worse. */
export const SLIPPAGE_BPS = [50, 100, 300] as const;
export const DEFAULT_SLIPPAGE_BPS = 100;

/** Base units for a typed amount at `decimals`, rounded down; null when it isn't a positive number. */
export function parseUnits(text: string, decimals: number): bigint | null {
  const t = plainDecimal(text.trim());
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const [w = "0", f = ""] = t.split(".");
  const n = BigInt((w || "0") + (f + "0".repeat(decimals)).slice(0, decimals));
  return n > 0n ? n : null;
}

/**
 * Commas as the app prints numbers (en-US): "1,000" and "1,234.5" are thousands groups and drop out,
 * so a pasted amount keeps its size (a group never starts with 0: "0,001" is a decimal). A lone comma with no dot ("1,5") is a decimal comma. Parsing
 * reads the text as typed, rather than rewriting it on each keystroke, so "1," on the way to "1,000"
 * never turns into "1.".
 */
function plainDecimal(t: string): string {
  if (/^[1-9]\d{0,2}(,\d{3})+(\.\d*)?$/.test(t)) return t.replaceAll(",", "");
  if (/^\d*,\d*$/.test(t)) return t.replace(",", ".");
  return t;
}

/** Base units as a plain decimal string for an input (never "1e-7"). */
export function unitsText(n: bigint, decimals: number): string {
  if (decimals === 0) return n.toString();
  const s = n.toString().padStart(decimals + 1, "0");
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, "");
}

/** What a wallet can shield of one token: all of an SPL balance; native SOL less the fee reserve. */
export function shieldable(held: bigint, nativeSol: boolean): bigint {
  const n = nativeSol ? held - SOL_FEE_RESERVE_LAMPORTS : held;
  return n > 0n ? n : 0n;
}

/**
 * The minimum fill to seal into an order quoted at `out`: `slippageBps` below it, rounded down, and at
 * least 1 so a sealed order never accepts nothing. Refuses a slippage outside [0, 10000) rather than
 * clamping it (rule 2).
 */
export function minOutFor(out: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) throw new Error("slippage out of range");
  if (out <= 0n) throw new Error("nothing to fill");
  const m = (out * BigInt(10_000 - slippageBps)) / 10_000n;
  return m > 0n ? m : 1n;
}

/**
 * The other side of a two-sided add at the pool's ratio: `amount` of one token matched by
 * ceil(amount · reserveOther / reserveThis), so the offer never falls short of what the mint needs
 * (the circuit takes only what it needs and leaves the rest shielded). Null on an empty reserve.
 */
export function pairedAmount(amount: bigint, reserveThis: bigint, reserveOther: bigint): bigint | null {
  if (reserveThis <= 0n || reserveOther <= 0n || amount <= 0n) return null;
  return (amount * reserveOther + reserveThis - 1n) / reserveThis;
}

/** `pct` percent of `shares`, rounded down; refuses a percentage outside (0, 100]. */
export function sharesFraction(shares: bigint, pct: number): bigint {
  if (!Number.isInteger(pct) || pct <= 0 || pct > 100) throw new Error("percentage out of range");
  return (shares * BigInt(pct)) / 100n;
}

/**
 * The accounts `init_amm_pool` opens, by size in bytes: the pool (8 + `Pool::INIT_SPACE`), its
 * `AmmConfig`, four token accounts (custody and reserve for each side), and the pair and fee's
 * `AmmSlot` when this is its first pool. Checked against the accounts the 2026-12-30 devnet create opened.
 */
export const CREATE_ACCOUNT_BYTES = { pool: 1202, config: 91, token: 165, slot: 115 } as const;
export type CreateRent = Record<keyof typeof CREATE_ACCOUNT_BYTES, bigint>;

/** Lamports of rent a new pool pays, from the chain's rent for each account size; a replacement reuses the slot. */
export function createRentLamports(rent: CreateRent, newSlot: boolean): bigint {
  return rent.pool + rent.config + 4n * rent.token + (newSlot ? rent.slot : 0n);
}

/**
 * Why the wallet can't fund a new pool, or null: each side comes from the wallet (native SOL for
 * wrapped SOL, which the create wraps), and native SOL also pays the rent and keeps the fee reserve.
 */
export function createShortfall(p: {
  baseMint: string;
  quoteMint: string;
  baseAmount: bigint;
  quoteAmount: bigint;
  held: { base: bigint; quote: bigint; sol: bigint };
  wsolMint: string;
  /** Rent for the new accounts (`createRentLamports`). */
  rent: bigint;
}): { token: "base" | "quote" } | { token: "sol"; needed: bigint } | null {
  if (p.baseMint !== p.wsolMint && p.held.base < p.baseAmount) return { token: "base" };
  if (p.quoteMint !== p.wsolMint && p.held.quote < p.quoteAmount) return { token: "quote" };
  const needed =
    (p.baseMint === p.wsolMint ? p.baseAmount : 0n) + (p.quoteMint === p.wsolMint ? p.quoteAmount : 0n) + p.rent + SOL_FEE_RESERVE_LAMPORTS;
  return p.held.sol < needed ? { token: "sol", needed } : null;
}

/** An opening price this far from the market (in %) gets a warning on the create form. */
export const MARKET_GAP_WARN_PCT = 5;
/** A market price older than this isn't used for the warning. */
export const MARKET_MAX_AGE_SECS = 3_600;

/**
 * How far a new pool's opening price (quote per whole base token) sits from the market, for the one
 * pair the app has a market price for: SOL and USDC, either way round, against Pyth SOL/USD (taking
 * USDC as a dollar). Null for any other pair, or with no fresh market price.
 */
export function openingPriceGap(p: {
  baseMint: string;
  quoteMint: string;
  price: number;
  solUsd: { price: number; publishTime: number } | null;
  now: number;
  wsolMint: string;
  usdcMint: string;
}): { market: number; gapPct: number } | null {
  const s = p.solUsd;
  if (!s || !(s.price > 0) || !(p.price > 0) || p.now - s.publishTime > MARKET_MAX_AGE_SECS) return null;
  const market =
    p.baseMint === p.wsolMint && p.quoteMint === p.usdcMint ? s.price : p.baseMint === p.usdcMint && p.quoteMint === p.wsolMint ? 1 / s.price : null;
  return market === null ? null : { market, gapPct: (p.price / market - 1) * 100 };
}

/** A swap as sent, kept so a refusal can be explained afterwards. */
export interface SentSwap {
  buyBase: boolean;
  amount: bigint;
  minOut: bigint;
  /** The pool's pricing reserves when it was sent (amm.ts `pricingReserves`, or the real ones at full range). */
  priceBase: bigint;
  priceQuote: bigint;
  /** The real reserve of the side it's paid from, which the circuit won't pay past (a ranged pool's bound). */
  reserveOut: bigint;
  feeBps: bigint;
  maxFlowBps: bigint;
  /** Orders already in the epoch when it was sent (either side). */
  ordersBefore: number;
}

/** Why a quoted swap was refused; `min_out_or_range` when either could be, the minimum needing less earlier flow. */
export type SwapRefusalReason = "flow_cap" | "min_out" | "range" | "min_out_or_range";

/**
 * Why the circuit most likely refused a swap the app had quoted as fine. The circuit says only
 * that it refused, and the app quotes as if no earlier order this epoch were on your side. So a
 * refusal means some earlier flow on your side: at least `capAt` of it puts the epoch over its
 * flow cap, at least `minAt` pushes the fill below the minimum, and at least `rangeAt` takes more
 * than the real reserve holds (only a ranged pool can run out: past its bound). Whichever needs
 * the least earlier flow is the reason; past the cap it reads as the cap. Earlier orders the other
 * way would add to the reserve, so `rangeAt` is a lower bound. Null when nothing was in the epoch
 * before it (the quote was exact, so the reason is unknown).
 */
export function swapRefusalReason(o: SentSwap): SwapRefusalReason | null {
  if (o.ordersBefore === 0) return null;
  const BPS = 10_000n;
  const rIn = o.buyBase ? o.priceQuote : o.priceBase;
  const capRoom = (rIn * o.maxFlowBps) / BPS;
  const capAt = capRoom > o.amount ? capRoom - o.amount + 1n : 0n;
  // The cap is checked apart, so the curve is read with none.
  const out = (amount: bigint, prevIn: bigint) =>
    quoteSwap({ buyBase: o.buyBase, amount, minOut: 0n, priceBase: o.priceBase, priceQuote: o.priceQuote, prevIn, feeBps: o.feeBps, maxFlowBps: 1_000_000n }).out;
  // The least earlier flow in [0, capAt) for which `past` holds (it holds from there on), or capAt.
  const least = (past: (prev: bigint) => boolean) => {
    if (!past(capAt)) return capAt;
    let lo = 0n;
    let hi = capAt;
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if (past(mid)) hi = mid;
      else lo = mid + 1n;
    }
    return lo;
  };
  // The fill only falls as earlier flow grows; what the epoch pays out in all only rises.
  const minAt = least((prev) => out(o.amount, prev) < o.minOut);
  const rangeAt = least((prev) => out(prev + o.amount, 0n) > o.reserveOut);
  if (rangeAt < capAt && rangeAt <= minAt) return "range";
  if (minAt < capAt) return rangeAt < capAt ? "min_out_or_range" : "min_out";
  return "flow_cap";
}
