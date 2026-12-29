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
  /** Most trades a strategy may execute per UTC day. Applies even when the lever is unset. */
  maxTradesPerDay: number;
  /** Shortest gap between two trades, in minutes: a floor the lever may raise, never lower. */
  minTradeGapMin: number;
}

export const RISK_PRESETS: Record<RiskPreset, PresetCeilings> = {
  conservative: { maxTradeUsd: 5, maxAllocationPct: 25, maxDailyDrawdownPct: 3, maxSlippageBps: 50, stopLossPct: 5, takeProfitPct: 10, maxTradesPerDay: 3, minTradeGapMin: 240 },
  balanced: { maxTradeUsd: 1000, maxAllocationPct: 40, maxDailyDrawdownPct: 7, maxSlippageBps: 100, stopLossPct: 10, takeProfitPct: 15, maxTradesPerDay: 10, minTradeGapMin: 60 },
  aggressive: { maxTradeUsd: 5000, maxAllocationPct: 70, maxDailyDrawdownPct: 15, maxSlippageBps: 300, stopLossPct: 20, takeProfitPct: 30, maxTradesPerDay: 24, minTradeGapMin: 15 },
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

/** Words in a brief that mean it depends on a signal, and what the signal is called in the UI. */
const SIGNAL_MENTIONS: { source: keyof SignalToggles; label: string; pattern: RegExp }[] = [
  { source: "fearGreed", label: "Fear & Greed", pattern: /\bfear|\bgreed|\bsentiment/i },
  { source: "funding", label: "Perp funding", pattern: /\bfunding\b/i },
  { source: "webhook", label: "Custom webhook", pattern: /\bwebhook|\bcustom signal|\bmy (?:own )?signal/i },
];

/**
 * Signals a brief refers to but the levers don't subscribe to. The agent gathers exactly the
 * subscribed signals, so a condition on an unsubscribed one can never be met and the agent holds
 * forever. A keyword match, so it is a warning shown before sealing, never a block.
 */
export function thesisSignalGaps(thesis: string, signals: SignalToggles): { source: keyof SignalToggles; label: string }[] {
  return SIGNAL_MENTIONS.filter((m) => m.pattern.test(thesis) && !signals[m.source]).map(({ source, label }) => ({ source, label }));
}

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
  // Frequency limits. Optional so older sealed strategies still parse: absent means the preset's
  // value applies (see effectiveMaxTradesPerDay / effectiveMinTradeGapMin), so no strategy is
  // ever without them.
  /** Most trades per UTC day. May be tightened below the preset ceiling, never loosened. */
  maxTradesPerDay: z.number().int().min(1).max(1000).optional(),
  /** Minutes between trades. May be raised above the preset floor, never lowered. */
  minTradeGapMin: z.number().int().min(0).max(7 * 24 * 60).optional(),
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
  if (l.maxTradesPerDay !== undefined && l.maxTradesPerDay > c.maxTradesPerDay)
    out.push(`maxTradesPerDay above ${l.riskPreset} ceiling ${c.maxTradesPerDay}`);
  if (l.minTradeGapMin !== undefined && l.minTradeGapMin < c.minTradeGapMin)
    out.push(`minTradeGapMin below ${l.riskPreset} floor ${c.minTradeGapMin}`);
  if (!l.allowedAssets.includes("USDC")) out.push("allowedAssets must include USDC (the reserve asset)");
  return out;
}

/**
 * Checks the browser runs before sealing, kept out of Levers' own refinement on purpose: the
 * enclave must still open strategies sealed before these rules existed (the guardrails refuse
 * them instead, with autopilot_no_limit).
 */
export function sealViolations(l: Pick<Levers, "autonomy" | "maxLifetimeTrades">): string[] {
  const out: string[] = [];
  if (l.autonomy === "autopilot" && l.maxLifetimeTrades === undefined) out.push("Autopilot requires Max lifetime trades");
  return out;
}

/** The daily trade cap that applies: the lever, or the preset's ceiling when it's unset. */
export function effectiveMaxTradesPerDay(l: Pick<Levers, "riskPreset" | "maxTradesPerDay">): number {
  const c = RISK_PRESETS[l.riskPreset].maxTradesPerDay;
  return Math.min(l.maxTradesPerDay ?? c, c);
}

/** The minimum gap between trades that applies, in minutes: the lever, never below the preset floor. */
export function effectiveMinTradeGapMin(l: Pick<Levers, "riskPreset" | "minTradeGapMin">): number {
  const c = RISK_PRESETS[l.riskPreset].minTradeGapMin;
  return Math.max(l.minTradeGapMin ?? c, c);
}

/**
 * Levers with the frequency limits written out explicitly at their effective values, so the
 * lever panel shows them and the model's prompt includes them. The browser applies this to every
 * strategy it seals; it never loosens anything.
 */
export function withFrequencyLimits(l: Levers): Levers {
  return { ...l, maxTradesPerDay: effectiveMaxTradesPerDay(l), minTradeGapMin: effectiveMinTradeGapMin(l) };
}

/** Starting value for Max trades when the user switches to Autopilot. */
export const AUTOPILOT_DEFAULT_MAX_TRADES = 10;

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
    // maxTradesPerDay / minTradeGapMin are left unset: the preset's values apply (effective*).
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
    maxTradesPerDay: l.maxTradesPerDay === undefined ? undefined : clamp(l.maxTradesPerDay, c.maxTradesPerDay),
    minTradeGapMin: l.minTradeGapMin === undefined ? undefined : Math.max(l.minTradeGapMin, c.minTradeGapMin),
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
