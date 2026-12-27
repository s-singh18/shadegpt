// Leverage strategies: a perpetual-futures position the agent manages on SOL-PERP. Rules choose the
// action (agent/src/perp/policy.ts); validatePerpAction in guardrails.ts checks it before anything
// is signed. A strategy with a `perp` block is routed to the perp path and never reaches the swap
// prompt.
//
// The defaults come from the 2026-12-26 research (docs/perp-strategy-research.md): long when the 7,
// 14 and 30-day trends all point up, short when all point down, flat otherwise; no new short while
// BTC's 30-day return is up (the one challenger that passed the study's decision rule); a stop
// fixed at entry 3 daily σ away, bounded to 6–15%; each trade sized so a stop-out loses 5% of the
// account.
//
// Every name carries a Perp/perp prefix: packages/shared/src/perps.ts (shade_pool v3) exports
// Position, liquidationPrice, borrowFee and pnlAt, and both modules are re-exported from the barrel.
import { z } from "zod";

/** A local wallet (dev custody, ATTESTATION=dev only) may never post more collateral than this. */
export const PERP_LOCAL_WALLET_CAP_USD = 100;
/** Leverage over this is refused whatever the strategy says. */
export const PERP_HARD_MAX_LEVERAGE = 5;
/** A trade that would lose more than this share of the account at its stop is refused, percent. */
export const PERP_MAX_RISK_PER_TRADE_PCT = 10;
/** Jupiter's minimum collateral per position, USD. Below it the agent holds instead of opening. */
export const PERP_MIN_COLLATERAL_USD = 10;
/** SOL the perp wallet always keeps for fees and account rent (an open with its stop locks ~0.007). */
export const PERP_FEE_RESERVE_SOL = 0.02;
/** The newest candle older than this makes the signal stale: no open. */
export const PERP_MAX_SIGNAL_AGE_MS = 2 * 3_600_000;
/** A position without a stop order for this long is closed. */
export const PERP_STOP_GRACE_MS = 10 * 60_000;
/** Hourly log returns in the daily-σ window. */
export const PERP_SIGMA_WINDOW_H = 168;
/** The widest stop the limits accept, percent: twice it must stay inside a 2x position's ~50% liquidation distance. */
export const PERP_MAX_STOP_PCT = 20;
/**
 * An open is refused when Jupiter's mark, or the entry it quotes, is further than this from Pyth's
 * SOL/USD, or when Pyth has no fresh price: the stop, the liquidation buffer and the risk budget are
 * all set from that price, so a moved or stale one must not size a position. Jupiter Perps marks
 * at an oracle price, so the two normally agree to a few basis points. Never refuses a close or a
 * stop (perp_oracle_divergence in guardrails.ts).
 */
export const PERP_MAX_ORACLE_DEVIATION_PCT = 1;
/**
 * Jupiter's costs as measured on 2026-12-27 (docs/jupiter-perps-spike.md): 0.06% of size at open
 * and close, 1 bp of price impact at these sizes, and a 0.10% swap on a long's collateral each way
 * (USDC in, SOL held, USDC out). Used for sizing and previews; the venue's quote is what is checked.
 */
export const PERP_FEE_PCT = 0.06;
export const PERP_IMPACT_BPS = 1;
export const PERP_LONG_SWAP_PCT = 0.1;

export interface PerpMarket {
  id: "SOL-PERP";
  venue: "jupiter";
  name: string;
  /** The traded asset's mint, and the custodies a long and a short borrow from. */
  mint: string;
  /** What a long holds as collateral (the asset); a short holds USDC. */
  longCollateral: "SOL";
  /** The traded asset's key in PYTH_USD_FEEDS: the price the venue's mark is checked against. */
  pythSymbol: "SOL";
  minCollateralUsd: number;
  maxLeverage: number;
}

/** The markets a perp strategy may trade. Anything else is refused by validatePerpAction. */
export const PERP_MARKETS: readonly PerpMarket[] = [
  {
    id: "SOL-PERP",
    venue: "jupiter",
    name: "SOL-PERP (Jupiter)",
    mint: "So11111111111111111111111111111111111111112",
    longCollateral: "SOL",
    pythSymbol: "SOL",
    minCollateralUsd: PERP_MIN_COLLATERAL_USD,
    maxLeverage: 250,
  },
];

export function perpMarket(id: string): PerpMarket | undefined {
  return PERP_MARKETS.find((m) => m.id === id);
}

