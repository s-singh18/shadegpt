import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PERP_CONFIG,
  HOLD_PERP,
  PERP_FEE_RESERVE_SOL,
  PERP_MAX_SIGNAL_AGE_MS,
  PerpConfig,
  type PerpAction,
  type PerpGuardrailContext,
  perpApproxLiqDistancePct,
  perpBtcTrend,
  perpDailySigma,
  perpDecisionBarIndex,
  perpLossAtStopUsd,
  perpLossLimitHit,
  perpRiskSizeUsd,
  perpRoundTripCostPct,
  perpStopDistancePct,
  perpStopPct,
  perpStopPrice,
  perpTrendReadings,
  perpTrendSignal,
  validatePerpAction,
} from "../src";

// Written by findings/research/perp-backtest/harness.py export_fixture(n_tail=2000): the study's last
// 2,000 hourly SOLUSDT closes and, at each 00:00 UTC bar, what the backtest computed.
interface Fixture {
  lookbacks_h: number[];
  stop: { k: number; lo: number; hi: number };
  times: number[];
  closes: number[];
  checks: { index: number; time: string; readings: number[]; signal: number; daily_sigma: number; stop_pct: number }[];
}
const fx = JSON.parse(readFileSync(new URL("./fixtures/perp-trend.json", import.meta.url), "utf8")) as Fixture;

describe("perp signal and σ match the backtest (golden)", () => {
  it("has the checks it should", () => {
    expect(fx.checks.length).toBeGreaterThan(50);
    expect(fx.checks.at(-1)!.time).toBe("2026-12-27 00:00");
  });

  it("readings, signal, daily σ and stop distance at every decision bar", () => {
    for (const c of fx.checks) {
      const r = perpTrendReadings(fx.closes, fx.lookbacks_h, c.index)!;
      r.forEach((x, k) => expect(x).toBeCloseTo(c.readings[k]!, 12));
      expect(perpTrendSignal(fx.closes, fx.lookbacks_h, "all", c.index)).toBe(c.signal);
      const sigma = perpDailySigma(fx.closes, c.index)!;
      expect(Math.abs(sigma - c.daily_sigma) / c.daily_sigma).toBeLessThan(1e-9);
      expect(perpStopPct(sigma, fx.stop.k, fx.stop.lo * 100, fx.stop.hi * 100) / 100).toBeCloseTo(c.stop_pct, 9);
    }
  });

  it("the 2026-12-27 reading: 7d −0.8%, 14d +4.2%, 30d −16.2%, flat, stop 10.3%", () => {
    const i = fx.closes.length - 1;
    const r = perpTrendReadings(fx.closes, [168, 336, 720], i)!.map((x) => +(x * 100).toFixed(1));
    expect(r).toEqual([-0.8, 4.2, -16.2]);
    expect(perpTrendSignal(fx.closes, [168, 336, 720], "all", i)).toBe(0);
    expect(perpStopPct(perpDailySigma(fx.closes, i)!, 3, 6, 15)).toBeCloseTo(10.25, 2);
  });

  it("finds the newest bar that opens at the decision hour", () => {
    const ms = fx.times.map((t) => t * 1000);
    const i = perpDecisionBarIndex(ms, 0);
    expect(i).toBe(fx.checks.at(-1)!.index);
    expect(perpDecisionBarIndex(ms.slice(0, i), 0)).toBe(fx.checks.at(-2)!.index);
    expect(perpDecisionBarIndex([3_600_000], 0)).toBe(-1);
  });
});

