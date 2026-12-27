import { describe, expect, it } from "vitest";
import {
  HOLD_LP,
  LP_FEE_RESERVE_SOL,
  LP_LOCAL_WALLET_CAP_USD,
  LP_POOLS,
  type LpAction,
  LpConfig,
  type LpGuardrailContext,
  StrategyPayload,
  alignTick,
  amountsForLiquidity,
  defaultLevers,
  dailySigma,
  feesOverLvr,
  liquidityForValue,
  positionValue,
  priceToTick,
  rangeHalfWidthPct,
  shareInA,
  symmetricRange,
  tickToPrice,
  oracleDeviationPct,
  validateLpAction,
  LP_DLMM_POSITION_RENT_SOL,
  LP_DEFAULT_UNREFUNDED_RENT_PCT,
  LP_MAX_UNREFUNDED_RENT_SOL,
  LP_MAX_DLMM_BINS,
  type MeteoraLpPool,
  dlmmBinId,
  dlmmBinPrice,
  dlmmBinRange,
  dlmmMaxRangePct,
  lpPositionRentSol,
} from "../src";

const POOL = LP_POOLS[0]!.address;
const now = 10_000_000;

const config = (over: Partial<LpConfig> = {}): LpConfig =>
  LpConfig.parse({
    venue: "orca",
    pool: POOL,
    mode: "run",
    maxPositionUsd: 50,
    rangeWidthPct: 5,
    minRangeWidthPct: 2,
    gateEnter: 1.3,
    gateLeave: 1.0,
    gateLookbackH: 24,
    recentreWaitMin: 60,
    maxRebalancesPerDay: 4,
    maxSwapSlippageBps: 50,
    ...over,
  });

const ctx = (over: Partial<LpGuardrailContext> = {}): LpGuardrailContext => ({
  config: config(),
  paused: false,
  localWallet: true,
  now,
  gateRatio: 1.5,
  rebalancesToday: 0,
  outOfRangeSince: null,
  pendingTx: false,
  oracleDeviationPct: 0.1,
  solUsd: 60,
  ...over,
});

const open = (over: Partial<LpAction> = {}): LpAction => {
  const r = symmetricRange(60, 5);
  return {
    kind: "OPEN",
    pool: POOL,
    lowerPrice: r.lower,
    upperPrice: r.upper,
    valueUsd: 45,
    swapUsd: 10,
    swapImpactBps: 5,
    solLeftAfter: 0.02,
    unrefundedRentSol: 0,
    reason: "gate open",
    ...over,
  };
};

const range = (w: number) => {
  const r = symmetricRange(60, w);
  return { lowerPrice: r.lower, upperPrice: r.upper };
};

const rules = (a: LpAction, c: LpGuardrailContext) => validateLpAction(a, c).violations.map((v) => v.rule);

