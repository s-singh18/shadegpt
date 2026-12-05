// Per-strategy agent state, sealed under the enclave's state key and stored by the app as a blob.
import { Asset } from "@shade/shared";
import { z } from "zod";

const Position = z.object({ units: z.number().min(0), costUsd: z.number().min(0) });

/** A swap this agent actually executed (moved balances), not one it only proposed or simulated. */
const Trade = z.object({ at: z.number(), fromAsset: Asset, toAsset: Asset, amountUsd: z.number() });
export type Trade = z.infer<typeof Trade>;

/** How many executed trades the state keeps. Enough for "N swaps max" or "alternate" theses. */
export const TRADE_HISTORY_LIMIT = 20;

export const StrategyState = z.object({
  v: z.literal(1),
  /** UTC day (YYYY-MM-DD) that dayStartValueUsd belongs to. */
  day: z.string().nullable(),
  dayStartValueUsd: z.number().nullable(),
  /** Set when the agent paused the strategy itself (drawdown). Cleared when the user resumes. */
  pausedReason: z.enum(["drawdown"]).nullable(),
  lastEvalAt: z.number().nullable(),
  /** Cost basis of positions the agent opened, for take-profit / stop-loss. */
  positions: z.object({ NEAR: Position.optional(), ETH: Position.optional(), SOL: Position.optional(), USDC: Position.optional() }),
  /**
   * Executed trades, oldest first. The model sees these so theses about sequence, count or
   * spacing ("alternate", "six max", "wait 60s") are answerable. Defaulted so state sealed
   * before this field existed still opens.
   */
  trades: z.array(Trade).max(TRADE_HISTORY_LIMIT).default([]),
});
export type StrategyState = z.infer<typeof StrategyState>;

export function freshState(): StrategyState {
  return { v: 1, day: null, dayStartValueUsd: null, pausedReason: null, lastEvalAt: null, positions: {}, trades: [] };
}

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