describe("perp signal rules", () => {
  const up = Array.from({ length: 800 }, (_, i) => 100 + i);
  const down = up.map((x) => 1000 - x);
  it("all agree up → long, down → short, too short → null", () => {
    expect(perpTrendSignal(up, [168, 336, 720], "all")).toBe(1);
    expect(perpTrendSignal(down, [168, 336, 720], "all")).toBe(-1);
    expect(perpTrendSignal(up.slice(0, 700), [168, 336, 720], "all")).toBeNull();
    expect(perpTrendReadings(up.slice(0, 700), [168, 336, 720])).toBeNull();
    expect(perpDailySigma(up.slice(0, 168))).toBeNull();
  });
  it("a tie counts as down; mixed is flat under all, the vote's sign under majority", () => {
    const flat = Array.from({ length: 800 }, () => 100);
    expect(perpTrendSignal(flat, [168, 336, 720], "all")).toBe(-1);
    const mixed = [...up];
    mixed[mixed.length - 1] = mixed[mixed.length - 1 - 168]! - 1; // 7d down, 14d and 30d up
    expect(perpTrendSignal(mixed, [168, 336, 720], "all")).toBe(0);
    expect(perpTrendSignal(mixed, [168, 336, 720], "majority")).toBe(1);
  });
});

describe("perp sizing, stops and costs", () => {
  it("risk sizing: a stop-out loses the risk budget, fees included, capped at maxExposureX", () => {
    const rt = perpRoundTripCostPct("long", 2);
    expect(rt).toBeCloseTo(0.24, 10); // 2 × (0.06% + 1 bp) + 2 × 0.10% ÷ 2x
    expect(perpRoundTripCostPct("short", 2)).toBeCloseTo(0.14, 10);
    const size = perpRiskSizeUsd(100, 5, 10.3, rt, 1);
    expect(size).toBeCloseTo((100 * 5) / 10.54, 9);
    expect(perpLossAtStopUsd(size, 10.3, rt)).toBeCloseTo(5, 9);
    expect(perpRiskSizeUsd(100, 5, 2, rt, 1)).toBe(100); // a tight stop is capped at 1x
    expect(perpRiskSizeUsd(0, 5, 10, rt, 1)).toBe(0);
  });
  it("stop prices and distances", () => {
    expect(perpStopPrice(100, "long", 10)).toBeCloseTo(90, 10);
    expect(perpStopPrice(100, "short", 10)).toBeCloseTo(110, 10);
    expect(perpStopDistancePct(100, "long", 90)).toBeCloseTo(10, 10);
    expect(perpStopDistancePct(100, "long", 110)).toBeNull();
    expect(perpStopDistancePct(100, "short", 90)).toBeNull();
    expect(perpStopDistancePct(100, "short", null)).toBeNull();
    expect(perpStopPct(0.01, 3, 6, 15)).toBe(6);
    expect(perpStopPct(0.1, 3, 6, 15)).toBe(15);
  });
  it("liquidation preview at 2x matches the spike's quotes (49.73%)", () => {
    expect(perpApproxLiqDistancePct(2)).toBeCloseTo(49.74, 2);
  });
});

// Written by findings/research/perp-backtest/export_btc_fixture.py: October 2026 of the hold-out, with
// the 720 bars before it; at each 00:00 UTC bar, SOL's signal and BTC's 720 h trend as the backtest
// computed them for the winning filter (no new short while BTC is up).
interface BtcFixture {
  lookbacks_h: number[];
  btc_lookback_h: number;
  times: number[];
  closes: number[];
  btc_closes: number[];
  checks: { index: number; time: string; signal: number; btc_ret: number; btc_up: boolean; short_refused: boolean }[];
}
const bx = JSON.parse(readFileSync(new URL("./fixtures/perp-btc.json", import.meta.url), "utf8")) as BtcFixture;

