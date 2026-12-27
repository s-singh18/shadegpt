// One LP evaluation: read the chain → rules → guardrails → venue → receipt → state.
// The chain is the source of truth: the position and the wallet are re-read every evaluation, so
// a rebalance that failed halfway leaves the funds in the wallet and the next evaluation starts
// from there. A transaction sent but not confirmed blocks new actions until it resolves.
import {
  type LpConfig,
  type LpPool,
  type LpPositionSummary,
  type LpReceipt,
  type ReceiptStatus,
  type Violation,
  lpPool,
  lvrEstimate,
  oracleDeviationPct,
  positionValue,
  validateLpAction,
} from "@shade/shared";
import type { LpBalances, LpPositionState, LpSigner, LpTxResult, LpVenue } from "../adapters/lpVenue";
import type { PoolStatsSource } from "../adapters/poolStats";
import { type UsdOracle, usdPrices } from "../adapters/usdOracle";
import { type LpState, type StrategyState, freshLpState, utcDay } from "../state";
import { type SwapLeg, lpBrief } from "./brief";
import { LP_LOOKBACKS_H, type LpPromptInput } from "../llm/lpPrompt";
import type { LpDecisionModel } from "../llm/lpModel";
import { type LpPlan, type PolicyInput, holdPlan, planFromDecision, proposeLpAction, rebalancesToday } from "./policy";

export interface LpDeps {
  venue: LpVenue;
  stats: PoolStatsSource;
  /** Pyth USD prices: what the pool's tokens are worth, and the check on the pool's own price. */
  oracle: UsdOracle;
  /** The position is owned by a local wallet (dev custody): the $50 hard cap applies. */
  localWallet: boolean;
  /** LP_ENGINE=model (dev-only): a local model follows the thesis. Absent: the rules choose. */
  model?: LpDecisionModel | null;
}

export interface LpReceiptFields {
  status: ReceiptStatus;
  note: string | null;
  intentHash: string | null;
  portfolioValueUsd: number;
  lp?: LpReceipt;
  lpViolations?: Violation[];
}

export interface LpEvalContext {
  accountId: string;
  config: LpConfig;
  /** The strategy's brief, which a model engine follows (the rules read only the config). */
  thesis: string;
  state: StrategyState;
  now: number;
  /** The strategy's evaluation interval (the dev override applies), ms. */
  intervalMs: number;
  signer: LpSigner;
  addReceipt: (r: LpReceiptFields) => void;
  /** Pause the strategy with one receipt saying why. */
  standDown: (reason: "blocked" | "failing", status: ReceiptStatus, note: string, valueUsd: number) => void;
}

/** A transaction not confirmed after this long had its blockhash expire: drop it and re-read the chain. */
export const PENDING_TIMEOUT_MS = 3 * 60_000;
/** Fee per transaction, SOL (base fee plus a priority fee), for the dashboard's cost total. */
export const TX_FEE_SOL = 0.00003;
export const LP_STAND_DOWN_AFTER_BLOCKED = 10;
export const LP_STAND_DOWN_AFTER_FAILED = 3;
/** The refusals that concern only a swap: a close refused for these alone closes without its swap. */
const SWAP_RULES = new Set<Violation["rule"]>(["lp_slippage", "lp_fee_reserve"]);


/**
 * USD per whole token A and B. A pool quoted in USDC is valued at its own price (USDC = $1), so
 * sizing always matches the pool; otherwise token A's oracle price, and B through the pool price
 * (SOL/JLP: SOL from Pyth, JLP = SOL ÷ price). null when neither side is priced.
 */
export function usdFor(pool: LpPool, price: number, oracle: Readonly<Record<string, number | undefined>>): { a: number; b: number } | null {
  const known = (s: string) => (s === "USDC" ? 1 : (oracle[s] ?? 0) > 0 ? oracle[s] : undefined);
  const a = known(pool.symbolA);
  const b = known(pool.symbolB);
  if (pool.symbolB === "USDC") return { a: price, b: 1 };
  if (a !== undefined) return { a, b: a / price };
  if (b !== undefined) return { a: price * b, b };
  return null;
}

