import { type AgentDecision, defaultLevers, validateDecision } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { shownViolations } from "@/components/strategy/GuardrailPreview";

const swap = (amountUsd: number): AgentDecision => ({
  action: "SWAP",
  fromAsset: "USDC",
  toAsset: "SOL",
  amountUsd,
  confidence: 1,
  thesisConditionsMet: [],
  reasoning: "preview",
});
const ctx = (USDC: number, SOL: number) => ({
  levers: defaultLevers("balanced"),
  balances: { USDC, NEAR: 0, ETH: 0, SOL },
  prices: { USDC: 1, NEAR: 3.2, ETH: 3400, SOL: 58.86 },
  paused: false,
  dayStartValueUsd: null,
  quote: null,
  requireQuote: false,
  now: 0,
  lifetimeTrades: 0,
  tradesToday: 0,
  lastTradeAt: null,
  exit: false,
});

describe("shownViolations (strategy sidebar preview)", () => {
  it("drops the impossible allocation and reserve-floor lines for a trade the balance can't cover", () => {
    // The devnet case: $200 USDC → SOL on a $3.18 private balance.
    const r = validateDecision(swap(200), ctx(1.76715, 0.024036));
    expect(r.violations.map((v) => v.rule)).toEqual(expect.arrayContaining(["insufficient_balance", "max_allocation"]));
    const shown = shownViolations(r.violations);
    expect(shown.map((v) => v.rule)).toContain("insufficient_balance");
    expect(shown.map((v) => v.rule)).not.toContain("max_allocation");
    expect(shown.map((v) => v.rule)).not.toContain("reserve_floor");
    expect(shown.some((v) => /\d{3,}\.\d% of the portfolio/.test(v.message))).toBe(false);
  });

  it("keeps the allocation line for a trade the balance covers", () => {
    const r = validateDecision(swap(4000), ctx(5000, 0));
    expect(shownViolations(r.violations).map((v) => v.rule)).toContain("max_allocation");
  });
});
