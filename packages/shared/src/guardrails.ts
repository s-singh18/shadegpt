// The deterministic guardrail layer. The LLM proposes a trade; this decides whether it may be
// signed. It is pure (no I/O, no clock reads, no randomness) so the enclave, the tests and the
// browser's lever preview all run exactly the same checks.
//
// Over-limit trades are REJECTED, never clamped down: a clamp would let the model anchor high and
// still get a trade through.
import { z } from "zod";
import { ASSETS, Asset, type Amounts, portfolioValueUsd } from "./assets";
import type { AgentDecision } from "./decision";
import { AUTOPILOT_HARD_CAP_USD, type Levers, effectiveMaxTradesPerDay, effectiveMinTradeGapMin } from "./levers";
import { rangeHalfWidthPct } from "./clmm";
import {
  LP_FEE_RESERVE_SOL,
  LP_LOCAL_WALLET_CAP_USD,
  LP_UNREFUNDED_RENT_ALLOWANCE_SOL,
  type LpAction,
  type LpConfig,
  lpPool,
} from "./lp";

export const GuardrailRule = z.enum([
  "paused",
  "drawdown",
  "asset_not_allowed",
  "same_asset",
  "no_price",
  "insufficient_balance",
  "max_trade",
  "autopilot_cap",
  "reserve_floor",
  "max_allocation",
  "quote_missing",
  "quote_mismatch",
  "quote_expired",
  "slippage",
  "trade_limit",
  "daily_trade_limit",
  "trade_spacing",
  "autopilot_no_limit",
  // LP strategies (validateLpAction)
  "lp_pool_not_allowed",
  "lp_exit_mode",
  "lp_pending_tx",
  "lp_position_cap",
  "lp_local_hard_cap",
  "lp_range_too_narrow",
  "lp_gate_closed",
  "lp_recentre_wait",
  "lp_daily_rebalance_limit",
  "lp_slippage",
  "lp_fee_reserve",
  "lp_unrefunded_rent",
]);
export type GuardrailRule = z.infer<typeof GuardrailRule>;

export const Violation = z.object({ rule: GuardrailRule, message: z.string() });
export type Violation = z.infer<typeof Violation>;

export const CheckedTrade = z.object({
  fromAsset: Asset,
  toAsset: Asset,
  amountUsd: z.number(),
  /** Amount of fromAsset to sell, in human units. */
  amountIn: z.number(),
});
export type CheckedTrade = z.infer<typeof CheckedTrade>;

export const GuardrailResult = z.object({
  ok: z.boolean(),
  violations: z.array(Violation),
  trade: CheckedTrade.nullable(),
});
export type GuardrailResult = z.infer<typeof GuardrailResult>;

/** What the guardrails need to know about a solver quote. */
export interface QuoteFacts {
  fromAsset: Asset;
  toAsset: Asset;
  amountInUsd: number;
  amountOutUsd: number;
  /** ms since epoch after which the quote can't be used. */
  expiresAt: number;
}

export interface GuardrailContext {
  levers: Levers;
  /** Confidential balances, human units. */
  balances: Amounts;
  /** USD per unit. */
  prices: Amounts;
  /** Agent paused (by the user or by an earlier drawdown breach). */
  paused: boolean;
  /** Portfolio value at the start of the UTC day; null on the first evaluation. */
  dayStartValueUsd: number | null;
  quote: QuoteFacts | null;
  /** Without a quote the slippage/expiry checks can't run: the agent always requires one. */
  requireQuote: boolean;
  now: number;
  /** Trades this strategy has ever executed, for levers.maxLifetimeTrades. */
  lifetimeTrades: number;
  /** Trades executed (or simulated) this UTC day, for the daily cap. */
  tradesToday: number;
  /** When the last trade executed (or was simulated); null if never. */
  lastTradeAt: number | null;
  /** A deterministic stop-loss / take-profit exit: exempt from spacing, never from the daily cap. */
  exit: boolean;
}

const EPS = 1e-9;
const usd = (n: number) => `$${n.toFixed(2)}`;

export function drawdownPct(dayStartValueUsd: number | null, valueUsd: number): number {
  if (!dayStartValueUsd || dayStartValueUsd <= 0) return 0;
  return Math.max(0, ((dayStartValueUsd - valueUsd) / dayStartValueUsd) * 100);
}