export const PerpSide = z.enum(["long", "short"]);
export type PerpSide = z.infer<typeof PerpSide>;
export const PerpMode = z.enum(["run", "exit"]);
export type PerpMode = z.infer<typeof PerpMode>;

export const PerpConfig = z
  .object({
    venue: z.literal("jupiter"),
    market: z.literal("SOL-PERP"),
    /** run: trade by the rules. exit: close the position and stay out. */
    mode: PerpMode,
    /** The sides the agent may open. */
    sides: z.array(PerpSide).min(1).max(2),
    /** The trend lookbacks, hours: the close against the closes this many hourly bars earlier. */
    lookbacksH: z.array(z.number().int().min(24).max(2_160)).min(1).max(5),
    /** all: every lookback must agree. majority: the sign of the vote. */
    entryRule: z.enum(["all", "majority"]),
    /** The signal is read on the close of the hourly bar that opens at this UTC hour, once a day. */
    decisionHourUtc: z.number().int().min(0).max(23),
    /**
     * No new short while BTC's return over this many hours, read on the same decision bar, is up
     * (perpBtcTrend; a tie counts as down). An open short is left alone, and longs are never
     * filtered. null: off. Strategies sealed before the filter existed read as off.
     */
    shortNeedsBtcDownH: z.number().int().min(24).max(960).nullable().default(null),
    /** Position size ÷ collateral. */
    leverage: z.number().min(1.1).max(PERP_HARD_MAX_LEVERAGE),
    /** A stop-out loses this share of the account, fees included, percent. */
    riskPerTradePct: z.number().positive().max(PERP_MAX_RISK_PER_TRADE_PCT),
    /** The stop sits this many daily σ from entry, bounded by the two distances below. */
    stopSigmaK: z.number().min(0.5).max(10),
    minStopPct: z.number().min(0.5).max(PERP_MAX_STOP_PCT),
    maxStopPct: z.number().min(0.5).max(PERP_MAX_STOP_PCT),
    /** Position size at most this multiple of account equity. */
    maxExposureX: z.number().positive().max(PERP_HARD_MAX_LEVERAGE),
    /** Largest position size, USD. */
    maxPositionUsd: z.number().positive().max(1_000_000),
    maxOpensPerDay: z.number().int().min(1).max(24),
    /** The liquidation price must be at least this many stop distances away. */
    minLiqBufferX: z.number().min(1).max(10),
    /** No open while the side's borrow rate is above this, percent per hour. */
    maxBorrowPctPerHour: z.number().positive().max(1),
    /** Close and stand down once equity is this far under its first funded value, percent. */
    maxLossPct: z.number().positive().max(100),
    /** Price slippage allowed on an open or close, and the most price impact accepted, bps. */
    maxSlippageBps: z.number().int().min(1).max(300),
  })
  .refine((c) => c.minStopPct <= c.maxStopPct, { message: "minStopPct must not be above maxStopPct", path: ["minStopPct"] })
  .refine((c) => new Set(c.lookbacksH).size === c.lookbacksH.length, { message: "lookbacks must differ", path: ["lookbacksH"] })
  .refine((c) => new Set(c.sides).size === c.sides.length, { message: "sides must differ", path: ["sides"] });
export type PerpConfig = z.infer<typeof PerpConfig>;

/**
 * The researched default (docs/perp-strategy-research.md) with Sohil's settings of 2026-12-26: 2x
 * leverage (at 3x, Jupiter's $10 minimum collateral refuses the widest stops on a small wallet),
 * 5% risk per trade, stand down at a 25% loss. The BTC short filter is the study's decision
 * (findings/research/perp-backtest/results/decision.json): it passed on few events, so treat it as
 * thin evidence.
 */
export const DEFAULT_PERP_CONFIG: PerpConfig = {
  venue: "jupiter",
  market: "SOL-PERP",
  mode: "run",
  sides: ["long", "short"],
  lookbacksH: [168, 336, 720],
  entryRule: "all",
  decisionHourUtc: 0,
  shortNeedsBtcDownH: 720,
  leverage: 2,
  riskPerTradePct: 5,
  stopSigmaK: 3,
  minStopPct: 6,
  maxStopPct: 15,
  maxExposureX: 1,
  maxPositionUsd: 100,
  maxOpensPerDay: 1,
  minLiqBufferX: 2,
  maxBorrowPctPerHour: 0.008,
  maxLossPct: 25,
  maxSlippageBps: 100,
};

