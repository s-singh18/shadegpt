// Levers: the user's hard limits. The LLM never sees these as negotiable. guardrails.ts enforces
// them in code before anything is signed. A risk preset sets ceilings: the user may tighten any
// lever below its preset ceiling, never loosen it past one.
import { z } from "zod";
import { ASSETS, Asset, TESTNET_ASSETS } from "./assets";

/** Autopilot can never move more than this in one trade, whatever the levers say. */
export const AUTOPILOT_HARD_CAP_USD = 500;
/** Copilot proposals expire after this long; approval after expiry is refused. */
export const APPROVAL_TTL_MS = 10 * 60_000;

export const RiskPreset = z.enum(["conservative", "balanced", "aggressive"]);
export type RiskPreset = z.infer<typeof RiskPreset>;

export interface PresetCeilings {
  maxTradeUsd: number;
  /** Ceiling for every non-USDC asset. USDC may always be 100%. */
  maxAllocationPct: number;
  maxDailyDrawdownPct: number;
  maxSlippageBps: number;
  /** Default stop-loss / take-profit the preset fills in. */
  stopLossPct: number;
  takeProfitPct: number;
}

export const RISK_PRESETS: Record<RiskPreset, PresetCeilings> = {
  conservative: { maxTradeUsd: 5, maxAllocationPct: 25, maxDailyDrawdownPct: 3, maxSlippageBps: 50, stopLossPct: 5, takeProfitPct: 10 },
  balanced: { maxTradeUsd: 1000, maxAllocationPct: 40, maxDailyDrawdownPct: 7, maxSlippageBps: 100, stopLossPct: 10, takeProfitPct: 15 },
  aggressive: { maxTradeUsd: 5000, maxAllocationPct: 70, maxDailyDrawdownPct: 15, maxSlippageBps: 300, stopLossPct: 20, takeProfitPct: 30 },
};

const pct = z.number().min(0).max(100);

export const WebhookSignal = z.object({
  url: z
    .string()
    .url()
    .max(500)
    .refine((u) => u.startsWith("https://"), "webhook must be https"),
  headerName: z.string().regex(/^[A-Za-z0-9-]{1,64}$/).optional(),
  headerValue: z.string().max(512).optional(),
});
export type WebhookSignal = z.infer<typeof WebhookSignal>;

export const SignalToggles = z.object({
  fearGreed: z.boolean(),
  funding: z.boolean(),
  webhook: WebhookSignal.optional(),
});
export type SignalToggles = z.infer<typeof SignalToggles>;

const LeversShape = z.object({
  autonomy: z.enum(["copilot", "autopilot"]),
  riskPreset: RiskPreset,
  maxAllocationPct: z.object({ USDC: pct, NEAR: pct, ETH: pct, SOL: pct }),
  reserveFloorUsdc: z.number().min(0).max(1e9),
  maxTradeUsd: z.number().positive().max(1e7),
  maxDailyDrawdownPct: z.number().positive().max(100),
  stopLossPct: z.number().positive().max(100).optional(),
  takeProfitPct: z.number().positive().max(1000).optional(),
  maxSlippageBps: z.number().int().min(1).max(1000),
  execution: z.enum(["fast", "best_price"]),
  allowedAssets: z.array(Asset).min(2).refine((a) => new Set(a).size === a.length, "duplicate asset"),
  signals: SignalToggles,
  evalIntervalMin: z.number().int().min(1).max(24 * 60),
  // Idle and completion controls, not risk ceilings: presets neither govern nor clamp them.
  // Both are defaulted or optional, so strategies sealed before they existed still parse.
  /** Stand down after this many holds in a row. 0 = never stand down. */
  pauseAfterConsecutiveHolds: z.number().int().min(0).max(10_000).default(15),
  /** Hard limit on trades this strategy may ever execute. Absent = unlimited. Enforced in guardrails. */
  maxLifetimeTrades: z.number().int().min(1).max(10_000).optional(),
});