export function drawdownBreached(levers: Pick<Levers, "maxDailyDrawdownPct">, dayStartValueUsd: number | null, valueUsd: number): boolean {
  return drawdownPct(dayStartValueUsd, valueUsd) >= levers.maxDailyDrawdownPct;
}

/** Price impact of a quote in basis points (what you lose between USD in and USD out). */
export function priceImpactBps(amountInUsd: number, amountOutUsd: number): number {
  if (amountInUsd <= 0) return 0;
  return Math.max(0, ((amountInUsd - amountOutUsd) / amountInUsd) * 10_000);
}

/** Autopilot without a lifetime trade cap: refused, and the agent stands down rather than evaluate it. */
export function autopilotNeedsLimit(levers: Pick<Levers, "autonomy" | "maxLifetimeTrades">): boolean {
  return levers.autonomy === "autopilot" && levers.maxLifetimeTrades === undefined;
}

export function validateDecision(decision: AgentDecision, ctx: GuardrailContext): GuardrailResult {
  const { levers, balances, prices } = ctx;
  const value = portfolioValueUsd(balances, prices);

  // 1. Pause and drawdown stop everything, HOLD included (the caller pauses on a breach).
  if (ctx.paused) return fail([{ rule: "paused", message: "Agent is paused." }]);
  if (drawdownBreached(levers, ctx.dayStartValueUsd, value)) {
    const dd = drawdownPct(ctx.dayStartValueUsd, value);
    return fail([{ rule: "drawdown", message: `Daily drawdown ${dd.toFixed(2)}% reached the ${levers.maxDailyDrawdownPct}% limit.` }]);
  }

  // 2. Holding is always allowed.
  if (decision.action === "HOLD") return { ok: true, violations: [], trade: null };

  const from = decision.fromAsset;
  const to = decision.toAsset;
  const amountUsd = decision.amountUsd;
  if (from === null || to === null || amountUsd === null) {
    return fail([{ rule: "asset_not_allowed", message: "SWAP is missing fromAsset, toAsset or amountUsd." }]);
  }

  const v: Violation[] = [];

  // The strategy's own lifetime trade limit: once reached, no further swap is signed.
  if (levers.maxLifetimeTrades !== undefined && ctx.lifetimeTrades >= levers.maxLifetimeTrades) {
    v.push({ rule: "trade_limit", message: `This strategy has executed ${ctx.lifetimeTrades} of its ${levers.maxLifetimeTrades} allowed trades.` });
  }
  // Autopilot must have a lifetime cap. The browser refuses to seal without one; this catches
  // strategies sealed before that rule existed.
  if (autopilotNeedsLimit(levers)) {
    v.push({ rule: "autopilot_no_limit", message: "Autopilot requires Max trades. Edit the strategy and set it." });
  }
  // Frequency: a strategy can never trade on every evaluation indefinitely.
  const perDay = effectiveMaxTradesPerDay(levers);
  if (ctx.tradesToday >= perDay) {
    v.push({ rule: "daily_trade_limit", message: `${ctx.tradesToday} of ${perDay} trades allowed today already executed.` });
  }
  const gapMin = effectiveMinTradeGapMin(levers);
  if (!ctx.exit && ctx.lastTradeAt !== null && ctx.now - ctx.lastTradeAt < gapMin * 60_000) {
    const waitMin = Math.ceil((gapMin * 60_000 - (ctx.now - ctx.lastTradeAt)) / 60_000);
    v.push({ rule: "trade_spacing", message: `Last trade was under ${gapMin} min ago; next trade allowed in ${waitMin} min.` });
  }

  // 3. Assets.
  for (const a of [from, to]) {
    if (!levers.allowedAssets.includes(a)) v.push({ rule: "asset_not_allowed", message: `${a} is not in the allowed assets.` });
  }
  if (from === to) v.push({ rule: "same_asset", message: "fromAsset and toAsset are the same." });
  if (!(prices[from] > 0) || !(prices[to] > 0)) {
    v.push({ rule: "no_price", message: `No USD price for ${prices[from] > 0 ? to : from}.` });
    return fail(v);
  }
  const amountIn = amountUsd / prices[from];
  if (amountIn > balances[from] + EPS) {
    v.push({
      rule: "insufficient_balance",
      message: `Needs ${amountIn.toPrecision(6)} ${from}, balance is ${balances[from].toPrecision(6)}.`,
    });
  }

  // 4. Size. Over the limit is rejected, not clamped.
  if (amountUsd > levers.maxTradeUsd + EPS) {
    v.push({ rule: "max_trade", message: `${usd(amountUsd)} is over the ${usd(levers.maxTradeUsd)} max trade size.` });
  }
  if (levers.autonomy === "autopilot" && amountUsd > AUTOPILOT_HARD_CAP_USD + EPS) {
    v.push({ rule: "autopilot_cap", message: `Autopilot trades are capped at ${usd(AUTOPILOT_HARD_CAP_USD)}.` });
  }

  // 5. Reserve floor: USDC that may never be spent.
  if (from === "USDC" && balances.USDC - amountUsd < levers.reserveFloorUsdc - EPS) {
    v.push({
      rule: "reserve_floor",
      message: `Would leave ${usd(balances.USDC - amountUsd)} USDC, under the ${usd(levers.reserveFloorUsdc)} reserve floor.`,
    });
  }

  // 6/7. Quote: present, for this trade, unexpired, within slippage.
  const q = ctx.quote;
  if (!q) {
    if (ctx.requireQuote) v.push({ rule: "quote_missing", message: "No solver quote for this trade." });
  } else {
    if (q.fromAsset !== from || q.toAsset !== to) v.push({ rule: "quote_mismatch", message: "Quote is for a different pair." });
    if (Math.abs(q.amountInUsd - amountUsd) > Math.max(1, amountUsd * 0.02)) {
      v.push({ rule: "quote_mismatch", message: `Quote input ${usd(q.amountInUsd)} doesn't match the trade's ${usd(amountUsd)}.` });
    }
    if (q.expiresAt <= ctx.now) v.push({ rule: "quote_expired", message: "Quote has expired." });
    const impact = priceImpactBps(q.amountInUsd, q.amountOutUsd);
    if (impact > levers.maxSlippageBps + EPS) {
      v.push({ rule: "slippage", message: `Price impact ${impact.toFixed(0)} bps is over the ${levers.maxSlippageBps} bps limit.` });
    }
  }

  // 6. Allocation after the trade, from the quote's numbers when there is one.
  const inUsd = q?.amountInUsd ?? amountUsd;
  const outUsd = q?.amountOutUsd ?? amountUsd;
  const totalAfter = value - inUsd + outUsd;
  const toAfter = balances[to] * prices[to] + outUsd;
  const toPct = totalAfter > 0 ? (toAfter / totalAfter) * 100 : 100;
  if (toPct > levers.maxAllocationPct[to] + EPS) {
    v.push({
      rule: "max_allocation",
      message: `${to} would be ${toPct.toFixed(1)}% of the portfolio, over its ${levers.maxAllocationPct[to]}% limit.`,
    });
  }

  if (v.length) return fail(v);
  return { ok: true, violations: [], trade: { fromAsset: from, toAsset: to, amountUsd, amountIn } };
}

