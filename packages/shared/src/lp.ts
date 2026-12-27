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
/** Rent the agent may spend on accounts that are never refunded (tick arrays), per action. */
export const LP_UNREFUNDED_RENT_ALLOWANCE_SOL = 0.002;

export interface LpPool {
  venue: "orca";
  address: string;
  name: string;
  mintA: string;
  mintB: string;
  symbolA: string;
  symbolB: string;
  decimalsA: number;
  decimalsB: number;
  tickSpacing: number;
  /** Pool fee as a fraction (0.0004 = 0.04%). */
  feeRate: number;
  /** Shown beside the pool where it is chosen: why it is listed and what to weigh. */
  note?: string;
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
];

export function lpPool(address: string): LpPool | undefined {
  return LP_POOLS.find((p) => p.address === address);
}

export const LpMode = z.enum(["run", "exit"]);
export type LpMode = z.infer<typeof LpMode>;

export const LpConfig = z
  .object({
    venue: z.literal("orca"),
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