export const PerpActionKind = z.enum(["HOLD", "OPEN", "CLOSE", "SET_STOP"]);
export type PerpActionKind = z.infer<typeof PerpActionKind>;

/** What the policy (or, later, a model) proposes. Prices are USD per SOL. */
export const PerpAction = z.object({
  kind: PerpActionKind,
  market: z.string(),
  /** OPEN: the new position's side. CLOSE / SET_STOP: the open position's. */
  side: PerpSide.nullable(),
  /** OPEN: position size and the collateral posted for it, USD. 0 otherwise. */
  sizeUsd: z.number().min(0),
  collateralUsd: z.number().min(0),
  /** OPEN: size ÷ collateral. 0 otherwise. */
  leverage: z.number().min(0),
  /** OPEN: the venue's quoted entry and liquidation prices. */
  entryPrice: z.number().positive().nullable(),
  liquidationPrice: z.number().positive().nullable(),
  /** OPEN / SET_STOP: the stop-loss trigger price. */
  stopPrice: z.number().positive().nullable(),
  /** The account equity the sizing used (capped for a local wallet), USD. */
  equityUsd: z.number().min(0),
  /** Fees for the round trip, percent of size: open and close, plus a long's collateral swaps. */
  roundTripCostPct: z.number().min(0),
  /** OPEN: the side's borrow rate now, percent per hour; null when the venue gave none. */
  borrowPctPerHour: z.number().min(0).nullable(),
  /** OPEN: the quoted price impact, bps. */
  impactBps: z.number().min(0),
  /** SOL left in the wallet after the action, for fees and rent. */
  solLeftAfter: z.number(),
  reason: z.string().max(400),
});
export type PerpAction = z.infer<typeof PerpAction>;

export const HOLD_PERP = (market: string, reason: string, solLeftAfter = 0): PerpAction => ({
  kind: "HOLD",
  market,
  side: null,
  sizeUsd: 0,
  collateralUsd: 0,
  leverage: 0,
  entryPrice: null,
  liquidationPrice: null,
  stopPrice: null,
  equityUsd: 0,
  roundTripCostPct: 0,
  borrowPctPerHour: null,
  impactBps: 0,
  solLeftAfter,
  reason,
});

/** BTC's return over the short filter's lookback at a decision bar (a fraction), as receipts and the card show it. */
export const PerpBtcReading = z.object({
  lookbackH: z.number().int().positive(),
  ret: z.number(),
});
export type PerpBtcReading = z.infer<typeof PerpBtcReading>;

/** The position as the dashboard shows it (sealed to the user in the snapshot). */
export const PerpPositionSummary = z.object({
  market: z.string(),
  venue: z.enum(["jupiter", "mock"]),
  /** The agent's perp wallet: public, as is the position on it. */
  wallet: z.string().nullable(),
  side: PerpSide.nullable(),
  sizeUsd: z.number(),
  collateralUsd: z.number(),
  leverage: z.number().nullable(),
  entryPrice: z.number().nullable(),
  markPrice: z.number(),
  liquidationPrice: z.number().nullable(),
  stopPrice: z.number().nullable(),
  /** The open position's P&L after fees and borrow owed, USD. */
  unrealizedPnlUsd: z.number(),
  realizedPnlUsd: z.number(),
  feesPaidUsd: z.number(),
  borrowPaidUsd: z.number(),
  /** USDC, the position's value, and SOL above the fee reserve, USD. */
  equityUsd: z.number(),
  /** Equity when the wallet was first funded: the loss limit counts from here. */
  startEquityUsd: z.number().nullable(),
  /** The trend readings at the last decision (fractions, one per lookback), and the signal they gave. */
  readings: z.array(z.number()).max(5),
  signal: z.number().int().min(-1).max(1).nullable(),
  /** Open time of the hourly bar the signal was read on, ms. */
  signalBarAt: z.number().nullable(),
  /** Daily σ at that bar (a fraction): it sets the stop distance of an open today. Absent in older snapshots. */
  dailySigma: z.number().min(0).nullable().optional(),
  /** The venue's borrow rates at the last read, percent per hour. Absent in older snapshots. */
  borrowPctPerHour: z.object({ long: z.number().min(0), short: z.number().min(0) }).nullable().optional(),
  /** BTC's return at that bar, for the short filter; null when it is off or unread. Absent in older snapshots. */
  btc: PerpBtcReading.nullable().optional(),
  brief: z.string().max(400),
});
export type PerpPositionSummary = z.infer<typeof PerpPositionSummary>;

