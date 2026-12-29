import { describe, expect, it } from "vitest";
import {
  ASSETS,
  AUTOPILOT_HARD_CAP_USD,
  type AgentDecision,
  type Amounts,
  type GuardrailContext,
  type Levers,
  defaultLevers,
  drawdownBreached,
  externalFlowUsd,
  moveBaselineForFlow,
  portfolioValueUsd,
  validateDecision,
} from "../src";

const prices: Amounts = { USDC: 1, NEAR: 3, ETH: 3000, SOL: 150 };
const balances: Amounts = { USDC: 5000, NEAR: 0, ETH: 0, SOL: 0 };
const now = 1_000_000;

// These tests exercise every asset (including SOL/ETH), unlike the real default which is testnet-only.
function levers(over: Partial<Levers> = {}): Levers {
  return { ...defaultLevers("balanced"), maxTradeUsd: 1000, reserveFloorUsdc: 1000, allowedAssets: [...ASSETS], ...over };
}

function swap(amountUsd: number, fromAsset: AgentDecision["fromAsset"] = "USDC", toAsset: AgentDecision["toAsset"] = "SOL"): AgentDecision {
  return { action: "SWAP", fromAsset, toAsset, amountUsd, confidence: 0.8, thesisConditionsMet: [], reasoning: "test" };
}

function ctx(over: Partial<GuardrailContext> = {}, amountUsd = 200): GuardrailContext {
  const b = over.balances ?? balances;
  return {
    levers: levers(),
    balances,
    prices,
    paused: false,
    dayStartValueUsd: portfolioValueUsd(b, prices), // flat day unless a test says otherwise
    quote: { fromAsset: "USDC", toAsset: "SOL", amountInUsd: amountUsd, amountOutUsd: amountUsd * 0.998, expiresAt: now + 60_000 },
    requireQuote: true,
    now,
    lifetimeTrades: 0,
    tradesToday: 0,
    lastTradeAt: null,
    exit: false,
    ...over,
  };
}

const rules = (r: ReturnType<typeof validateDecision>) => r.violations.map((v) => v.rule);

describe("external flow and the drawdown baseline", () => {
  const p: Amounts = { USDC: 1, NEAR: 3, ETH: 3000, SOL: 150 };

  it("is zero when nothing moves", () => {
    const b: Amounts = { USDC: 1000, NEAR: 0, ETH: 0, SOL: 2 };
    expect(externalFlowUsd(b, b, p)).toBe(0);
  });

  it("counts a withdrawal as a negative flow and a deposit as a positive one", () => {
    const before: Amounts = { USDC: 1000, NEAR: 0, ETH: 0, SOL: 2 };
    const afterWithdraw: Amounts = { USDC: 800, NEAR: 0, ETH: 0, SOL: 2 }; // took out $200
    const afterDeposit: Amounts = { USDC: 1000, NEAR: 0, ETH: 0, SOL: 3 }; // added 1 SOL = $150
    expect(externalFlowUsd(before, afterWithdraw, p)).toBeCloseTo(-200);
    expect(externalFlowUsd(before, afterDeposit, p)).toBeCloseTo(150);
  });

  it("nets a swap to about zero (value moves between assets, not in or out)", () => {
    const before: Amounts = { USDC: 1000, NEAR: 0, ETH: 0, SOL: 0 };
    const afterSwap: Amounts = { USDC: 700, NEAR: 0, ETH: 0, SOL: 2 }; // $300 USDC → 2 SOL ($300)
    expect(externalFlowUsd(before, afterSwap, p)).toBeCloseTo(0);
  });

  it("moves the baseline with the flow so moving funds is not drawdown, and clamps at zero", () => {
    // $1000 baseline, withdraw $200: new baseline $800, so value $800 is a 0% drawdown.
    expect(moveBaselineForFlow(1000, -200)).toBe(800);
    expect(drawdownBreached(levers(), moveBaselineForFlow(1000, -200), 800)).toBe(false);
    // Deposit $500: baseline rises to $1500, so a later $100 loss still registers against it.
    expect(moveBaselineForFlow(1000, 500)).toBe(1500);
    expect(moveBaselineForFlow(100, -500)).toBe(0);
  });

  it("a real price loss (no balance change) still counts in full", () => {
    const b: Amounts = { USDC: 0, NEAR: 0, ETH: 0, SOL: 10 };
    const low: Amounts = { ...p, SOL: 100 }; // SOL fell 150 → 100
    expect(externalFlowUsd(b, b, low)).toBe(0); // no flow
    // baseline unchanged at $1500 (10 SOL × 150), value now $1000: a 33% drawdown.
    expect(drawdownBreached(levers(), 1500, portfolioValueUsd(b, low))).toBe(true);
  });
});