/** Returns false when nothing was due. */
export async function evaluateLp(c: LpEvalContext, deps: LpDeps): Promise<boolean> {
  const { config, state, now } = c;
  const st: LpState = (state.lp ??= freshLpState());
  const owner = c.signer.publicKey;
  st.wallet = owner;
  const pool = lpPool(config.pool);
  if (!pool) {
    c.standDown("blocked", "paused_blocked", `Pool ${config.pool.slice(0, 8)}… is not on the LP allow-list.`, 0);
    return true;
  }

  // A transaction in flight is checked every tick, not only when an evaluation is due.
  if (st.pendingSignature) {
    const s = await deps.venue.signatureStatus(st.pendingSignature).catch(() => "unknown" as const);
    if (s === "confirmed" || s === "failed" || (st.pendingSince !== null && now - st.pendingSince > PENDING_TIMEOUT_MS)) {
      if (s === "failed") state.consecutiveFailed++;
      st.pendingSignature = null;
      st.pendingSince = null;
    }
  }

  const exitNow = config.mode === "exit" && st.positionMint !== null;
  const due = state.lastEvalAt === null || now - state.lastEvalAt >= c.intervalMs || exitNow;
  if (!due) return false;
  const sinceLast = state.lastEvalAt === null ? 0 : now - state.lastEvalAt;
  state.lastEvalAt = now;

  const poolState = await deps.venue.pool(pool);
  const P = poolState.price;
  const [position, balances, stats, quotes] = await Promise.all([
    deps.venue.position(owner, pool, P),
    deps.venue.balances(owner, pool),
    deps.stats.stats(pool, poolState, config.gateLookbackH),
    deps.oracle.usd([...new Set([pool.symbolA, pool.symbolB, "SOL"])]).catch(() => ({})),
  ]);
  const oracle = usdPrices(quotes);
  const usd = usdFor(pool, P, oracle);
  const deviation = oracleDeviationPct(pool, P, oracle);
  if (!usd) {
    c.addReceipt({ status: "error", note: `No USD price for ${pool.name}; holding.`, intentHash: null, portfolioValueUsd: 0 });
    return true;
  }
  const valueOf = (pos: LpPositionState | null, bal: LpBalances) =>
    (pos ? positionValue(pos.liquidity, P, pos.lowerPrice, pos.upperPrice) * usd.b + pos.feesA * usd.a + pos.feesB * usd.b : 0) + bal.a * usd.a + bal.b * usd.b;

  // Reconcile with the chain.
  if (position) {
    const inRange = P >= position.lowerPrice && P <= position.upperPrice;
    if (inRange && stats && sinceLast > 0) {
      // The arbitrage loss accrues only in range: σ² per bar × bars elapsed, on the position's liquidity.
      const bars = sinceLast / 300_000;
      st.lvrEstimateUsd += lvrEstimate(position.liquidity, P, (stats.varianceSum / stats.bars) * bars) * usd.b;
    }
    st.positionMint = position.mint;
    st.lowerPrice = position.lowerPrice;
    st.upperPrice = position.upperPrice;
    st.outOfRangeSince = inRange ? null : (st.outOfRangeSince ?? now);
  } else if (st.positionMint !== null) {
    st.positionMint = null;
    st.lowerPrice = null;
    st.upperPrice = null;
    st.outOfRangeSince = null;
  }
  if (st.holdA === null && valueOf(position, balances) >= 2) {
    st.holdA = balances.a + (position?.amountA ?? 0);
    st.holdB = balances.b + (position?.amountB ?? 0);
  }

  const input: PolicyInput = { config, pool, price: P, stats, position, balances, usd, state: st, localWallet: deps.localWallet, now };
  let makePlan: (i: PolicyInput) => LpPlan;
  let modelId: string | undefined;
  if (deps.model) {
    // The model sees the ratio over each lookback; the one the config gates on is already read.
    const ratios = {} as LpPromptInput["ratios"];
    let sigma24: number | null = null;
    for (const h of LP_LOOKBACKS_H) {
      const s = h === config.gateLookbackH ? stats : await deps.stats.stats(pool, poolState, h).catch(() => null);
      ratios[h] = s ? s.gateRatio : null;
      if (h === 24) sigma24 = s ? s.dailySigma : null;
    }
    const r = await deps.model.decide({ ...input, thesis: c.thesis, ratios, sigma24 }).catch(() => null);
    modelId = r?.modelId;
    const decision = r?.decision;
    makePlan = (i) => (decision ? planFromDecision(i, decision) : holdPlan(i, "model_invalid", "The model's answer was not a valid LP decision; holding."));
  } else {
    makePlan = proposeLpAction;
  }
  const opens = (p: LpPlan) => (p.action.kind === "OPEN" || p.action.kind === "REBALANCE") && p.action.lowerPrice !== null && p.action.upperPrice !== null && p.budget !== null;
  const quoteRent = (p: LpPlan) =>
    deps.venue.quoteOpenRent(owner, pool, p.action.lowerPrice!, p.action.upperPrice!, p.budget!).catch(() => Number.POSITIVE_INFINITY);
  let plan = makePlan(input);
  if (opens(plan)) {
    const rent = await quoteRent(plan);
    if (Number.isFinite(rent) && rent > 0) {
      // Rent that is never refunded is paid from the wallet's SOL: size the position again with it
      // kept back. The range does not depend on the balances, so the quote still holds; re-quote
      // only if it moved.
      const first = plan.action;
      plan = makePlan({ ...input, unrefundedRentSol: rent });
      if (opens(plan)) {
        const same = plan.action.lowerPrice === first.lowerPrice && plan.action.upperPrice === first.upperPrice;
        plan.action.unrefundedRentSol = same ? rent : await quoteRent(plan);
      }
    } else {
      plan.action.unrefundedRentSol = rent;
    }
  }
  let action = plan.action;
  if (plan.swap) {
    const q = await deps.venue.quoteSwap(owner, pool, plan.swap.aToB, plan.swap.amountIn).catch(() => null);
    action.swapImpactBps = q ? q.impactBps : Number.POSITIVE_INFINITY;
  }
  const gctx = {
    config,
    paused: false, // the loop never evaluates a paused strategy
    localWallet: deps.localWallet,
    now,
    gateRatio: stats?.gateRatio ?? null,
    rebalancesToday: rebalancesToday(st, now),
    outOfRangeSince: st.outOfRangeSince,
    pendingTx: st.pendingSignature !== null,
    oracleDeviationPct: deviation,
    solUsd: pool.symbolA === "SOL" ? usd.a : pool.symbolB === "SOL" ? usd.b : (oracle.SOL ?? null),
  };
  let g = validateLpAction(action, gctx);
  // A close whose only refusal is its swap back to the deposit mix still closes, without the swap.
  let swapRefused: Violation[] = [];
  if (!g.ok && plan.withoutSwap && g.violations.every((v) => SWAP_RULES.has(v.rule))) {
    swapRefused = g.violations;
    plan = plan.withoutSwap;
    action = plan.action;
    g = validateLpAction(action, gctx);
  }

  const value0 = valueOf(position, balances);
  const receiptLp = (status: Parameters<typeof lpBrief>[2], sigs: string[], feesUsd: number, costsUsd: number, swap: SwapLeg = null): LpReceipt => ({
    action: action.kind,
    pool: pool.address,
    lowerPrice: action.lowerPrice,
    upperPrice: action.upperPrice,
    price: P,
    valueUsd: action.valueUsd,
    gateRatio: stats?.gateRatio ?? null,
    feesCollectedUsd: feesUsd,
    costsUsd,
    signatures: sigs.slice(0, 6),
    brief: lpBrief(plan, pool, status, swap),
    oracleDeviationPct: deviation,
    ...(deps.model ? { engine: "model" as const, ...(modelId ? { model: modelId } : {}) } : {}),
  });

  if (action.kind === "HOLD") {
    const brief = lpBrief(plan, pool, "hold");
    st.summary = summarize(pool, P, position, balances, usd, st, stats?.gateRatio ?? null, brief, deviation);
    // A hold writes a receipt only when its reason changes: the log shows changes, not every tick.
    if (plan.code !== st.lastHoldCode) {
      st.lastHoldCode = plan.code;
      c.addReceipt({ status: "hold", note: action.reason, intentHash: null, portfolioValueUsd: value0, lp: receiptLp("hold", [], 0, 0) });
    }
    return true;
  }
  st.lastHoldCode = null;

  if (!g.ok) {
    state.consecutiveBlocked++;
    const brief = lpBrief(plan, pool, "blocked");
    st.summary = summarize(pool, P, position, balances, usd, st, stats?.gateRatio ?? null, brief, deviation);
    c.addReceipt({ status: "blocked", note: g.violations.map((v) => v.message).join(" "), intentHash: null, portfolioValueUsd: value0, lp: receiptLp("blocked", [], 0, 0), lpViolations: g.violations });
    if (state.consecutiveBlocked >= LP_STAND_DOWN_AFTER_BLOCKED) {
      c.standDown("blocked", "paused_blocked", `The limits refused ${state.consecutiveBlocked} LP actions in a row (latest: ${g.violations[0]!.rule}). Adjust the strategy, then resume.`, value0);
    }
    return true;
  }

  const results = await execute(deps.venue, c.signer, pool, config, plan, position);
  const sigs = results.flatMap((r) => r.signatures);
  const swapLeg = results.find((r) => r.step === "swap");
  // A close that went through counts as done even when the swap after it failed: the position is
  // out of the market, which is what the close was for. The receipt says the swap failed.
  const exitSwapFailed = action.kind === "CLOSE" && swapLeg?.status === "failed";
  const failed = results.some((r) => r.status === "failed") && !exitSwapFailed;
  const simulated = !failed && results.some((r) => r.status === "simulated");
  const status: ReceiptStatus = failed ? "failed" : simulated ? "simulated" : "submitted";
  const last = results.at(-1);
  if (!failed && last && last.status === "submitted" && !last.settled && last.signatures.length) {
    st.pendingSignature = last.signatures.at(-1)!;
    st.pendingSince = now;
  }
  const closed = (action.kind === "CLOSE" || action.kind === "REBALANCE") && results[0]?.status === "submitted";
  const feesUsd = closed && position ? position.feesA * usd.a + position.feesB * usd.b : 0;
  const swapCost = swapLeg && swapLeg.status !== "failed" ? action.swapUsd * pool.feeRate : 0;
  const solUsd = pool.symbolA === "SOL" ? usd.a : (oracle.SOL ?? 0);
  const costsUsd = sigs.length * TX_FEE_SOL * solUsd + swapCost;
  if (status !== "simulated") {
    st.feesCollectedUsd += feesUsd;
    st.costsUsd += costsUsd;
  }
  // An open or rebalance that went through, or was simulated, counts toward today's limit.
  const opened = results.find((r) => r.positionMint !== undefined);
  if ((action.kind === "OPEN" || action.kind === "REBALANCE") && (opened || simulated)) {
    const day = utcDay(now);
    st.rebalancesToday = rebalancesToday(st, now) + 1;
    st.rebalancesDay = day;
  }
  if (!failed || opened) st.lastActionAt = now;
  if (opened && opened.status === "submitted") {
    st.positionMint = opened.positionMint!;
    st.lowerPrice = action.lowerPrice;
    st.upperPrice = action.upperPrice;
    st.openedAt = now;
    st.outOfRangeSince = null;
    if (action.kind === "OPEN") {
      st.feesAtEntryUsd = st.feesCollectedUsd;
      st.lvrAtEntryUsd = st.lvrEstimateUsd;
    }
  } else if (closed) {
    st.positionMint = null;
    st.lowerPrice = null;
    st.upperPrice = null;
    st.outOfRangeSince = null;
  }

  // Re-read the chain for the dashboard after a real action.
  let pos2 = position;
  let bal2 = balances;
  if (status === "submitted" || (failed && sigs.length)) {
    [pos2, bal2] = await Promise.all([deps.venue.position(owner, pool, P), deps.venue.balances(owner, pool)]).catch(() => [position, balances] as const);
  }
  const txStatus = failed ? "failed" : simulated ? "simulated" : "submitted";
  const swap: SwapLeg =
    action.kind !== "CLOSE" ? null
    : swapRefused.length ? "refused"
    : !plan.swap ? null
    : !swapLeg ? "skipped"
    : swapLeg.status === "failed" ? "failed"
    : "done";
  const brief = lpBrief(plan, pool, txStatus, swap);
  st.summary = summarize(pool, P, pos2, bal2, usd, st, stats?.gateRatio ?? null, brief, deviation);
  const notes = [
    ...results.map((r) => (r.status === "failed" && r.step === "swap" && exitSwapFailed ? `The swap back to the deposit mix failed: ${r.note ?? "no reason given"}` : r.note)),
    swapRefused.length ? `The swap back to the deposit mix was refused, so the tokens stay as the position left them: ${swapRefused.map((v) => v.message).join(" ")}` : null,
  ].filter(Boolean);
  const note = failed ? results.find((r) => r.status === "failed")?.note ?? "An LP transaction failed." : notes.join(" ") || null;
  c.addReceipt({ status, note, intentHash: sigs.at(-1) ?? null, portfolioValueUsd: valueOf(pos2, bal2), lp: receiptLp(txStatus, sigs, feesUsd, costsUsd, swap) });

  if (failed) {
    state.consecutiveFailed++;
    if (state.consecutiveFailed >= LP_STAND_DOWN_AFTER_FAILED) {
      c.standDown("failing", "paused_failing", `LP transactions failed ${state.consecutiveFailed} times in a row, so the agent paused. Check the LP wallet, then resume.`, valueOf(pos2, bal2));
    }
  } else {
    state.consecutiveFailed = 0;
    state.consecutiveBlocked = 0;
  }
  return true;
}