describe("validateLpAction", () => {
  it("accepts an open within every limit, and HOLD always", () => {
    expect(validateLpAction(open(), ctx())).toEqual({ ok: true, violations: [] });
    expect(validateLpAction(HOLD_LP(POOL, "gate closed"), ctx({ gateRatio: null, pendingTx: true })).ok).toBe(true);
  });

  it("rejects each limit on its own, never shrinking the action", () => {
    const cases: [LpAction, Partial<LpGuardrailContext>, string][] = [
      [open({ pool: "11111111111111111111111111111111" }), {}, "lp_pool_not_allowed"],
      [open(), { pendingTx: true }, "lp_pending_tx"],
      [open({ valueUsd: 60 }), { config: config({ maxPositionUsd: 55 }), localWallet: false }, "lp_position_cap"],
      [open({ ...range(1.5) }), {}, "lp_range_too_narrow"],
      [open(), { gateRatio: 1.2 }, "lp_gate_closed"],
      [open(), { gateRatio: null }, "lp_gate_closed"],
      [open(), { rebalancesToday: 4 }, "lp_daily_rebalance_limit"],
      [open({ swapImpactBps: 80 }), {}, "lp_slippage"],
      [open({ solLeftAfter: LP_FEE_RESERVE_SOL / 2 }), {}, "lp_fee_reserve"],
      [open({ unrefundedRentSol: 0.13, solLeftAfter: 0.5 }), {}, "lp_unrefunded_rent"],
      [open(), { config: config({ mode: "exit" }) }, "lp_exit_mode"],
      [open(), { oracleDeviationPct: 1.5 }, "lp_oracle_divergence"],
      [open(), { oracleDeviationPct: -1.2 }, "lp_oracle_divergence"],
      [open(), { oracleDeviationPct: null }, "lp_oracle_divergence"],
    ];
    for (const [a, c, rule] of cases) {
      const r = validateLpAction(a, ctx(c));
      expect(r.ok, rule).toBe(false);
      expect(r.violations.map((v) => v.rule), rule).toEqual([rule]);
    }
  });

  it("the local-wallet cap holds whatever the strategy's own cap says", () => {
    const big = open({ valueUsd: LP_LOCAL_WALLET_CAP_USD + 1 });
    expect(rules(big, ctx({ config: config({ maxPositionUsd: 1000 }) }))).toEqual(["lp_local_hard_cap"]);
    expect(validateLpAction(big, ctx({ config: config({ maxPositionUsd: 1000 }), localWallet: false })).ok).toBe(true);
  });

  it("a rebalance needs the gate above the leave level, not the enter level, and the wait served", () => {
    const reb = open({ kind: "REBALANCE" });
    expect(validateLpAction(reb, ctx({ gateRatio: 1.1, outOfRangeSince: now - 61 * 60_000 })).ok).toBe(true);
    expect(rules(reb, ctx({ gateRatio: 0.9, outOfRangeSince: now - 61 * 60_000 }))).toEqual(["lp_gate_closed"]);
    expect(rules(reb, ctx({ outOfRangeSince: now - 30 * 60_000 }))).toEqual(["lp_recentre_wait"]);
    expect(rules(reb, ctx({ outOfRangeSince: null }))).toEqual(["lp_recentre_wait"]);
  });

  it("reports every violation together", () => {
    const r = rules(open({ valueUsd: 80, swapImpactBps: 90, ...range(1) }), ctx({ gateRatio: 0.5, rebalancesToday: 9 }));
    expect(r).toEqual(["lp_position_cap", "lp_local_hard_cap", "lp_range_too_narrow", "lp_gate_closed", "lp_daily_rebalance_limit", "lp_slippage"]);
  });

  it("paused stops everything except closing in exit mode", () => {
    const close: LpAction = { ...HOLD_LP(POOL, "exit"), kind: "CLOSE" };
    expect(rules(open(), ctx({ paused: true }))).toEqual(["paused"]);
    expect(rules(close, ctx({ paused: true }))).toEqual(["paused"]);
    expect(validateLpAction(close, ctx({ paused: true, gateRatio: null, config: config({ mode: "exit" }) })).ok).toBe(true);
    expect(validateLpAction(close, ctx({ gateRatio: 0 })).ok).toBe(true); // the gate never traps a position
  });

  it("the oracle check refuses an open or rebalance off Pyth's price, never a close", () => {
    expect(validateLpAction(open(), ctx({ oracleDeviationPct: -0.99 })).ok).toBe(true);
    const reb = open({ kind: "REBALANCE" });
    expect(rules(reb, ctx({ outOfRangeSince: now - 61 * 60_000, oracleDeviationPct: 3 }))).toEqual(["lp_oracle_divergence"]);
    const close: LpAction = { ...HOLD_LP(POOL, "gate left", 0.2), kind: "CLOSE" };
    expect(validateLpAction(close, ctx({ oracleDeviationPct: null })).ok).toBe(true);
    expect(validateLpAction({ ...close, swapUsd: 20, swapImpactBps: 10 }, ctx({ oracleDeviationPct: 25 })).ok).toBe(true);
  });

  it("oracleDeviationPct compares the pool with Pyth's implied price, USDC at $1", () => {
    expect(oracleDeviationPct({ symbolA: "SOL", symbolB: "USDC" }, 60.6, { SOL: 60 })).toBeCloseTo(1, 9);
    expect(oracleDeviationPct({ symbolA: "SOL", symbolB: "JLP" }, 18, { SOL: 60, JLP: 3 })).toBeCloseTo(-10, 9);
    expect(oracleDeviationPct({ symbolA: "SOL", symbolB: "JLP" }, 18, { SOL: 60 })).toBeNull();
    expect(oracleDeviationPct({ symbolA: "SOL", symbolB: "USDC" }, 60, {})).toBeNull();
  });

  it("a close's swap back to the deposit mix is held to the impact limit and the fee reserve; a plain close never is", () => {
    const close: LpAction = { ...HOLD_LP(POOL, "gate left", 0.001), kind: "CLOSE" };
    expect(validateLpAction(close, ctx({ gateRatio: 0.5 })).ok).toBe(true); // closing only adds tokens to the wallet
    const withSwap: LpAction = { ...close, swapUsd: 20, swapImpactBps: 90, solLeftAfter: 0.001 };
    expect(rules(withSwap, ctx({ gateRatio: 0.5 }))).toEqual(["lp_slippage", "lp_fee_reserve"]);
    expect(validateLpAction({ ...withSwap, swapImpactBps: 10, solLeftAfter: 0.2 }, ctx({ gateRatio: 0.5 })).ok).toBe(true);
  });
});