describe("validateDecision", () => {
  it("passes a trade inside every lever", () => {
    const r = validateDecision(swap(200), ctx());
    expect(r.ok).toBe(true);
    expect(r.trade).toEqual({ fromAsset: "USDC", toAsset: "SOL", amountUsd: 200, amountIn: 200 });
  });

  it("always allows HOLD unless paused or in drawdown", () => {
    const hold: AgentDecision = { ...swap(1), action: "HOLD", fromAsset: null, toAsset: null, amountUsd: null };
    expect(validateDecision(hold, ctx({ quote: null })).ok).toBe(true);
    expect(rules(validateDecision(hold, ctx({ paused: true })))).toEqual(["paused"]);
  });

  it("stops on the daily drawdown limit before anything else", () => {
    const r = validateDecision(swap(200), ctx({ dayStartValueUsd: 6000 })); // 5000 vs 6000 = 16.7% down
    expect(rules(r)).toEqual(["drawdown"]);
    expect(drawdownBreached(levers(), 5000, 4650)).toBe(true); // exactly the 7% balanced limit
    expect(drawdownBreached(levers(), 5000, 4700)).toBe(false);
  });

  it.each([
    ["max trade size", swap(1500), ctx({}, 1500), "max_trade"],
    ["reserve floor", swap(900), ctx({ balances: { ...balances, USDC: 1500 } }, 900), "reserve_floor"],
    ["insufficient balance", swap(200, "ETH", "SOL"), ctx({ quote: null, requireQuote: false }), "insufficient_balance"],
    ["same asset", swap(100, "SOL", "SOL"), ctx({ quote: null, requireQuote: false, balances: { ...balances, SOL: 10 } }), "same_asset"],
    ["disallowed asset", swap(100, "USDC", "ETH"), ctx({ quote: null, requireQuote: false, levers: levers({ allowedAssets: ["USDC", "SOL"] }) }), "asset_not_allowed"],
    ["missing quote", swap(100), ctx({ quote: null }), "quote_missing"],
    ["expired quote", swap(200), ctx({ now: now + 120_000 }), "quote_expired"],
    ["slippage", swap(200), ctx({ quote: { fromAsset: "USDC", toAsset: "SOL", amountInUsd: 200, amountOutUsd: 190, expiresAt: now + 1 } }), "slippage"],
    ["quote for another pair", swap(200), ctx({ quote: { fromAsset: "USDC", toAsset: "ETH", amountInUsd: 200, amountOutUsd: 200, expiresAt: now + 1 } }), "quote_mismatch"],
    ["quote for another size", swap(200), ctx({}, 400), "quote_mismatch"],
  ] as const)("rejects: %s", (_name, decision, c, rule) => {
    const r = validateDecision(decision, c);
    expect(r.ok).toBe(false);
    expect(r.trade).toBeNull();
    expect(rules(r)).toContain(rule);
  });

  it.each([
    [50.03, "50.1"],
    [50.4, "50.4"],
    [120, "120.0"],
  ])("says how far over the slippage limit a quote is, rounded up: %s bps", (bps, shown) => {
    const q = { fromAsset: "USDC" as const, toAsset: "SOL" as const, amountInUsd: 200, amountOutUsd: 200 * (1 - bps / 10_000), expiresAt: now + 1 };
    const r = validateDecision(swap(200), ctx({ quote: q, levers: levers({ maxSlippageBps: 50 }) }));
    expect(r.violations.find((v) => v.rule === "slippage")?.message).toBe(`Price impact ${shown} bps is over the 50 bps limit.`);
  });

  it("checks allocation after the trade using the quote output", () => {
    // 1000 USDC → SOL in a 2000 portfolio makes SOL ~50%, over the 40% balanced ceiling.
    const small = { ...balances, USDC: 2000 };
    const r = validateDecision(swap(1000), ctx({ balances: small, levers: levers({ reserveFloorUsdc: 0 }) }, 1000));
    expect(rules(r)).toContain("max_allocation");
    const ok = validateDecision(swap(700), ctx({ balances: small, levers: levers({ reserveFloorUsdc: 0 }) }, 700));
    expect(ok.ok).toBe(true);
  });

  it("caps autopilot at the hard cap even when maxTradeUsd is higher, and rejects rather than clamps", () => {
    const auto = levers({ autonomy: "autopilot", maxTradeUsd: 1000, maxLifetimeTrades: 10 });
    const r = validateDecision(swap(AUTOPILOT_HARD_CAP_USD + 50), ctx({ levers: auto }, AUTOPILOT_HARD_CAP_USD + 50));
    expect(rules(r)).toEqual(["autopilot_cap"]);
    expect(r.trade).toBeNull();
    // The same trade is fine in copilot, where the user approves it.
    expect(validateDecision(swap(550), ctx({}, 550)).ok).toBe(true);
  });

  it("reports every violation at once", () => {
    const r = validateDecision(swap(4500), ctx({}, 4500));
    expect(rules(r)).toEqual(expect.arrayContaining(["max_trade", "reserve_floor", "max_allocation"]));
  });

  it("refuses a swap once the strategy's lifetime trade limit is reached, but allows a hold", () => {
    const capped = levers({ maxLifetimeTrades: 5 });
    expect(validateDecision(swap(200), ctx({ levers: capped, lifetimeTrades: 4 })).ok).toBe(true);
    const r = validateDecision(swap(200), ctx({ levers: capped, lifetimeTrades: 5 }));
    expect(r.ok).toBe(false);
    expect(rules(r)).toContain("trade_limit");
    const hold: AgentDecision = { ...swap(1), action: "HOLD", fromAsset: null, toAsset: null, amountUsd: null };
    expect(validateDecision(hold, ctx({ levers: capped, lifetimeTrades: 9 })).ok).toBe(true);
    expect(validateDecision(swap(200), ctx({ lifetimeTrades: 10_000 })).ok).toBe(true); // no limit set
  });

  // Balanced preset: at most 10 trades a day, at least 60 minutes apart.
  it("refuses a swap once today's trade cap is reached (the preset's when the lever is unset), and doesn't clamp", () => {
    expect(validateDecision(swap(200), ctx({ tradesToday: 9 })).ok).toBe(true);
    const r = validateDecision(swap(200), ctx({ tradesToday: 10 }));
    expect(rules(r)).toEqual(["daily_trade_limit"]);
    expect(r.trade).toBeNull();
    // A tighter lever applies; a looser one can't loosen the preset ceiling.
    expect(rules(validateDecision(swap(200), ctx({ levers: levers({ maxTradesPerDay: 2 }), tradesToday: 2 })))).toEqual(["daily_trade_limit"]);
    expect(rules(validateDecision(swap(200), ctx({ levers: levers({ maxTradesPerDay: 500 }), tradesToday: 10 })))).toEqual(["daily_trade_limit"]);
  });

  it("refuses a swap inside the minimum gap after the last trade", () => {
    expect(rules(validateDecision(swap(200), ctx({ lastTradeAt: now - 59 * 60_000 })))).toEqual(["trade_spacing"]);
    expect(validateDecision(swap(200), ctx({ lastTradeAt: now - 60 * 60_000 })).ok).toBe(true);
    // A gap below the preset floor still uses the floor; a longer one applies.
    expect(rules(validateDecision(swap(200), ctx({ levers: levers({ minTradeGapMin: 1 }), lastTradeAt: now - 30 * 60_000 })))).toEqual(["trade_spacing"]);
    expect(rules(validateDecision(swap(200), ctx({ levers: levers({ minTradeGapMin: 120 }), lastTradeAt: now - 90 * 60_000 })))).toEqual(["trade_spacing"]);
  });

  it("exempts a stop-loss / take-profit exit from spacing, never from the daily cap", () => {
    expect(validateDecision(swap(200), ctx({ exit: true, lastTradeAt: now - 60_000 })).ok).toBe(true);
    expect(rules(validateDecision(swap(200), ctx({ exit: true, tradesToday: 10 })))).toEqual(["daily_trade_limit"]);
  });

  it("refuses any Autopilot swap without a lifetime Max trades", () => {
    const r = validateDecision(swap(200), ctx({ levers: levers({ autonomy: "autopilot" }) }));
    expect(rules(r)).toEqual(["autopilot_no_limit"]);
    expect(validateDecision(swap(200), ctx({ levers: levers({ autonomy: "autopilot", maxLifetimeTrades: 5 }) })).ok).toBe(true);
  });
});