type Leg = LpTxResult & { step: "close" | "swap" | "open" };

/**
 * Carry out a plan step by step, stopping at the first failure (funds stay in the wallet). The
 * steps after a close spend what the close returns, so they run only once the close has settled on
 * chain: after a simulated close (execution off) or one sent but not yet confirmed, they wait.
 */
async function execute(venue: LpVenue, signer: LpSigner, pool: LpPool, config: LpConfig, plan: LpPlan, position: LpPositionState | null): Promise<Leg[]> {
  const out: Leg[] = [];
  const slip = config.maxSwapSlippageBps;
  const a = plan.action;
  if ((a.kind === "CLOSE" || a.kind === "REBALANCE") && position) {
    const r: Leg = { ...(await venue.close(signer, pool, position.mint, slip)), step: "close" };
    out.push(r);
    if (r.status === "failed") return out;
    const more = a.kind === "REBALANCE" || plan.swap !== null;
    if (more && (r.status === "simulated" || !r.settled)) {
      const why = r.status === "simulated" ? "not simulated: they spend what the close would return" : "wait for the close to confirm";
      r.note = [r.note, `The steps after the close ${why}.`].filter(Boolean).join(" ");
      return out;
    }
    if (a.kind === "CLOSE") {
      if (plan.swap) out.push({ ...(await venue.swap(signer, pool, plan.swap.aToB, plan.swap.amountIn, slip)), step: "swap" });
      return out;
    }
  }
  if (a.kind === "OPEN" || a.kind === "REBALANCE") {
    if (plan.swap) {
      const r: Leg = { ...(await venue.swap(signer, pool, plan.swap.aToB, plan.swap.amountIn, slip)), step: "swap" };
      out.push(r);
      if (r.status === "failed") return out;
    }
    out.push({ ...(await venue.open(signer, pool, a.lowerPrice!, a.upperPrice!, plan.budget!, slip)), step: "open" });
  }
  return out;
}

