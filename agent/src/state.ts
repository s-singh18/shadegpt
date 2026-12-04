// Per-strategy agent state, sealed under the enclave's state key and stored by the app as a blob.
import { z } from "zod";

const Position = z.object({ units: z.number().min(0), costUsd: z.number().min(0) });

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
});
export type StrategyState = z.infer<typeof StrategyState>;

export function freshState(): StrategyState {
  return { v: 1, day: null, dayStartValueUsd: null, pausedReason: null, lastEvalAt: null, positions: {} };
}

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
