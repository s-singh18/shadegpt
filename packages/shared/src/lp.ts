// LP strategies: a concentrated-liquidity position the agent manages. Rules choose the action
// (agent/src/lp/policy.ts); validateLpAction in guardrails.ts checks it before anything is signed.
// A strategy with an `lp` block is routed to the LP path and never reaches the swap prompt.
//
// Types are mint-based, not the swap path's Asset enum, so a new pair needs only an LP_POOLS entry.
import { z } from "zod";
import { isSolanaAddress } from "./solanaSign";

const SolanaAddress = z.string().refine(isSolanaAddress, "not a Solana address");

/** A local wallet (dev custody, ATTESTATION=dev only) may never hold a position worth more than this. */
export const LP_LOCAL_WALLET_CAP_USD = 50;
/** SOL the LP wallet always keeps for transaction fees and the position's refundable rent. */
export const LP_FEE_RESERVE_SOL = 0.015;
/**
 * Rent an open may spend on accounts that are never refunded (Orca tick arrays, Meteora bin arrays
 * and the bin-array bitmap extension), per action, whatever the strategy says. Two Meteora bin
 * arrays plus the bitmap extension, the most a 70-bin open on a fresh pool needs, is 0.113 SOL.
 */
export const LP_MAX_UNREFUNDED_RENT_SOL = 0.12;
/**
 * The default for LpConfig.maxUnrefundedRentPct: rent never refunded, as a percent of the value
 * the position opens with. 15% lets a $50 position on a fresh Meteora pool pay for two bin arrays
 * while SOL is under about $65. It is a cost that only fees pay back: a pool earning 2–6% of TVL a
 * day repays it in days, SOL/USDC (about 0.07% a day) never does.
 */
export const LP_DEFAULT_UNREFUNDED_RENT_PCT = 15;
/** Highest maxUnrefundedRentPct a strategy may set. */
export const LP_MAX_UNREFUNDED_RENT_PCT = 25;
/**
 * An open or rebalance is refused when the pool's price is further than this from the price Pyth
 * implies, or when Pyth has no fresh price: a manipulated or stale pool price must never set a
 * range. A close is never refused for it (lp_oracle_divergence in guardrails.ts).
 */
export const LP_MAX_ORACLE_DEVIATION_PCT = 1;

/**
 * Pyth USD feeds the LP path reads, by token symbol (USDC counts as $1; a depeg then shows as a
 * deviation). Feed ids checked against Hermes /v2/price_feeds on 2026-12-26. The push account is
 * the sponsored shard-0 `PriceUpdateV2` (`getPriceFeedAccountAddress(0, feed)`), the same address
 * on every cluster; both were live on mainnet, about 18 s old, on 2026-12-26.
 *
 * USDC and ETH (the Solana vault's other mainnet assets, same feed ids as PYTH_FEEDS) added
 * 2026-12-27; each account checked on mainnet: owned by PYTH_RECEIVER_ID, on its feed. USDC
 * refreshes about every 30 s like SOL. ETH's account refreshed less often than every 6 minutes,
 * so past the 60 s freshness limit it is normally stale and ETH comes from Hermes (PYTH_API_KEY).
 */