/** The perp part of a receipt: what was done, at what numbers. */
export const PerpReceipt = z.object({
  action: PerpActionKind,
  market: z.string(),
  side: PerpSide.nullable(),
  sizeUsd: z.number(),
  collateralUsd: z.number(),
  leverage: z.number().nullable(),
  /** The mark price at the evaluation. */
  price: z.number().nullable(),
  entryPrice: z.number().nullable(),
  stopPrice: z.number().nullable(),
  liquidationPrice: z.number().nullable(),
  feesUsd: z.number(),
  borrowUsd: z.number(),
  /** A close's realised P&L after fees and borrow, USD. */
  pnlUsd: z.number().nullable(),
  signal: z.number().int().min(-1).max(1).nullable(),
  readings: z.array(z.number()).max(5),
  /** BTC's return at the decision bar, when the strategy filters shorts on it. Absent in older receipts. */
  btc: PerpBtcReading.nullable().optional(),
  /** Seen on the chain, not done by the agent: the stop fired, the position was liquidated, or closed elsewhere. */
  event: z.enum(["stop_out", "liquidated", "closed_elsewhere"]).optional(),
  /** Every transaction the action sent (or simulated), in order. */
  signatures: z.array(z.string().max(100)).max(6),
  brief: z.string().max(400),
  /** Who chose the action: the rules (default) or, later, a model. */
  engine: z.enum(["rules", "model"]).optional(),
});
export type PerpReceipt = z.infer<typeof PerpReceipt>;

// ---- the rules' arithmetic (pure; golden-tested against findings/research/perp-backtest) -----------

/**
 * The trend readings at bar i: each close against the close k hourly bars earlier, as fractions.
 * null when the history is too short. Bars are counted by index, as in the backtest.
 */
export function perpTrendReadings(closes: readonly number[], lookbacksH: readonly number[], i = closes.length - 1): number[] | null {
  if (!lookbacksH.length || i < Math.max(...lookbacksH) || i >= closes.length) return null;
  return lookbacksH.map((k) => closes[i]! / closes[i - k]! - 1);
}

/**
 * The signal at bar i: +1 long, -1 short, 0 flat; null when the history is too short. Each lookback
 * votes up when the close is above the close k bars earlier, otherwise down (a tie counts as down).
 * "all": long only if every vote is up, short only if every vote is down. "majority": the vote's sign.
 */