describe("the BTC short filter matches the backtest (golden)", () => {
  const ms = bx.times.map((t) => t * 1000);
  const btc = bx.btc_closes.map((c, k) => ({ t: ms[k]!, c }));

  it("covers every case: long, flat and short; BTC up and down; shorts refused and allowed", () => {
    expect(bx.checks).toHaveLength(31);
    expect(bx.checks.filter((c) => c.short_refused).map((c) => c.time)).toEqual(["2026-10-19 00:00", "2026-10-21 00:00"]);
    expect(bx.checks.some((c) => c.signal === -1 && !c.btc_up)).toBe(true);
    expect(new Set(bx.checks.map((c) => c.signal))).toEqual(new Set([-1, 0, 1]));
    expect(new Set(bx.checks.map((c) => c.btc_up))).toEqual(new Set([true, false]));
  });

  it("BTC's 720 h return and its sign, and SOL's signal, at every decision bar", () => {
    for (const c of bx.checks) {
      const b = perpBtcTrend(ms, btc, bx.btc_lookback_h, c.index)!;
      expect(b.ret).toBeCloseTo(c.btc_ret, 12);
      expect(b.up).toBe(c.btc_up);
      expect(perpTrendSignal(bx.closes, bx.lookbacks_h, "all", c.index)).toBe(c.signal);
      expect(c.signal === -1 && b.up).toBe(c.short_refused);
    }
  });

  it("a tie counts as down; a missing lookback bar repeats the close before it; a missing decision bar reads null", () => {
    const t = [0, 1, 2, 3].map((k) => k * 3_600_000);
    expect(perpBtcTrend(t, t.map((x) => ({ t: x, c: 100 })), 3)).toEqual({ ret: 0, up: false });
    expect(perpBtcTrend(t, [{ t: t[0]!, c: 100 }, { t: t[3]!, c: 101 }], 2)).toEqual({ ret: expect.closeTo(0.01, 12), up: true });
    expect(perpBtcTrend(t, [{ t: t[0]!, c: 100 }, { t: t[2]!, c: 101 }], 3)).toBeNull(); // stale: no bar at t[3]
    expect(perpBtcTrend(t, [{ t: t[1]!, c: 100 }, { t: t[3]!, c: 101 }], 3)).toBeNull(); // no bar at or before t[0]
    expect(perpBtcTrend(t, t.map((x) => ({ t: x, c: 100 })), 4)).toBeNull(); // too short a history
    expect(perpBtcTrend(t, [], 1)).toBeNull();
  });
});

describe("PerpConfig", () => {
  it("the default parses", () => {
    expect(PerpConfig.safeParse(DEFAULT_PERP_CONFIG).success).toBe(true);
    expect(DEFAULT_PERP_CONFIG.leverage).toBe(2);
    expect(DEFAULT_PERP_CONFIG.shortNeedsBtcDownH).toBe(720);
  });
  it("a strategy sealed before the BTC filter existed reads with it off", () => {
    const { shortNeedsBtcDownH: _, ...old } = DEFAULT_PERP_CONFIG;
    expect(PerpConfig.parse(old).shortNeedsBtcDownH).toBeNull();
  });
  it.each([
    ["leverage over the hard cap", { leverage: 6 }],
    ["risk over 10%", { riskPerTradePct: 11 }],
    ["min stop over max stop", { minStopPct: 16 }],
    ["a stop wider than 20%", { maxStopPct: 25 }],
    ["repeated lookbacks", { lookbacksH: [168, 168] }],
    ["no sides", { sides: [] }],
    ["another market", { market: "BTC-PERP" }],
    ["a BTC lookback past the candles read", { shortNeedsBtcDownH: 1000 }],
  ])("refuses %s", (_name, patch) => {
    expect(PerpConfig.safeParse({ ...DEFAULT_PERP_CONFIG, ...patch }).success).toBe(false);
  });
});