// ---- LP strategies ------------------------------------------------------------------------------

export interface LpGuardrailContext {
  config: LpConfig;
  paused: boolean;
  /** The position is owned by a local wallet (dev custody): LP_LOCAL_WALLET_CAP_USD applies. */
  localWallet: boolean;
  now: number;
  /** Trailing fees/LVR over config.gateLookbackH; null when the stats could not be read. */
  gateRatio: number | null;
  /** Opens and rebalances this UTC day. */
  rebalancesToday: number;
  /** When the price left the current position's range; null when in range or out of the market. */
  outOfRangeSince: number | null;
  /** A transaction the agent sent is not yet confirmed or failed. */
  pendingTx: boolean;
}

export interface LpGuardrailResult {
  ok: boolean;
  violations: Violation[];
}

/**
 * The LP limits, checked before anything is signed. Over-limit actions are REJECTED, never shrunk;
 * every violation is reported together. HOLD is always allowed. A CLOSE is allowed whenever the
 * strategy is in exit mode (the user asked to leave), even when paused or with the gate closed.
 */
export function validateLpAction(action: LpAction, ctx: LpGuardrailContext): LpGuardrailResult {
  const { config } = ctx;
  const exitClose = action.kind === "CLOSE" && config.mode === "exit";
  if (ctx.paused && !exitClose) return { ok: false, violations: [{ rule: "paused", message: "Agent is paused." }] };
  if (action.kind === "HOLD") return { ok: true, violations: [] };

  const v: Violation[] = [];
  if (action.pool !== config.pool || !lpPool(action.pool)) {
    v.push({ rule: "lp_pool_not_allowed", message: `Pool ${action.pool.slice(0, 8)}… is not this strategy's allowed pool.` });
  }
  if (ctx.pendingTx) v.push({ rule: "lp_pending_tx", message: "An earlier transaction is not yet confirmed." });

  if (action.kind === "OPEN" || action.kind === "REBALANCE") {
    if (config.mode === "exit") v.push({ rule: "lp_exit_mode", message: "The strategy is set to exit: no new position." });
    if (action.valueUsd > config.maxPositionUsd + EPS) {
      v.push({ rule: "lp_position_cap", message: `${usd(action.valueUsd)} is over the ${usd(config.maxPositionUsd)} position cap.` });
    }
    if (ctx.localWallet && action.valueUsd > LP_LOCAL_WALLET_CAP_USD + EPS) {
      v.push({ rule: "lp_local_hard_cap", message: `A local-wallet position is capped at ${usd(LP_LOCAL_WALLET_CAP_USD)}.` });
    }
    const lo = action.lowerPrice;
    const hi = action.upperPrice;
    if (lo === null || hi === null || !(hi > lo)) {
      v.push({ rule: "lp_range_too_narrow", message: "The range is missing or empty." });
    } else {
      const half = rangeHalfWidthPct(lo, hi);
      if (half < config.minRangeWidthPct - EPS) {
        v.push({ rule: "lp_range_too_narrow", message: `±${half.toFixed(2)}% is narrower than the ±${config.minRangeWidthPct}% minimum.` });
      }
    }
    // Opening needs the gate open; recentring while in the market needs it above the leave level.
    const need = action.kind === "OPEN" ? config.gateEnter : config.gateLeave;
    if (ctx.gateRatio === null) {
      v.push({ rule: "lp_gate_closed", message: "No fees/LVR reading: the pool's stats could not be read." });
    } else if (ctx.gateRatio < need - EPS) {
      v.push({ rule: "lp_gate_closed", message: `Fees/LVR ${ctx.gateRatio.toFixed(2)} is under ${need}.` });
    }
    if (action.kind === "REBALANCE") {
      const waitMs = config.recentreWaitMin * 60_000;
      if (ctx.outOfRangeSince === null || ctx.now - ctx.outOfRangeSince < waitMs) {
        v.push({ rule: "lp_recentre_wait", message: `Recentring needs the price out of range for ${config.recentreWaitMin} min.` });
      }
    }
    if (ctx.rebalancesToday >= config.maxRebalancesPerDay) {
      v.push({ rule: "lp_daily_rebalance_limit", message: `${ctx.rebalancesToday} of ${config.maxRebalancesPerDay} opens and rebalances today already done.` });
    }
    if (action.unrefundedRentSol > LP_UNREFUNDED_RENT_ALLOWANCE_SOL + EPS) {
      v.push({ rule: "lp_unrefunded_rent", message: `The range needs ${action.unrefundedRentSol.toFixed(4)} SOL of rent that is never refunded.` });
    }
  }
  // Any swap the action carries (an open's or a rebalance's, or a close's swap back to the deposit
  // mix) must stay inside the impact limit and leave the fee reserve. A plain close swaps nothing
  // and is never refused for the reserve: closing only adds tokens to the wallet.
  if (action.kind !== "CLOSE" || action.swapUsd > 0) {
    if (action.swapUsd > 0 && action.swapImpactBps > config.maxSwapSlippageBps + EPS) {
      v.push({ rule: "lp_slippage", message: `Swap impact ${action.swapImpactBps.toFixed(0)} bps is over the ${config.maxSwapSlippageBps} bps limit.` });
    }
    if (action.solLeftAfter < LP_FEE_RESERVE_SOL - EPS) {
      v.push({ rule: "lp_fee_reserve", message: `Would leave ${action.solLeftAfter.toFixed(4)} SOL, under the ${LP_FEE_RESERVE_SOL} SOL kept for fees.` });
    }
  }
  return v.length ? { ok: false, violations: v } : { ok: true, violations: [] };
}

function fail(violations: Violation[]): GuardrailResult {
  return { ok: false, violations, trade: null };
}

/** Current allocation of each asset, in percent of portfolio value. */
export function allocationPct(balances: Amounts, prices: Amounts): Amounts {
  const total = portfolioValueUsd(balances, prices);
  const out = { USDC: 0, NEAR: 0, ETH: 0, SOL: 0 } as Amounts;
  for (const a of ASSETS) out[a] = total > 0 ? ((balances[a] * prices[a]) / total) * 100 : 0;
  return out;
}
