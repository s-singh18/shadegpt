// Per-strategy agent state, sealed under the enclave's state key and stored by the app as a blob.
import { Asset } from "@shade/shared";
import { z } from "zod";

const Amounts = z.object({ USDC: z.number(), NEAR: z.number(), ETH: z.number(), SOL: z.number() });

const Position = z.object({ units: z.number().min(0), costUsd: z.number().min(0) });

/** A swap this agent actually executed (moved balances), not one it only proposed or simulated. */
const Trade = z.object({ at: z.number(), fromAsset: Asset, toAsset: Asset, amountUsd: z.number() });
export type Trade = z.infer<typeof Trade>;

/** How many executed trades the state keeps. Enough for "N swaps max" or "alternate" theses. */
export const TRADE_HISTORY_LIMIT = 20;
/** How many non-executed outcomes (blocked, rejected, ...) the state keeps. */
export const OUTCOME_HISTORY_LIMIT = 10;
/** How many of the model's carry-over notes the state keeps. */
export const NOTE_HISTORY_LIMIT = 5;

/**
 * An evaluation or approval that did not move balances. The model sees these so it stops
 * re-proposing a trade the guardrails just refused, or that the user just rejected.
 */
const Outcome = z.object({
  at: z.number(),
  kind: z.enum(["blocked", "rejected", "expired", "llm_invalid", "failed"]),
  fromAsset: Asset.nullable(),
  toAsset: Asset.nullable(),
  amountUsd: z.number().nullable(),
  /** A short code: the first guardrail rule violated, or why the trade didn't happen. */
  reason: z.string().max(40),
});
export type Outcome = z.infer<typeof Outcome>;

const Note = z.object({ at: z.number(), text: z.string().max(280) });
export type Note = z.infer<typeof Note>;

// The agent's short-term memory: one checkpoint per strategy (the strategy is the "thread"),
// sealed under the enclave's state key and overwritten in place, so the server never holds a
// growing history. Long-term memory lives in the user's browser (packages/shared/src/memory.ts).
// Every field added after v1 is defaulted, so older sealed state still opens.
export const StrategyState = z.object({
  v: z.literal(1),
  /**
   * Checkpoint sequence number, bumped on every write. Receipts carry it to the browser, whose
   * memory digest sends the highest seen back, so a stale (rolled-back) checkpoint is detected.
   */
  seq: z.number().int().min(0).default(0),
  /**
   * Identifies this checkpoint lineage. A fresh state (a new strategy, or an edit, which resets
   * state) starts a new epoch, so seq comparisons only ever happen within one lineage. Empty in
   * state sealed before epochs existed; the loop assigns one.
   */
  epoch: z.string().max(36).default(""),
  /** UTC day (YYYY-MM-DD) that dayStartValueUsd belongs to. */
  day: z.string().nullable(),
  dayStartValueUsd: z.number().nullable(),
  /**
   * Set when the agent paused the strategy itself: drawdown, idle (held too many times in a row),
   * complete (lifetime trade limit reached), blocked (guardrails refused too many proposals in a
   * row, or Autopilot has no Max trades) or failing (too many failed executions in a row).
   * Cleared when the user resumes.
   */
  pausedReason: z.enum(["drawdown", "complete", "idle", "blocked", "failing"]).nullable(),
  lastEvalAt: z.number().nullable(),
  /** Cost basis of positions the agent opened, for take-profit / stop-loss. */
  positions: z.object({ NEAR: Position.optional(), ETH: Position.optional(), SOL: Position.optional(), USDC: Position.optional() }),
  /**
   * Executed trades, oldest first. The model sees these so theses about sequence, count or
   * spacing ("alternate", "six max", "wait 60s") are answerable. Defaulted so state sealed
   * before this field existed still opens.
   */
  trades: z.array(Trade).max(TRADE_HISTORY_LIMIT).default([]),
  /** Every executed trade ever, not capped like `trades`. Authoritative for "at most N trades". */
  lifetimeTrades: z.number().int().min(0).default(0),
  /** Trades executed (or simulated) on tradesDay, for the daily cap. */
  tradesToday: z.number().int().min(0).default(0),
  /** UTC day tradesToday counts. Separate from `day`, which is the drawdown baseline's day. */
  tradesDay: z.string().nullable().default(null),
  /** When the last trade executed (or was simulated), for the minimum gap between trades. */
  lastTradeAt: z.number().nullable().default(null),
  /** Guardrail refusals in a row (holds neither add to nor reset it). Drives the blocked stand-down. */
  consecutiveBlocked: z.number().int().min(0).default(0),
  /** Failed executions in a row. Drives the failing stand-down. */
  consecutiveFailed: z.number().int().min(0).default(0),
  /** Recent evaluations that did not execute, oldest first. */
  outcomes: z.array(Outcome).max(OUTCOME_HISTORY_LIMIT).default([]),
  /** The model's own carry-over notes, oldest first. */
  notes: z.array(Note).max(NOTE_HISTORY_LIMIT).default([]),
  /** Model evaluations in a row that held. Drives backoff and the idle stand-down. */
  consecutiveHolds: z.number().int().min(0).default(0),
  /** Prices at the last model evaluation, for the material-move check. */
  lastEvalPrices: Amounts.nullable().default(null),
  /** Hash of the last model evaluation's balances and signal values, for the free pre-check. */
  lastEvalFingerprint: z.string().max(64).nullable().default(null),
  /** When the model last actually ran (lastEvalAt also advances on a skipped evaluation). */
  lastModelAt: z.number().nullable().default(null),
});
export type StrategyState = z.infer<typeof StrategyState>;

export function freshState(): StrategyState {
  return {
    v: 1,
    seq: 0,
    epoch: crypto.randomUUID(),
    day: null,
    dayStartValueUsd: null,
    pausedReason: null,
    lastEvalAt: null,
    positions: {},
    trades: [],
    lifetimeTrades: 0,
    tradesToday: 0,
    tradesDay: null,
    lastTradeAt: null,
    consecutiveBlocked: 0,
    consecutiveFailed: 0,
    outcomes: [],
    notes: [],
    consecutiveHolds: 0,
    lastEvalPrices: null,
    lastEvalFingerprint: null,
    lastModelAt: null,
  };
}

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Trades counted on `day`. A checkpoint from before the daily counter existed has no tradesDay:
 * count its kept trade history instead, so an upgrade doesn't reset today's count to zero.
 * The guardrails and the prompt's trades_today both read this, so the model sees the count the
 * daily cap is checked against (the stored tradesToday is yesterday's until the first trade today).
 */
export function tradesOn(state: StrategyState, day: string): number {
  if (state.tradesDay === null) return state.trades.filter((t) => utcDay(t.at) === day).length;
  return state.tradesDay === day ? state.tradesToday : 0;
}
