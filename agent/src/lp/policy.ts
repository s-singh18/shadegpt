// The LP Manager's rules: pure, deterministic, no I/O. They choose the action; validateLpAction
// (packages/shared/src/guardrails.ts) decides whether it may be signed. The defaults come from the
// 2026-12-26 backtests (docs/lp-strategy-research.md): provide while trailing fees beat the
// estimated arbitrage loss, keep the current state between the leave and enter levels, recentre
// only after the price has stayed out of range for a while.
import {
  HOLD_LP,
  LP_FEE_RESERVE_SOL,
  LP_LOCAL_WALLET_CAP_USD,
  type LpAction,
  type LpConfig,
  type LpDecision,
  type LpPool,
  decisionRange,
  lpPositionRentSol,
  shareInA,
  symmetricRange,
} from "@shade/shared";
import type { LpBalances, LpPositionState } from "../adapters/lpVenue";
import type { PoolStats } from "../adapters/poolStats";
import { utcDay, type LpState } from "../state";

/** SOL kept on top of the fee reserve when sizing, so rounding never trips lp_fee_reserve. */
export const SIZING_MARGIN_SOL = 0.005;
/** Below this a position is not worth the transactions, USD. */
export const MIN_POSITION_USD = 2;

export interface PolicyInput {
  config: LpConfig;
  pool: LpPool;
  price: number;
  stats: PoolStats | null;
  position: LpPositionState | null;
  balances: LpBalances;
  /** USD per whole token A and token B. */
  usd: { a: number; b: number };
  state: LpState;
  localWallet: boolean;
  now: number;
  /**
   * Rent the open would spend on accounts that are never refunded, SOL (the venue's quote): kept
   * back from what the position is sized from. evaluateLp quotes it for the planned range, then
   * plans again with it.
   */
  unrefundedRentSol?: number;
}

/** What to do, plus how to carry it out (the swap that reaches the range's ratio, and the budget). */
export interface LpPlan {
  action: LpAction;
  /** A short machine code for the reason (receipts, the hold-dedupe, tests). */
  code: string;
  swap: { aToB: boolean; amountIn: number } | null;
  /** Token amounts to open with, after the swap. */
  budget: { a: number; b: number } | null;
  /**
   * A close that swaps back to the deposit mix carries the same close without the swap. If the
   * limits refuse only the swap (impact, fee reserve), the agent still closes, without it: leaving
   * the market is never blocked by the optional swap after it.
   */
  withoutSwap?: LpPlan;
}

export const holdPlan = (i: PolicyInput, code: string, reason: string): LpPlan => ({
  action: HOLD_LP(i.pool.address, reason, i.balances.sol),
  code,
  swap: null,
  budget: null,
});

/** The range half-width the strategy asks for: fixed, or k × daily σ bounded by min and the fixed width × 4. */
export function targetWidthPct(config: LpConfig, stats: PoolStats | null): number {
  if (config.sigmaK === undefined || !stats) return config.rangeWidthPct;
  const w = config.sigmaK * stats.dailySigma * 100;
  return Math.min(Math.max(w, config.minRangeWidthPct), Math.max(config.rangeWidthPct * 4, config.minRangeWidthPct));
}

export function rebalancesToday(state: LpState, now: number): number {
  return state.rebalancesDay === utcDay(now) ? state.rebalancesToday : 0;
}

export function proposeLpAction(i: PolicyInput): LpPlan {
  const { config, position, stats, price } = i;

  if (config.mode === "exit") {
    if (position) return close(i, "exit", "Exit requested: closing the position and keeping the tokens in the wallet.");
    return holdPlan(i, "exit_done", "Exit requested and no position is open.");
  }
  if (i.state.pendingSignature) return holdPlan(i, "pending", "Waiting for the last transaction to confirm.");
  if (!stats) return holdPlan(i, "no_stats", "The pool's stats could not be read, so the agent holds: no change on a missing signal.");
  const R = stats.gateRatio;
  const today = rebalancesToday(i.state, i.now);

  if (!position) {
    if (R < config.gateEnter) return holdPlan(i, "gate_closed", `Fees ran ${R.toFixed(2)}× the arbitrage loss over ${config.gateLookbackH} h, under the ${config.gateEnter} needed to provide.`);
    if (today >= config.maxRebalancesPerDay) return holdPlan(i, "daily_limit", `${today} of ${config.maxRebalancesPerDay} opens and rebalances used today.`);
    return openAround(i, "OPEN", "open", { a: i.balances.a, b: i.balances.b }, `Fees ran ${R.toFixed(2)}× the arbitrage loss over ${config.gateLookbackH} h, at or over the ${config.gateEnter} needed.`);
  }

  if (R < config.gateLeave) return close(i, "gate_left", `Fees fell to ${R.toFixed(2)}× the arbitrage loss, under the ${config.gateLeave} to stay in.`, true);
  const inRange = price >= position.lowerPrice && price <= position.upperPrice;
  if (inRange) return holdPlan(i, "in_range", `In range; fees at ${R.toFixed(2)}× the arbitrage loss.`);
  const since = i.state.outOfRangeSince;
  const waited = since === null ? 0 : (i.now - since) / 60_000;
  if (waited < config.recentreWaitMin) {
    return holdPlan(i, "out_waiting", `Out of range for ${Math.floor(waited)} of the ${config.recentreWaitMin} min before recentring.`);
  }
  if (today >= config.maxRebalancesPerDay) return holdPlan(i, "daily_limit", `Out of range, but ${today} of ${config.maxRebalancesPerDay} opens and rebalances are used today.`);
  // After the close the wallet holds its own tokens plus the position's, fees included.
  const budget = { a: i.balances.a + position.amountA + position.feesA, b: i.balances.b + position.amountB + position.feesB };
  return openAround(i, "REBALANCE", "rebalance", budget, `Out of range for ${Math.floor(waited)} min (wait ${config.recentreWaitMin}); recentring with fees at ${R.toFixed(2)}×.`);
}