describe("validatePerpAction", () => {
  const entry = 59.5;
  const stopPct = 10.3;
  const rt = perpRoundTripCostPct("long", 2);
  const size = perpRiskSizeUsd(100, 5, stopPct, rt, 1);
  const open: PerpAction = {
    kind: "OPEN",
    market: "SOL-PERP",
    side: "long",
    sizeUsd: size,
    collateralUsd: size / 2,
    leverage: 2,
    entryPrice: entry,
    liquidationPrice: 29.91,
    stopPrice: perpStopPrice(entry, "long", stopPct),
    equityUsd: 100,
    roundTripCostPct: rt,
    borrowPctPerHour: 0.0014,
    impactBps: 1,
    solLeftAfter: 0.05,
    reason: "test",
  };
  const ctx: PerpGuardrailContext = {
    config: DEFAULT_PERP_CONFIG,
    paused: false,
    localWallet: true,
    now: Date.UTC(2026, 11, 27, 1, 5),
    opensToday: 0,
    pendingTx: false,
    equityUsd: 100,
    startEquityUsd: 100,
    signalAgeMs: 30 * 60_000,
    markPrice: entry,
    oraclePrice: entry,
  };
  const rules = (a: PerpAction, c: Partial<PerpGuardrailContext> = {}) => validatePerpAction(a, { ...ctx, ...c }).violations.map((v) => v.rule);

  it("a well-formed open passes, and HOLD always passes", () => {
    expect(validatePerpAction(open, ctx)).toEqual({ ok: true, violations: [] });
    expect(validatePerpAction(HOLD_PERP("SOL-PERP", "x"), { ...ctx, paused: true, pendingTx: true }).ok).toBe(true);
  });

  it.each<[string, Partial<PerpAction>, Partial<PerpGuardrailContext>, string]>([
    ["another market", { market: "BTC-PERP" }, {}, "perp_market_not_allowed"],
    ["a side the strategy does not open", { side: "short", stopPrice: perpStopPrice(entry, "short", stopPct), liquidationPrice: 89.09 }, { config: { ...DEFAULT_PERP_CONFIG, sides: ["long"] } }, "perp_side_not_allowed"],
    ["exit mode", {}, { config: { ...DEFAULT_PERP_CONFIG, mode: "exit" } }, "perp_exit_mode"],
    ["a transaction in flight", {}, { pendingTx: true }, "perp_pending_tx"],
    ["leverage over the strategy's", { leverage: 3, collateralUsd: size / 3 }, {}, "perp_max_leverage"],
    ["leverage over 5x even if the strategy allowed it", { leverage: 6 }, { config: { ...DEFAULT_PERP_CONFIG, leverage: 5 } }, "perp_max_leverage"],
    ["collateral over $100 on a local wallet", { collateralUsd: 101 }, {}, "perp_local_hard_cap"],
    ["size over the position cap", { sizeUsd: 120, equityUsd: 1000 }, {}, "perp_position_cap"],
    ["size over maxExposureX × equity", { sizeUsd: 100.5 }, { config: { ...DEFAULT_PERP_CONFIG, maxPositionUsd: 1000 } }, "perp_exposure"],
    ["a loss at the stop over the risk budget", { sizeUsd: size * 1.05 }, {}, "perp_risk_budget"],
    ["no stop", { stopPrice: null }, {}, "perp_stop_missing"],
    ["a stop on the winning side", { stopPrice: entry * 1.05 }, {}, "perp_stop_missing"],
    ["a stop over 20% away", { stopPrice: entry * 0.75, sizeUsd: 10, collateralUsd: 5 }, {}, "perp_stop_missing"],
    ["liquidation inside 2× the stop", { liquidationPrice: entry * 0.85 }, {}, "perp_liq_buffer"],
    ["no liquidation quote", { liquidationPrice: null }, {}, "perp_liq_buffer"],
    ["borrow over the ceiling", { borrowPctPerHour: 0.009 }, {}, "perp_borrow_rate"],
    ["no borrow rate", { borrowPctPerHour: null }, {}, "perp_borrow_rate"],
    ["impact over the limit", { impactBps: 101 }, {}, "perp_slippage"],
    ["a second open today", {}, { opensToday: 1 }, "perp_daily_open_limit"],
    ["the loss limit reached", {}, { equityUsd: 75 }, "perp_loss_limit"],
    ["stale candles", {}, { signalAgeMs: PERP_MAX_SIGNAL_AGE_MS + 1 }, "perp_stale_signal"],
    ["no candles", {}, { signalAgeMs: null }, "perp_stale_signal"],
    ["too little SOL left for fees", { solLeftAfter: PERP_FEE_RESERVE_SOL - 0.001 }, {}, "perp_fee_reserve"],
    ["paused", {}, { paused: true }, "paused"],
    ["no fresh Pyth price", {}, { oraclePrice: null }, "perp_oracle_divergence"],
    ["a mark over 1% from Pyth", {}, { markPrice: entry * 1.011 }, "perp_oracle_divergence"],
    ["a quoted entry over 1% from Pyth", {}, { oraclePrice: entry * 0.989, markPrice: entry * 0.989 }, "perp_oracle_divergence"],
  ])("refuses an open with %s, never shrinking it", (_name, patch, c, rule) => {
    const a = { ...open, ...patch };
    const before = JSON.stringify(a);
    const r = validatePerpAction(a, { ...ctx, ...c });
    expect(r.ok).toBe(false);
    expect(r.violations.map((v) => v.rule)).toContain(rule);
    expect(JSON.stringify(a)).toBe(before); // rejected as proposed, never reduced
  });

  it("a mark and entry within 1% of Pyth pass, on either side", () => {
    expect(rules(open, { markPrice: entry * 1.0099, oraclePrice: entry * 1.005 })).toEqual([]);
    expect(rules(open, { markPrice: entry * 0.995, oraclePrice: entry * 0.9905 })).toEqual([]);
    expect(validatePerpAction(open, { ...ctx, markPrice: entry * 1.02 }).violations[0]!.message).toMatch(/mark price is 2\.00% from Pyth's 59\.500/);
  });

  it("a non-local wallet has no $100 collateral cap (the position cap still applies)", () => {
    expect(rules({ ...open, collateralUsd: 150, sizeUsd: 300, leverage: 2, equityUsd: 1000 }, { localWallet: false, config: { ...DEFAULT_PERP_CONFIG, maxPositionUsd: 1000 } })).not.toContain("perp_local_hard_cap");
  });

  it("CLOSE passes when paused, in exit mode and past the loss limit; only a pending transaction refuses it", () => {
    const close: PerpAction = { ...HOLD_PERP("SOL-PERP", "close"), kind: "CLOSE", side: "long" };
    expect(validatePerpAction(close, { ...ctx, paused: true, equityUsd: 10, config: { ...DEFAULT_PERP_CONFIG, mode: "exit" } }).ok).toBe(true);
    // Nor is a close or a stop ever refused for Pyth: they only reduce risk.
    expect(validatePerpAction(close, { ...ctx, oraclePrice: null, markPrice: entry * 1.5 }).ok).toBe(true);
    expect(rules(close, { pendingTx: true })).toEqual(["perp_pending_tx"]);
  });

  it("SET_STOP passes when paused, and needs a stop on the losing side", () => {
    const set: PerpAction = { ...HOLD_PERP("SOL-PERP", "stop"), kind: "SET_STOP", side: "long", entryPrice: entry, stopPrice: entry * 0.9 };
    expect(validatePerpAction(set, { ...ctx, paused: true }).ok).toBe(true);
    expect(validatePerpAction(set, { ...ctx, oraclePrice: null, markPrice: entry * 1.5 }).ok).toBe(true);
    expect(rules({ ...set, stopPrice: null })).toEqual(["perp_stop_missing"]);
    expect(rules({ ...set, stopPrice: entry * 1.1 })).toEqual(["perp_stop_missing"]);
  });

  it("the loss limit counts from the first funded value", () => {
    expect(perpLossLimitHit(DEFAULT_PERP_CONFIG, 75, 100)).toBe(true);
    expect(perpLossLimitHit(DEFAULT_PERP_CONFIG, 75.01, 100)).toBe(false);
    expect(perpLossLimitHit(DEFAULT_PERP_CONFIG, 1, null)).toBe(false);
  });
});