export function summarize(
  pool: LpPool,
  price: number,
  position: LpPositionState | null,
  balances: LpBalances,
  usd: { a: number; b: number },
  st: LpState,
  gateRatio: number | null,
  brief: string,
  oracleDeviation: number | null = null,
): LpPositionSummary {
  const posValue = position ? positionValue(position.liquidity, price, position.lowerPrice, position.upperPrice) * usd.b : 0;
  const owed = position ? position.feesA * usd.a + position.feesB * usd.b : 0;
  return {
    pool: pool.address,
    poolName: pool.name,
    position: position?.mint ?? null,
    lowerPrice: position?.lowerPrice ?? null,
    upperPrice: position?.upperPrice ?? null,
    price,
    inRange: position ? price >= position.lowerPrice && price <= position.upperPrice : false,
    valueUsd: posValue + owed,
    walletValueUsd: balances.a * usd.a + balances.b * usd.b,
    feesEarnedUsd: st.feesCollectedUsd + owed,
    lvrEstimateUsd: st.lvrEstimateUsd,
    costsUsd: st.costsUsd,
    gateRatio,
    holdValueUsd: st.holdA !== null && st.holdB !== null ? st.holdA * usd.a + st.holdB * usd.b : null,
    oracleDeviationPct: oracleDeviation,
    brief: brief.slice(0, 400),
  };
}