describe("LpConfig and StrategyPayload", () => {
  it("refuses a leave level above the enter level, and a range under its own minimum", () => {
    expect(() => config({ gateLeave: 1.5, gateEnter: 1.3 })).toThrow(/gateLeave/);
    expect(() => config({ rangeWidthPct: 1, minRangeWidthPct: 2 })).toThrow(/rangeWidthPct/);
  });

  it("a payload without lp parses as before, and one with lp round-trips", () => {
    const base = {
      v: 1,
      strategyId: "6f1f7d3e-3b0a-4f5e-9d1c-2b8e4a7c9f00",
      accountId: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
      name: "LP",
      thesis: "Provide SOL/USDC liquidity while fees beat arbitrage loss.",
      levers: defaultLevers("balanced"),
      receiptPubKey: "A".repeat(43) + "=",
      createdAt: 1,
    };
    expect(StrategyPayload.parse(base).lp).toBeUndefined();
    const withLp = StrategyPayload.parse({ ...base, lp: config() });
    expect(withLp.lp).toEqual(config());
  });
});

describe("clmm", () => {
  it("matches the Python harness on amounts, fees/LVR and σ", () => {
    // Values from findings/research/lp-backtest/harness.py (amounts, fees_over_lvr, daily_sigma).
    const pa = 60 / 1.05;
    const pb = 60 * 1.05;
    const mid = amountsForLiquidity(1000, 60, pa, pb);
    expect(mid.a).toBeCloseTo(3.1112872038381587, 12);
    expect(mid.b).toBeCloseTo(186.67723223028963, 10);
    expect(amountsForLiquidity(1000, 70, pa, pb)).toEqual({ a: 0, b: expect.closeTo(377.96447300922773, 10) });
    expect(amountsForLiquidity(1000, 50, pa, pb)).toEqual({ a: expect.closeTo(6.299407883487151, 12), b: 0 });
    const r = feesOverLvr({ feeRate: 0.0004, protocolFeeRate: 0.13, volumeB: 30_000_000, varianceSum: 0.0016, activeLiquidity: 14_128_000, price: 60 });
    expect(r).toBeCloseTo(0.238497700396408, 12);
    expect(dailySigma(0.0009, 1, 288)).toBeCloseTo(0.5091168824543142, 12);
  });

  it("value and liquidity invert each other, and a symmetric range holds about half in each token", () => {
    const { lower, upper } = symmetricRange(60, 5);
    const L = liquidityForValue(45, 60, lower, upper);
    expect(positionValue(L, 60, lower, upper)).toBeCloseTo(45, 9);
    expect(shareInA(60, lower, upper)).toBeCloseTo(0.5, 2);
    expect(rangeHalfWidthPct(lower, upper)).toBeCloseTo(5, 9);
  });

  it("ticks: SOL/USDC's current tick maps back to its price, and alignment widens the range", () => {
    // Orca's API on 2026-12-26: tickCurrentIndex -28142 at a price of about 59.96.
    expect(tickToPrice(-28142, 9, 6)).toBeCloseTo(59.96, 1);
    expect(priceToTick(tickToPrice(-28142, 9, 6), 9, 6)).toBe(-28142);
    expect(alignTick(-28142, 4, "lower")).toBe(-28144);
    expect(alignTick(-28142, 4, "upper")).toBe(-28140);
  });
});