function close(i: PolicyInput, code: string, reason: string, toDepositMix = false): LpPlan {
  const p = i.position!;
  const solAfter = i.balances.sol + (i.pool.symbolA === "SOL" ? p.amountA + p.feesA : 0);
  const plain: LpPlan = {
    action: { ...HOLD_LP(i.pool.address, reason, solAfter), kind: "CLOSE", lowerPrice: p.lowerPrice, upperPrice: p.upperPrice },
    code,
    swap: null,
    budget: null,
  };
  if (!toDepositMix || i.config.exitMix === "keep") return plain;
  // After the close the wallet holds its own tokens plus the position's, fees included.
  const after = { a: i.balances.a + p.amountA + p.feesA, b: i.balances.b + p.amountB + p.feesB };
  const swap = depositMixSwap(i, after);
  if (!swap) return plain;
  const sym = swap.aToB ? `${i.pool.symbolA} to ${i.pool.symbolB}` : `${i.pool.symbolB} to ${i.pool.symbolA}`;
  return {
    action: {
      ...plain.action,
      swapUsd: swap.usd,
      solLeftAfter: i.pool.symbolA === "SOL" && swap.aToB ? solAfter - swap.amountIn : solAfter,
      reason: `${reason} Then swapping $${swap.usd.toFixed(2)} of ${sym}, back to the deposit's mix.`.slice(0, 400),
    },
    code,
    swap: { aToB: swap.aToB, amountIn: swap.amountIn },
    budget: null,
    withoutSwap: plain,
  };
}

/**
 * The swap that brings `after` (what the wallet will hold) back to the held deposit's token mix at
 * today's prices: the share of value in token A that holding the deposit would have now. Null when
 * the deposit is not known yet or the swap is under $0.50. When token A is SOL the swap never
 * spends into the fee reserve.
 */
export function depositMixSwap(i: PolicyInput, after: { a: number; b: number }): { aToB: boolean; amountIn: number; usd: number } | null {
  const { holdA, holdB } = i.state;
  const { usd } = i;
  if (holdA === null || holdB === null) return null;
  const held = holdA * usd.a + holdB * usd.b;
  const value = after.a * usd.a + after.b * usd.b;
  if (!(held > 0) || !(value > 0)) return null;
  const targetA = ((holdA * usd.a) / held) * (value / usd.a);
  let aToB: boolean;
  let amountIn: number;
  if (after.a > targetA) {
    aToB = true;
    const spendable = i.pool.symbolA === "SOL" ? after.a - (LP_FEE_RESERVE_SOL + SIZING_MARGIN_SOL) : after.a;
    amountIn = Math.min(after.a - targetA, spendable);
  } else {
    aToB = false;
    amountIn = Math.min(((targetA - after.a) * usd.a) / usd.b, after.b);
  }
  const swapUsd = amountIn * (aToB ? usd.a : usd.b);
  return amountIn > 0 && swapUsd >= 0.5 ? { aToB, amountIn, usd: swapUsd } : null;
}

/**
 * Size and plan a new range around the price from `funds` (what the wallet will hold before the
 * swap). The position is sized at or under the cap and leaves the fee reserve; the guardrails
 * still reject anything over a limit.
 */
