import { describe, expect, it } from "vitest";
import { Levers, RISK_PRESETS, applyPreset, defaultLevers, effectiveMaxTradeUsd } from "../src";

describe("levers", () => {
  it("every preset's defaults are valid", () => {
    for (const p of ["conservative", "balanced", "aggressive"] as const) {
      expect(Levers.safeParse(defaultLevers(p)).success).toBe(true);
    }
  });

  it("refuses levers looser than the preset", () => {
    const l = { ...defaultLevers("conservative"), maxTradeUsd: RISK_PRESETS.conservative.maxTradeUsd + 1 };
    const r = Levers.safeParse(l);
    expect(r.success).toBe(false);
    const slip = Levers.safeParse({ ...defaultLevers("conservative"), maxSlippageBps: 200 });
    expect(slip.success).toBe(false);
    const alloc = Levers.safeParse({ ...defaultLevers("balanced"), maxAllocationPct: { USDC: 100, NEAR: 90, ETH: 10, SOL: 10 } });
    expect(alloc.success).toBe(false);
  });

  it("requires USDC to be allowed and a https webhook", () => {
    expect(Levers.safeParse({ ...defaultLevers(), allowedAssets: ["SOL", "ETH"] }).success).toBe(false);
    const hook = { ...defaultLevers(), signals: { fearGreed: false, funding: false, webhook: { url: "http://x.test/hook" } } };
    expect(Levers.safeParse(hook).success).toBe(false);
  });

  it("switching to a tighter preset clamps the levers", () => {
    const l = applyPreset(defaultLevers("aggressive"), "conservative");
    expect(Levers.safeParse(l).success).toBe(true);
    expect(l.maxTradeUsd).toBeLessThanOrEqual(250);
    expect(l.maxAllocationPct.SOL).toBe(25);
  });

  it("autopilot is capped at $500", () => {
    expect(effectiveMaxTradeUsd({ autonomy: "autopilot", maxTradeUsd: 5000 })).toBe(500);
    expect(effectiveMaxTradeUsd({ autonomy: "copilot", maxTradeUsd: 5000 })).toBe(5000);
  });

  it("levers sealed before the idle and trade-limit levers existed still parse", () => {
    const { pauseAfterConsecutiveHolds: _, ...legacy } = defaultLevers("balanced");
    const r = Levers.parse(legacy);
    expect(r.pauseAfterConsecutiveHolds).toBe(15);
    expect(r.maxLifetimeTrades).toBeUndefined();
  });

  it("presets neither govern nor clamp the idle and trade-limit levers", () => {
    const l = { ...defaultLevers("aggressive"), pauseAfterConsecutiveHolds: 0, maxLifetimeTrades: 9000 };
    expect(Levers.safeParse(l).success).toBe(true);
    const c = applyPreset(l, "conservative");
    expect(c.pauseAfterConsecutiveHolds).toBe(0);
    expect(c.maxLifetimeTrades).toBe(9000);
  });
});