describe("Meteora DLMM", () => {
  const METEORA = LP_POOLS.find((p) => p.venue === "meteora") as MeteoraLpPool;
  // Meteora SOL/USDC, bin step 4: the SDK's own getPriceOfBinByBinId on mainnet, 2026-12-27.
  const BS4: MeteoraLpPool = { ...METEORA, address: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6", binStep: 4 };
  const meteoraConfig = (over: Partial<LpConfig> = {}) => config({ venue: "meteora", pool: METEORA.address, rangeWidthPct: 3, ...over });
  const meteoraOpen = (widthPct: number, over: Partial<LpAction> = {}) => {
    const r = symmetricRange(60, widthPct);
    return open({ pool: METEORA.address, lowerPrice: r.lower, upperPrice: r.upper, solLeftAfter: 0.06, ...over });
  };

  it("bin prices match the SDK, and a price maps back to its own bin", () => {
    expect(dlmmBinPrice(BS4, -7010)).toBeCloseTo(60.60127481955487, 9);
    expect(dlmmBinId(BS4, dlmmBinPrice(BS4, -7010), "down")).toBe(-7010);
    expect(dlmmBinId(BS4, dlmmBinPrice(BS4, -7010), "up")).toBe(-7010);
    expect(dlmmBinId(BS4, 60.62, "down")).toBe(-7010);
    expect(dlmmBinId(BS4, 60.62, "up")).toBe(-7009);
  });

  it("a range covers its bins, never narrower; the probe's ±2% and ±5% bin counts reproduce", () => {
    const P = dlmmBinPrice(BS4, -7010);
    for (const [pct, bins] of [[2, 101], [5, 245]] as const) {
      const r = dlmmBinRange(BS4, P / (1 + pct / 100), P * (1 + pct / 100));
      expect(Math.abs(r.bins - bins)).toBeLessThanOrEqual(1);
      expect(dlmmBinPrice(BS4, r.minBinId)).toBeLessThanOrEqual(P / (1 + pct / 100));
      expect(dlmmBinPrice(BS4, r.maxBinId + 1)).toBeGreaterThanOrEqual(P * (1 + pct / 100));
    }
    expect(dlmmMaxRangePct(METEORA)).toBeCloseTo(3.46, 2);
    const widest = symmetricRange(60, dlmmMaxRangePct(METEORA));
    expect(dlmmBinRange(METEORA, widest.lower, widest.upper).bins).toBeLessThanOrEqual(LP_MAX_DLMM_BINS);
  });

  it("accepts a Meteora open that fits one position, and rejects a wider one", () => {
    expect(validateLpAction(meteoraOpen(3), ctx({ config: meteoraConfig() })).ok).toBe(true);
    const r = validateLpAction(meteoraOpen(5), ctx({ config: meteoraConfig({ rangeWidthPct: 5 }) }));
    expect(r.violations.map((v) => v.rule)).toEqual(["lp_range_too_wide"]);
    // An Orca range has no bin limit.
    expect(validateLpAction(open(), ctx()).ok).toBe(true);
  });

  it("refuses a pool on another venue than the strategy's", () => {
    const r = validateLpAction(meteoraOpen(3), ctx({ config: meteoraConfig({ venue: "orca" }) }));
    expect(r.violations.map((v) => v.rule)).toEqual(["lp_pool_not_allowed"]);
  });

  it("an open keeps the position's rent on top of the fee reserve; a close's swap does not need it", () => {
    expect(lpPositionRentSol(METEORA)).toBe(LP_DLMM_POSITION_RENT_SOL);
    expect(lpPositionRentSol(LP_POOLS[0]!)).toBe(0);
    const short = LP_FEE_RESERVE_SOL + LP_DLMM_POSITION_RENT_SOL - 0.001;
    expect(validateLpAction(meteoraOpen(3, { solLeftAfter: short }), ctx({ config: meteoraConfig() })).violations.map((v) => v.rule)).toEqual(["lp_fee_reserve"]);
    const closeSwap: LpAction = { ...HOLD_LP(METEORA.address, "gate left", short), kind: "CLOSE", swapUsd: 5, swapImpactBps: 5 };
    expect(validateLpAction(closeSwap, ctx({ config: meteoraConfig() })).ok).toBe(true);
  });

  it("allows rent that is never refunded up to the strategy's share of the position, and keeps it back", () => {
    // Two bin arrays and the bitmap extension on a fresh pool: 0.1129 SOL, $6.77 at SOL $60.
    const rent = 0.05214112 * 2 + 0.00865632;
    expect(rent).toBeLessThanOrEqual(LP_MAX_UNREFUNDED_RENT_SOL);
    const funded = LP_FEE_RESERVE_SOL + LP_DLMM_POSITION_RENT_SOL + rent;
    const c = ctx({ config: meteoraConfig() });
    // $49.5 position: 13.7%, under the 15% default.
    expect(LP_DEFAULT_UNREFUNDED_RENT_PCT).toBe(15);
    expect(validateLpAction(meteoraOpen(3, { valueUsd: 49.5, unrefundedRentSol: rent, solLeftAfter: funded }), c).ok).toBe(true);
    // A smaller position makes the same rent a bigger share: refused, never shrunk.
    const small = validateLpAction(meteoraOpen(3, { valueUsd: 30, unrefundedRentSol: rent, solLeftAfter: funded }), c);
    expect(small.violations.map((v) => v.rule)).toEqual(["lp_unrefunded_rent"]);
    expect(small.violations[0]!.message).toContain("22.6% of the position");
    // The strategy can lower its own limit (or raise it, to 25%).
    const strict = ctx({ config: meteoraConfig({ maxUnrefundedRentPct: 5 }) });
    expect(rules(meteoraOpen(3, { valueUsd: 49.5, unrefundedRentSol: rent, solLeftAfter: funded }), strict)).toEqual(["lp_unrefunded_rent"]);
    expect(LpConfig.safeParse({ ...meteoraConfig(), maxUnrefundedRentPct: 26 }).success).toBe(false);
    // The wallet must hold the rent on top of the reserve and the position's refundable rent.
    expect(rules(meteoraOpen(3, { valueUsd: 49.5, unrefundedRentSol: rent, solLeftAfter: funded - 0.01 }), c)).toEqual(["lp_fee_reserve"]);
    // No SOL price: the rent can't be weighed, so it is refused. No rent needs no price.
    expect(rules(meteoraOpen(3, { valueUsd: 49.5, unrefundedRentSol: rent, solLeftAfter: funded }), ctx({ config: meteoraConfig(), solUsd: null }))).toEqual(["lp_unrefunded_rent"]);
    expect(validateLpAction(meteoraOpen(3), ctx({ config: meteoraConfig(), solUsd: null })).ok).toBe(true);
    // A failed quote (Infinity) is refused.
    expect(rules(meteoraOpen(3, { unrefundedRentSol: Number.POSITIVE_INFINITY, solLeftAfter: 1 }), c)).toEqual(["lp_unrefunded_rent"]);
  });
});