function openAround(
  i: PolicyInput,
  kind: "OPEN" | "REBALANCE",
  code: string,
  funds: { a: number; b: number },
  reason: string,
  range?: { lower: number; upper: number },
): LpPlan {
  const { config, pool, price, usd } = i;
  const { lower, upper } = range ?? symmetricRange(price, targetWidthPct(config, i.stats));
  // The position's rent (Meteora: about 0.042 SOL, refunded on close) and any rent that is never
  // refunded come out of the same SOL as fees.
  const reserve = LP_FEE_RESERVE_SOL + SIZING_MARGIN_SOL + lpPositionRentSol(pool) + (i.unrefundedRentSol ?? 0);
  const solIsA = pool.symbolA === "SOL";
  // SOL needed for fees comes out of token A when A is SOL; otherwise the wallet must hold it apart.
  const spendA = solIsA ? Math.max(0, funds.a - reserve) : funds.a;
  if (!solIsA && i.balances.sol < reserve) return holdPlan(i, "no_fee_sol", `The wallet needs ${reserve} SOL for fees before it can provide.`);
  const cap = Math.min(config.maxPositionUsd, i.localWallet ? LP_LOCAL_WALLET_CAP_USD : Infinity);
  // 1% under the cap: the swap's fee and price moves between sizing and signing must not push it over.
  const value = Math.min(cap * 0.99, spendA * usd.a + funds.b * usd.b);
  if (value < MIN_POSITION_USD) {
    return holdPlan(i, "unfunded", `The LP wallet holds $${(spendA * usd.a + funds.b * usd.b).toFixed(2)} to provide; fund it to open.`);
  }
  const share = shareInA(price, lower, upper);
  const needA = (share * value) / usd.a;
  const needB = ((1 - share) * value) / usd.b;
  let swap: LpPlan["swap"] = null;
  let swapUsd = 0;
  let a = spendA;
  let b = funds.b;
  if (b < needB && a > needA) {
    const amountIn = Math.min(a - needA, ((needB - b) * usd.b) / usd.a / (1 - pool.feeRate));
    swap = { aToB: true, amountIn };
    swapUsd = amountIn * usd.a;
    a -= amountIn;
    b += (amountIn * usd.a * (1 - pool.feeRate)) / usd.b;
  } else if (a < needA && b > needB) {
    const amountIn = Math.min(b - needB, ((needA - a) * usd.a) / usd.b / (1 - pool.feeRate));
    swap = { aToB: false, amountIn };
    swapUsd = amountIn * usd.b;
    b -= amountIn;
    a += (amountIn * usd.b * (1 - pool.feeRate)) / usd.a;
  }
  const budget = { a: Math.min(a, needA), b: Math.min(b, needB) };
  const solLeftAfter = solIsA ? funds.a - (spendA - a) - budget.a : i.balances.sol;
  return {
    action: {
      kind,
      pool: pool.address,
      lowerPrice: lower,
      upperPrice: upper,
      valueUsd: budget.a * usd.a + budget.b * usd.b,
      swapUsd,
      swapImpactBps: 0, // filled from the venue's quote before the guardrails run
      solLeftAfter,
      unrefundedRentSol: 0, // filled from the venue's quote before the guardrails run
      reason,
    },
    code,
    swap: swapUsd >= 0.5 ? swap : null, // a few cents is not worth a transaction
    budget,
  };
}

/**
 * LP_ENGINE=model: turn the model's decision into a plan with the same sizing as the rules. The
 * model chooses the action and the range; how much to provide and the swap that reaches the range's
 * ratio stay in code, and validateLpAction checks the result exactly like the rules' output. An
 * action that does not fit the chain's state (OPEN over an open position, REBALANCE or CLOSE with
 * none) is a hold with its own code, never a different action.
 */
export function planFromDecision(i: PolicyInput, d: LpDecision): LpPlan {
  const why = d.thesisConditionsMet.length ? d.thesisConditionsMet.join("; ") : d.reasoning.slice(0, 200);
  const { position } = i;
  if (d.action === "HOLD") return holdPlan(i, "model_hold", `Model: hold. ${why}`.slice(0, 300));
  if (d.action === "CLOSE") {
    return position ? close(i, "model_close", `Model: close. ${why}`.slice(0, 300), true) : holdPlan(i, "model_mismatch", "Model chose CLOSE with no position open; holding.");
  }
  if (d.rangeLowerPct === null || d.rangeUpperPct === null) return holdPlan(i, "model_mismatch", `Model chose ${d.action} without a range; holding.`);
  const range = decisionRange(i.price, d.rangeLowerPct, d.rangeUpperPct);
  if (d.action === "OPEN") {
    if (position) return holdPlan(i, "model_mismatch", "Model chose OPEN while a position is open; holding.");
    return openAround(i, "OPEN", "model_open", { a: i.balances.a, b: i.balances.b }, `Model: open. ${why}`.slice(0, 300), range);
  }
  if (!position) return holdPlan(i, "model_mismatch", "Model chose REBALANCE with no position open; holding.");
  const budget = { a: i.balances.a + position.amountA + position.feesA, b: i.balances.b + position.amountB + position.feesB };
  return openAround(i, "REBALANCE", "model_rebalance", budget, `Model: rebalance. ${why}`.slice(0, 300), range);
}
