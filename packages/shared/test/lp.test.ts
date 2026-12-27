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
  validateLpAction,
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
      [open({ unrefundedRentSol: 0.07 }), {}, "lp_unrefunded_rent"],
      [open(), { config: config({ mode: "exit" }) }, "lp_exit_mode"],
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
    // Values from agent/research/lp-backtest/harness.py (amounts, fees_over_lvr, daily_sigma).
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