export function perpTrendSignal(closes: readonly number[], lookbacksH: readonly number[], rule: "all" | "majority", i = closes.length - 1): -1 | 0 | 1 | null {
  if (!lookbacksH.length || i < Math.max(...lookbacksH) || i >= closes.length) return null;
  let v = 0;
  for (const k of lookbacksH) v += closes[i]! > closes[i - k]! ? 1 : -1;
  if (rule === "all") return v === lookbacksH.length ? 1 : v === -lookbacksH.length ? -1 : 0;
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

/**
 * BTC's trend at SOL's bar i, for the short filter: BTC's close on the bar that opened with SOL's
 * bar i against its close on the bar that opened with SOL's bar i − k (bars counted by index on
 * SOL's series, as the signal counts them; BTC matched to SOL by open time, as the backtest's
 * load_btc does). up: the close is above (a tie counts as down, as in the signal).
 *
 * A missing BTC bar at the lookback repeats the close before it, as in the backtest. At bar i itself
 * the live read is stricter: BTC must have that exact bar, so stale BTC candles read as null (and the
 * policy then opens no short). Null too when the history is too short. `times` are SOL's open times
 * and `btc` BTC's candles, both oldest first, in the same unit.
 */
export function perpBtcTrend(
  times: readonly number[],
  btc: readonly { t: number; c: number }[],
  k: number,
  i = times.length - 1,
): { ret: number; up: boolean } | null {
  if (!(k > 0) || i - k < 0 || i >= times.length) return null;
  // The newest BTC candle opening at or before x (binary search), or null.
  const at = (x: number): { t: number; c: number } | null => {
    let lo = 0;
    let hi = btc.length - 1;
    let found = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (btc[m]!.t <= x) {
        found = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    return found < 0 ? null : btc[found]!;
  };
  const now = at(times[i]!);
  const then = at(times[i - k]!);
  if (!now || now.t !== times[i] || !then || !(then.c > 0) || !(now.c > 0)) return null;
  return { ret: now.c / then.c - 1, up: now.c > then.c };
}

/**
 * Daily σ at bar i: the population standard deviation of the last `window` hourly log returns
 * (ending with bar i's), × √24. null when the history is too short.
 */
export function perpDailySigma(closes: readonly number[], i = closes.length - 1, window = PERP_SIGMA_WINDOW_H): number | null {
  if (i < window || i >= closes.length) return null;
  let sum = 0;
  for (let j = i - window + 1; j <= i; j++) sum += Math.log(closes[j]! / closes[j - 1]!);
  const mean = sum / window;
  let ss = 0;
  for (let j = i - window + 1; j <= i; j++) {
    const d = Math.log(closes[j]! / closes[j - 1]!) - mean;
    ss += d * d;
  }
  return Math.sqrt(ss / window) * Math.sqrt(24);
}

/** The stop distance, percent: k × daily σ, bounded to [minPct, maxPct]. */
export function perpStopPct(dailySigma: number, k: number, minPct: number, maxPct: number): number {
  return Math.min(Math.max(k * dailySigma * 100, minPct), maxPct);
}

/** The stop price for a position entered at `entry`: below it for a long, above it for a short. */
export function perpStopPrice(entry: number, side: PerpSide, stopPct: number): number {
  return side === "long" ? entry * (1 - stopPct / 100) : entry * (1 + stopPct / 100);
}

/** How far the stop sits from entry, percent; null when it is on the wrong side or missing. */
export function perpStopDistancePct(entry: number, side: PerpSide, stop: number | null): number | null {
  if (stop === null || !(entry > 0) || !(stop > 0)) return null;
  const d = side === "long" ? (entry - stop) / entry : (stop - entry) / entry;
  return d > 0 ? d * 100 : null;
}

/** How far the liquidation price sits from entry, percent (either side). */
export function perpLiqDistancePct(entry: number, liquidation: number): number {
  return (Math.abs(entry - liquidation) / entry) * 100;
}

/**
 * A preview of the liquidation distance at a leverage, percent: 1/L less the close fee and the 0.2%
 * maintenance margin (Jupiter's formula at zero borrow). The venue's quote is what the limits check.
 */
export function perpApproxLiqDistancePct(leverage: number): number {
  return (1 / leverage - PERP_FEE_PCT / 100 - 0.002) * 100;
}

/** Fees for a round trip, percent of size: open and close with impact, plus a long's two collateral swaps. */
export function perpRoundTripCostPct(side: PerpSide, leverage: number): number {
  const perSide = PERP_FEE_PCT + PERP_IMPACT_BPS / 100;
  return 2 * perSide + (side === "long" ? (2 * PERP_LONG_SWAP_PCT) / leverage : 0);
}

/**
 * The position size that loses `riskPct` of equity at the stop, fees included, capped at
 * `maxExposureX` × equity: equity × min(maxExposureX, risk ÷ (stop + round-trip cost)). The same
 * weight the research scored every rule with (harness.weight).
 */
export function perpRiskSizeUsd(equityUsd: number, riskPct: number, stopPct: number, roundTripCostPct: number, maxExposureX: number): number {
  if (!(equityUsd > 0) || !(stopPct > 0)) return 0;
  return equityUsd * Math.min(maxExposureX, riskPct / (stopPct + roundTripCostPct));
}

/** What a position of `sizeUsd` loses at a stop `stopPct` away, fees included, USD. */
export function perpLossAtStopUsd(sizeUsd: number, stopPct: number, roundTripCostPct: number): number {
  return (sizeUsd * (stopPct + roundTripCostPct)) / 100;
}

/**
 * The index of the newest bar that opens at `hourUtc`:00 UTC, among bars with open times `times`
 * (ms); -1 when there is none. The signal is read on that bar's close and held until the next.
 */
export function perpDecisionBarIndex(times: readonly number[], hourUtc: number): number {
  for (let i = times.length - 1; i >= 0; i--) {
    if (times[i]! % 86_400_000 === hourUtc * 3_600_000) return i;
  }
  return -1;
}

/** Signal to side: +1 long, -1 short, 0 or null none. */
export function perpSideOf(signal: number | null): PerpSide | null {
  return signal === 1 ? "long" : signal === -1 ? "short" : null;
}