export const PYTH_USD_FEEDS: Readonly<Record<string, { feedId: string; pushAccount: string }>> = {
  SOL: { feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", pushAccount: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE" },
  JLP: { feedId: "c811abc82b4bad1f9bd711a2773ccaa935b03ecef974236942cec5e0eb845a3a", pushAccount: "2TTGSRSezqFzeLUH8JwRUbtN66XLLaymfYsWRTMjfiMw" },
  USDC: { feedId: "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a", pushAccount: "Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX" },
  ETH: { feedId: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", pushAccount: "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC" },
};

/**
 * The pool price against the one Pyth implies (USD of A ÷ USD of B), percent; positive when the
 * pool is above. null when either side has no oracle price.
 */
export function oracleDeviationPct(pool: Pick<LpPool, "symbolA" | "symbolB">, price: number, usd: Readonly<Record<string, number | undefined>>): number | null {
  const a = pool.symbolA === "USDC" ? 1 : usd[pool.symbolA];
  const b = pool.symbolB === "USDC" ? 1 : usd[pool.symbolB];
  if (!(a && a > 0) || !(b && b > 0) || !(price > 0)) return null;
  return (price / (a / b) - 1) * 100;
}

interface LpPoolBase {
  address: string;
  name: string;
  mintA: string;
  mintB: string;
  symbolA: string;
  symbolB: string;
  decimalsA: number;
  decimalsB: number;
  /** Pool fee as a fraction (0.0004 = 0.04%). Meteora: the base fee; its dynamic fee comes on top. */
  feeRate: number;
  /** Shown beside the pool where it is chosen: why it is listed and what to weigh. */
  note?: string;
}

/** An Orca Whirlpool: a range is two ticks, aligned to the pool's tick spacing. */
export interface OrcaLpPool extends LpPoolBase {
  venue: "orca";
  tickSpacing: number;
}

/**
 * A Meteora DLMM pair: liquidity sits in discrete bins, each `binStep` basis points wide. A
 * position holds at most LP_MAX_DLMM_BINS bins (adapters/meteora.ts opens it in one transaction).
 * Token X is A and token Y is B.
 */
export interface MeteoraLpPool extends LpPoolBase {
  venue: "meteora";
  binStep: number;
}

export type LpPool = OrcaLpPool | MeteoraLpPool;
export type LpVenueName = LpPool["venue"];

/**
 * The widest Meteora position the agent opens, in bins: what one position account holds without a
 * resize, and what one transaction can create and fill. Measured 2026-12-27 by simulating on
 * mainnet SOL/USDC: 69 bins took 545k compute units in a 908-byte transaction; 101 bins failed with
 * InvalidRealloc. Wider ranges need a resize and chunked deposits over several transactions, which
 * the adapter does not do yet.
 */
export const LP_MAX_DLMM_BINS = 70;

/**
 * Rent a Meteora position account holds while it is open, SOL: refunded on close, but the wallet
 * must have it on top of the fee reserve (the SDK's POSITION_FEE, 70 bins). An Orca position's
 * rent (about 0.002 SOL) already fits inside LP_FEE_RESERVE_SOL.
 */
export const LP_DLMM_POSITION_RENT_SOL = 0.0419;

/**
 * The widest ±% range that fits one Meteora position in this pool, with a bin to spare at each edge
 * (a range rarely starts on a bin edge). ±3.46% at bin step 10.
 */
export function dlmmMaxRangePct(pool: MeteoraLpPool): number {
  return ((1 + pool.binStep / 10_000) ** ((LP_MAX_DLMM_BINS - 2) / 2) - 1) * 100;
}

/** Refundable rent an open in this pool needs on top of the fee reserve, SOL. */
export function lpPositionRentSol(pool: LpPool): number {
  return pool.venue === "meteora" ? LP_DLMM_POSITION_RENT_SOL : 0;
}

/**
 * The DLMM bin that holds `price` (token B per token A, whole tokens). Bin i spans
 * [(1 + binStep/10⁴)^i, (1 + binStep/10⁴)^(i+1)) in raw units; the raw price is the human price
 * scaled by 10^(decimalsB − decimalsA).
 */
export function dlmmBinId(pool: MeteoraLpPool, price: number, round: "down" | "up"): number {
  const raw = price * 10 ** (pool.decimalsB - pool.decimalsA);
  const id = Math.log(raw) / Math.log(1 + pool.binStep / 10_000);
  // A hair of tolerance so a price computed from a bin id maps back to that bin.
  return round === "down" ? Math.floor(id + 1e-9) : Math.ceil(id - 1e-9);
}

/** The price at the lower edge of bin `id`, token B per token A. */
export function dlmmBinPrice(pool: MeteoraLpPool, id: number): number {
  return (1 + pool.binStep / 10_000) ** id * 10 ** (pool.decimalsA - pool.decimalsB);
}

/** The bins a range [lower, upper] covers: the lower price's bin through the upper price's. */
export function dlmmBinRange(pool: MeteoraLpPool, lower: number, upper: number): { minBinId: number; maxBinId: number; bins: number } {
  const minBinId = dlmmBinId(pool, lower, "down");
  const maxBinId = Math.max(minBinId, dlmmBinId(pool, upper, "up") - 1);
  return { minBinId, maxBinId, bins: maxBinId - minBinId + 1 };
}

/** The pools an LP strategy may use. Anything else is refused by validateLpAction. */
export const LP_POOLS: readonly LpPool[] = [
  {
    venue: "orca",
    address: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
    name: "SOL/USDC 0.04%",
    mintA: "So11111111111111111111111111111111111111112",
    mintB: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    symbolA: "SOL",
    symbolB: "USDC",
    decimalsA: 9,
    decimalsB: 6,
    tickSpacing: 4,
    feeRate: 0.0004,
  },
  // A forward test, not the default (docs/lp-strategy-research.md): the default rule passed the
  // backtest's hold-out here, but the screen that picked this pool ranked it on that same month.
  {
    venue: "orca",
    address: "6a3m2EgFFKfsFuQtP4LJJXPcAe3TQYXNyHUjjZpUxYgd",
    name: "SOL/JLP 0.04%",
    mintA: "So11111111111111111111111111111111111111112",
    mintB: "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4",
    symbolA: "SOL",
    symbolB: "JLP",
    decimalsA: 9,
    decimalsB: 6,
    tickSpacing: 4,
    feeRate: 0.0004,
    note:
      "Forward test. The backtests' best pool, but it was picked by a screen over the same month it was tested on, so that result is weak evidence. Shallow (about $0.5M), and JLP carries Jupiter perps counterparty risk.",
  },
  // Meteora DLMM, bin step 10: 70 bins span about ±3.46%, so the range must be ±2% to ±3.4% (the 4 bp
  // pair, Meteora's deepest, fits only ±1.4% in one position). Deep: about $2.3M TVL and $1.8M a
  // day of volume on 2026-12-27. Untested by the backtests at this bin step.
  {
    venue: "meteora",
    address: "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y",
    name: "SOL/USDC Meteora DLMM 0.1%",
    mintA: "So11111111111111111111111111111111111111112",
    mintB: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    symbolA: "SOL",
    symbolB: "USDC",
    decimalsA: 9,
    decimalsB: 6,
    binStep: 10,
    feeRate: 0.001,
    note:
      "Meteora DLMM, bin step 10. A position holds at most 70 bins, so set the range between ±2% and ±3.4%. Its rent (about 0.042 SOL) comes back on close. Not backtested at this bin step: an engineering run.",
  },
];

export function lpPool(address: string): LpPool | undefined {
  return LP_POOLS.find((p) => p.address === address);
}

export const LpMode = z.enum(["run", "exit"]);
export type LpMode = z.infer<typeof LpMode>;

export const LpConfig = z
  .object({
    venue: z.enum(["orca", "meteora"]),
    pool: SolanaAddress,
    /** run: manage the position by the rules. exit: close it and stay out. */
    mode: LpMode,
    /** Largest position value the agent may open, USD. */
    maxPositionUsd: z.number().positive().max(1_000_000),
    /** The range the policy opens: ±this % around the price (geometric half-width). */
    rangeWidthPct: z.number().min(0.1).max(50),
    /** Size the range from volatility instead: ± k × the trailing daily σ (bounded by the two widths). */
    sigmaK: z.number().min(0.25).max(10).optional(),
    /** The narrowest range the guardrails accept. */
    minRangeWidthPct: z.number().min(0.1).max(50),
    /** Open when trailing fees/LVR is at least this. */
    gateEnter: z.number().min(0).max(100),
    /** Close when it falls below this. Between the two the current state is kept. */
    gateLeave: z.number().min(0).max(100),
    /** Trailing window for fees/LVR, hours. */
    gateLookbackH: z.union([z.literal(6), z.literal(24), z.literal(72)]),
    /** Out of range for at least this long before recentring, minutes. */
    recentreWaitMin: z.number().int().min(0).max(10_080),
    /** Opens and rebalances per UTC day. */
    maxRebalancesPerDay: z.number().int().min(1).max(48),
    /** Largest price impact any swap may take (a rebalance's, or a close's swap back to the deposit mix), bps. */
    maxSwapSlippageBps: z.number().int().min(1).max(300),
    /**
     * What the wallet holds after the rules close (gate left, or a model's close): "deposit" swaps
     * back to the held deposit's token mix at the current price, so the result against holding stops
     * drifting while out of the market (the backtests' exit-to-mix); "keep" leaves whatever the
     * position returned. Absent means "deposit". An exit the user asks for never swaps.
     */
    exitMix: z.enum(["deposit", "keep"]).optional(),
    /**
     * The most rent that is never refunded an open may cost, as a percent of the position's value.
     * Absent means LP_DEFAULT_UNREFUNDED_RENT_PCT. LP_MAX_UNREFUNDED_RENT_SOL caps it in SOL too.
     */
    maxUnrefundedRentPct: z.number().min(0).max(LP_MAX_UNREFUNDED_RENT_PCT).optional(),
  })
  .refine((c) => c.gateLeave <= c.gateEnter, { message: "gateLeave must not be above gateEnter", path: ["gateLeave"] })
  .refine((c) => c.minRangeWidthPct <= c.rangeWidthPct, { message: "rangeWidthPct is under minRangeWidthPct", path: ["rangeWidthPct"] });
export type LpConfig = z.infer<typeof LpConfig>;

export const LpActionKind = z.enum(["HOLD", "OPEN", "CLOSE", "REBALANCE"]);
export type LpActionKind = z.infer<typeof LpActionKind>;

/** What the policy (or, later, the model) proposes. Prices are token B per token A. */
export const LpAction = z.object({
  kind: LpActionKind,
  pool: z.string(),
  /** OPEN / REBALANCE: the new range. */
  lowerPrice: z.number().positive().nullable(),
  upperPrice: z.number().positive().nullable(),
  /** OPEN / REBALANCE: the value the new position would hold, USD. 0 otherwise. */
  valueUsd: z.number().min(0),
  /** The swap needed to reach the range's token ratio, USD (0 when none), and its price impact. */
  swapUsd: z.number().min(0),
  swapImpactBps: z.number().min(0),
  /** SOL left in the wallet after the action, outside the position. */
  solLeftAfter: z.number(),
  /** Rent for accounts the action would create that are never refunded, SOL (from the venue). */
  unrefundedRentSol: z.number().min(0),
  reason: z.string().max(400),
});
export type LpAction = z.infer<typeof LpAction>;

export const HOLD_LP = (pool: string, reason: string, solLeftAfter = 0): LpAction => ({
  kind: "HOLD",
  pool,
  lowerPrice: null,
  upperPrice: null,
  valueUsd: 0,
  swapUsd: 0,
  swapImpactBps: 0,
  solLeftAfter,
  unrefundedRentSol: 0,
  reason,
});

/** The position as the dashboard shows it (sealed to the user in the snapshot). */
export const LpPositionSummary = z.object({
  pool: z.string(),
  poolName: z.string().max(40),
  /** Position mint (Orca positions are NFTs); null when out of the market. */
  position: z.string().nullable(),
  lowerPrice: z.number().nullable(),
  upperPrice: z.number().nullable(),
  price: z.number(),
  inRange: z.boolean(),
  valueUsd: z.number(),
  walletValueUsd: z.number(),
  feesEarnedUsd: z.number(),
  /** Estimated arbitrage loss (LVR) while in the market, USD. */
  lvrEstimateUsd: z.number(),
  costsUsd: z.number(),
  /** Trailing fees/LVR at the last evaluation; null when the stats could not be read. */
  gateRatio: z.number().nullable(),
  /** The deposit's value if it had been held, USD, for the result against holding. */
  holdValueUsd: z.number().nullable(),
  /** Pool price against Pyth's, percent; null when Pyth had no fresh price. Absent on older snapshots. */
  oracleDeviationPct: z.number().nullable().optional(),
  brief: z.string().max(400),
});
export type LpPositionSummary = z.infer<typeof LpPositionSummary>;

/** The LP part of a receipt: what was done, at what numbers. */
export const LpReceipt = z.object({
  action: LpActionKind,
  pool: z.string(),
  lowerPrice: z.number().nullable(),
  upperPrice: z.number().nullable(),
  price: z.number().nullable(),
  valueUsd: z.number(),
  gateRatio: z.number().nullable(),
  feesCollectedUsd: z.number(),
  costsUsd: z.number(),
  /** Every transaction the action sent (or simulated), in order. */
  signatures: z.array(z.string().max(100)).max(6),
  brief: z.string().max(400),
  /** Pool price against Pyth's at the evaluation, percent; null when Pyth had no fresh price. */
  oracleDeviationPct: z.number().nullable().optional(),
  /** Who chose the action: the rules (default, absent on older receipts) or a local model (dev-only). */
  engine: z.enum(["rules", "model"]).optional(),
  model: z.string().max(120).optional(),
});
export type LpReceipt = z.infer<typeof LpReceipt>;

// ---- the model's LP decision (LP_ENGINE=model, dev-only) ---------------------------------------
// The model follows the user's LP thesis and returns one of these. The agent turns it into an
// LpAction with the same sizing code the rules use, and validateLpAction checks it exactly like
// the rules' output. Ranges are percent below and above the current price: lower = P / (1 + l/100),
// upper = P × (1 + u/100), so equal values are the symmetric range the rules open.

export const LP_DECISION_MAX_RANGE_PCT = 100;

const LpDecisionShape = z.object({
  reasoning: z.string().max(4000),
  action: LpActionKind,
  rangeLowerPct: z.number().positive().max(LP_DECISION_MAX_RANGE_PCT).nullable(),
  rangeUpperPct: z.number().positive().max(LP_DECISION_MAX_RANGE_PCT).nullable(),
  thesisConditionsMet: z.array(z.string().max(300)).max(12),
}).strict(); // what the model may return: these fields and nothing else

export const LpDecision = LpDecisionShape.superRefine((d, ctx) => {
  const opens = d.action === "OPEN" || d.action === "REBALANCE";
  if (opens && (d.rangeLowerPct === null || d.rangeUpperPct === null)) {
    ctx.addIssue({ code: "custom", message: `${d.action} needs rangeLowerPct and rangeUpperPct` });
  }
  if (!opens && (d.rangeLowerPct !== null || d.rangeUpperPct !== null)) {
    ctx.addIssue({ code: "custom", message: `${d.action} takes no range: set both to null` });
  }
});
export type LpDecision = z.infer<typeof LpDecision>;

/** Structured-output schema for the LP decision (strict: every field required, nothing extra). */
export const LP_DECISION_JSON_SCHEMA = {
  name: "lp_decision",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["reasoning", "action", "rangeLowerPct", "rangeUpperPct", "thesisConditionsMet"],
    properties: {
      reasoning: { type: "string" },
      action: { type: "string", enum: ["HOLD", "OPEN", "CLOSE", "REBALANCE"] },
      rangeLowerPct: { type: ["number", "null"] },
      rangeUpperPct: { type: ["number", "null"] },
      thesisConditionsMet: { type: "array", items: { type: "string" } },
    },
  },
} as const;

/** The range an LpDecision names, around price P. */
export function decisionRange(P: number, lowerPct: number, upperPct: number): { lower: number; upper: number } {
  return { lower: P / (1 + lowerPct / 100), upper: P * (1 + upperPct / 100) };
}

/** Parse model output (a JSON object, optionally fenced or after a reasoning block). null when invalid. */
export function parseLpDecision(text: string): LpDecision | null {
  const body = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const r = LpDecision.safeParse(JSON.parse(body.slice(start, end + 1)));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}
