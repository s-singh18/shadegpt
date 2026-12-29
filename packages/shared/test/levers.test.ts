import { describe, expect, it } from "vitest";
import {
  Levers,
  RISK_PRESETS,
  thesisSignalGaps,
  applyPreset,
  defaultLevers,
  effectiveMaxTradeUsd,
  effectiveMaxTradesPerDay,
  effectiveMinTradeGapMin,
  sealViolations,
  withFrequencyLimits,
} from "../src";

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

  describe("trade frequency", () => {
    it("applies the preset's limits when the levers are unset, so strategies sealed before them are covered", () => {
      const legacy = Levers.parse({ ...defaultLevers("balanced") });
      expect(legacy.maxTradesPerDay).toBeUndefined();
      expect(effectiveMaxTradesPerDay(legacy)).toBe(10);
      expect(effectiveMinTradeGapMin(legacy)).toBe(60);
      expect(withFrequencyLimits(legacy)).toMatchObject({ maxTradesPerDay: 10, minTradeGapMin: 60 });
    });

    it("refuses a daily cap above the ceiling or a gap below the floor; tighter is fine", () => {
      const l = defaultLevers("conservative");
      expect(Levers.safeParse({ ...l, maxTradesPerDay: 4 }).success).toBe(false);
      expect(Levers.safeParse({ ...l, minTradeGapMin: 239 }).success).toBe(false);
      expect(Levers.safeParse({ ...l, maxTradesPerDay: 1, minTradeGapMin: 600 }).success).toBe(true);
    });

    it("switching to a stricter preset tightens both", () => {
      const l = { ...defaultLevers("aggressive"), maxTradesPerDay: 20, minTradeGapMin: 30 };
      expect(applyPreset(l, "conservative")).toMatchObject({ maxTradesPerDay: 3, minTradeGapMin: 240 });
      expect(applyPreset({ ...defaultLevers("aggressive") }, "conservative").maxTradesPerDay).toBeUndefined();
    });
  });

  it("requires Max trades to seal an Autopilot strategy, but still parses one sealed without it", () => {
    const auto = { ...defaultLevers("balanced"), autonomy: "autopilot" as const };
    expect(sealViolations(auto)).toEqual(["Autopilot requires Max lifetime trades"]);
    expect(sealViolations({ ...auto, maxLifetimeTrades: 5 })).toEqual([]);
    expect(sealViolations(defaultLevers("balanced"))).toEqual([]); // Copilot: you sign every trade
    expect(Levers.safeParse(auto).success).toBe(true); // the enclave must still open it (and stands it down)
  });
});

describe("thesisSignalGaps: a brief that names a signal the levers don't subscribe to", () => {
  const off = { fearGreed: false, funding: false };
  it("flags each unsubscribed signal the brief mentions", () => {
    const t = "Buy SOL when Fear & Greed is under 30 and perp funding turns negative; sell on my webhook.";
    expect(thesisSignalGaps(t, off).map((g) => g.source)).toEqual(["fearGreed", "funding", "webhook"]);
    expect(thesisSignalGaps("Accumulate when sentiment turns fearful.", off).map((g) => g.source)).toEqual(["fearGreed"]);
  });
  it("is quiet once the signal is subscribed, or when the brief names none", () => {
    expect(thesisSignalGaps("Buy when the crowd is greedy and funding is high.", { fearGreed: true, funding: true })).toEqual([]);
    expect(thesisSignalGaps("Rotate into SOL with a 15% take profit.", off)).toEqual([]);
    expect(thesisSignalGaps("Follow my own signal.", { ...off, webhook: { url: "https://x.example/s" } })).toEqual([]);
  });
  it("matches words, not fragments inside other words", () => {
    expect(thesisSignalGaps("Refunding fees is fine; hold USDC.", off)).toEqual([]);
  });
});