/** Every way these levers loosen their preset. Empty means they're within it. */
export function presetViolations(l: z.infer<typeof LeversShape>): string[] {
  const c = RISK_PRESETS[l.riskPreset];
  const out: string[] = [];
  if (l.maxTradeUsd > c.maxTradeUsd) out.push(`maxTradeUsd above ${l.riskPreset} ceiling ${c.maxTradeUsd}`);
  if (l.maxDailyDrawdownPct > c.maxDailyDrawdownPct)
    out.push(`maxDailyDrawdownPct above ${l.riskPreset} ceiling ${c.maxDailyDrawdownPct}`);
  if (l.maxSlippageBps > c.maxSlippageBps) out.push(`maxSlippageBps above ${l.riskPreset} ceiling ${c.maxSlippageBps}`);
  for (const a of ASSETS) {
    if (a !== "USDC" && l.maxAllocationPct[a] > c.maxAllocationPct)
      out.push(`maxAllocationPct.${a} above ${l.riskPreset} ceiling ${c.maxAllocationPct}`);
  }
  if (!l.allowedAssets.includes("USDC")) out.push("allowedAssets must include USDC (the reserve asset)");
  return out;
}

export const Levers = LeversShape.superRefine((l, ctx) => {
  for (const message of presetViolations(l)) ctx.addIssue({ code: "custom", message });
});
export type Levers = z.infer<typeof Levers>;

/** Starting levers for a preset: every lever at its ceiling, Copilot on. */
export function defaultLevers(preset: RiskPreset = "conservative"): Levers {
  const c = RISK_PRESETS[preset];
  return {
    autonomy: "copilot",
    riskPreset: preset,
    maxAllocationPct: { USDC: 100, NEAR: c.maxAllocationPct, ETH: c.maxAllocationPct, SOL: c.maxAllocationPct },
    reserveFloorUsdc: 0.1,
    maxTradeUsd: Math.min(c.maxTradeUsd, AUTOPILOT_HARD_CAP_USD),
    maxDailyDrawdownPct: c.maxDailyDrawdownPct,
    stopLossPct: c.stopLossPct,
    takeProfitPct: c.takeProfitPct,
    maxSlippageBps: c.maxSlippageBps,
    execution: "best_price",
    allowedAssets: [...TESTNET_ASSETS],
    signals: { fearGreed: true, funding: false },
    evalIntervalMin: 15,
    pauseAfterConsecutiveHolds: 15,
  };
}

/** Switching preset: clamp every lever to the new ceilings, keep everything else. */
export function applyPreset(l: Levers, preset: RiskPreset): Levers {
  const c = RISK_PRESETS[preset];
  const clamp = (v: number, max: number) => Math.min(v, max);
  return {
    ...l,
    riskPreset: preset,
    maxTradeUsd: clamp(l.maxTradeUsd, c.maxTradeUsd),
    maxDailyDrawdownPct: clamp(l.maxDailyDrawdownPct, c.maxDailyDrawdownPct),
    maxSlippageBps: clamp(l.maxSlippageBps, c.maxSlippageBps),
    maxAllocationPct: {
      USDC: l.maxAllocationPct.USDC,
      NEAR: clamp(l.maxAllocationPct.NEAR, c.maxAllocationPct),
      ETH: clamp(l.maxAllocationPct.ETH, c.maxAllocationPct),
      SOL: clamp(l.maxAllocationPct.SOL, c.maxAllocationPct),
    },
  };
}

/** The trade-size limit that actually applies: autopilot is capped at AUTOPILOT_HARD_CAP_USD. */
export function effectiveMaxTradeUsd(l: Pick<Levers, "autonomy" | "maxTradeUsd">): number {
  return l.autonomy === "autopilot" ? Math.min(l.maxTradeUsd, AUTOPILOT_HARD_CAP_USD) : l.maxTradeUsd;
}
