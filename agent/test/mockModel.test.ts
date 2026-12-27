import { type Amounts, type Levers, defaultLevers, validateDecision } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { MOCK_MIN_TRADE_USD, MockModel, mockTradeSizeUsd } from "../src/llm/model";
import { freshState } from "../src/state";

const prices: Amounts = { USDC: 1, NEAR: 5, ETH: 3000, SOL: 150 };
const amounts = (a: Partial<Amounts>): Amounts => ({ USDC: 0, NEAR: 0, ETH: 0, SOL: 0, ...a });

/** The mock's SWAP, run through the real guardrails with a quote that matches it exactly. */
async function proposeAndCheck(levers: Levers, balances: Amounts) {
  const r = await new MockModel("swap").decide({ thesis: "t", levers, balances, prices, signals: [], state: freshState(), memory: null, now: 0 });
  const d = r.decision!;
  if (d.action !== "SWAP") return { decision: d, check: null };
  const check = validateDecision(d, {
    levers,
    balances,
    prices,
    paused: false,
    dayStartValueUsd: null,
    quote: { fromAsset: d.fromAsset!, toAsset: d.toAsset!, amountInUsd: d.amountUsd!, amountOutUsd: d.amountUsd!, expiresAt: 1e15 },
    requireQuote: true,
    now: 0,
    lifetimeTrades: 0,
    tradesToday: 0,
    lastTradeAt: null,
    exit: false,
  });
  return { decision: d, check };
}

describe("MockModel sizes inside the levers, so a dev run can reach the executor", () => {
  it("a small vault: sized under the allocation cap, not $100 (was blocked by max_allocation)", async () => {
    const levers = { ...defaultLevers("balanced"), allowedAssets: ["USDC", "SOL"] } as Levers; // 40% cap, $1000 max trade
    const { decision, check } = await proposeAndCheck(levers, amounts({ USDC: 20 }));
    expect(decision.action).toBe("SWAP");
    expect(decision.amountUsd).toBeLessThanOrEqual(20 * 0.4);
    expect(check?.violations.map((v) => v.rule) ?? []).toEqual([]);
  });

  it("MOCK_LLM=swap on a USDC-only vault under every preset passes the guardrails (was ~99% of the vault)", async () => {
    for (const preset of ["conservative", "balanced", "aggressive"] as const) {
      const levers = { ...defaultLevers(preset), allowedAssets: ["USDC", "SOL"] } as Levers;
      const { decision, check } = await proposeAndCheck(levers, amounts({ USDC: 500 }));
      expect(decision.action, preset).toBe("SWAP");
      expect(check?.violations.map((v) => v.rule) ?? [], preset).toEqual([]);
    }
  });

  it("stays under the max trade, the Autopilot cap and the reserve floor", () => {
    const base = { ...defaultLevers("aggressive"), allowedAssets: ["USDC", "SOL"] } as Levers;
    const big = amounts({ USDC: 100_000 });
    expect(mockTradeSizeUsd({ levers: { ...base, maxTradeUsd: 7 }, balances: big, prices }, "SOL")).toBe(7);
    expect(mockTradeSizeUsd({ levers: { ...base, autonomy: "autopilot" }, balances: big, prices }, "SOL")).toBe(100);
    expect(mockTradeSizeUsd({ levers: { ...base, maxTradeUsd: 50, autonomy: "autopilot" }, balances: big, prices }, "SOL")).toBe(50);
    expect(mockTradeSizeUsd({ levers: { ...base, reserveFloorUsdc: 95 }, balances: amounts({ USDC: 100 }), prices }, "SOL")).toBe(5);
  });

  it("counts what is already held against the cap, and holds when no room is left", async () => {
    const levers = { ...defaultLevers("balanced"), allowedAssets: ["USDC", "SOL", "ETH"] } as Levers;
    // $60 USDC + $40 ETH: ETH is already at its 40% cap, so ETH gets nothing; SOL still has room.
    expect(mockTradeSizeUsd({ levers, balances: amounts({ USDC: 60, ETH: 40 / 3000 }), prices }, "ETH")).toBe(0);
    expect(mockTradeSizeUsd({ levers, balances: amounts({ USDC: 60, ETH: 40 / 3000 }), prices }, "SOL")).toBeGreaterThan(0);
    // Under the minimum (a $1 vault at a 40% cap): hold rather than propose a trade the guardrails refuse.
    const { decision } = await proposeAndCheck(levers, amounts({ USDC: 1 }));
    expect(decision.action).toBe("HOLD");
    expect(MOCK_MIN_TRADE_USD).toBe(1);
  });
});
