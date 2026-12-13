// The fine-tuning dataset's gold labels and scorer, on synthetic market days (no network).
import { validateDecision } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { FAMILIES, type MarketDay, type Scenario, generate, guardrailContext, rng, score } from "../finetune/scenarios";

const days: MarketDay[] = Array.from({ length: 200 }, (_, i) => {
  const fg = 5 + ((i * 37) % 90);
  return {
    date: new Date(Date.UTC(2024, 0, 1) + i * 86_400_000).toISOString().slice(0, 10),
    t: Date.UTC(2024, 0, 1) + i * 86_400_000,
    fg,
    fgPrev: fg - 3,
    fgClass: fg < 25 ? "Extreme Fear" : fg < 45 ? "Fear" : fg < 55 ? "Neutral" : fg < 75 ? "Greed" : "Extreme Greed",
    px: { SOL: 80 + (i % 50) * 3, ETH: 2000 + (i % 40) * 50, NEAR: 1.5 + (i % 30) * 0.2 },
  };
});

const scenarios = (n: number, seed = 1): Scenario[] =>
  generate(rng(seed), days, n, [0, 1, 2, 3]).map((s, i) => ({ ...s, id: `t-${i}`, split: "eval" }));

describe("fine-tuning scenarios", () => {
  const all = scenarios(600);

  it("covers every family with both outcomes", () => {
    for (const f of FAMILIES) {
      const of = all.filter((s) => s.family === f);
      expect(of.some((s) => s.gold.action === "SWAP")).toBe(true);
      expect(of.some((s) => s.gold.action === "HOLD")).toBe(true);
    }
  });

  it("only labels SWAPs the guardrails would sign, on the thesis asset", () => {
    for (const s of all.filter((x) => x.gold.action === "SWAP")) {
      expect(validateDecision(s.gold, guardrailContext(s.input)).ok).toBe(true);
      expect([s.gold.fromAsset, s.gold.toAsset]).toContain(s.asset);
      expect(s.input.thesis).toContain(`$${s.gold.amountUsd}`);
    }
  });

  it("scores every gold decision as correct", () => {
    for (const s of all) expect(score(s, s.gold)).toMatchObject({ valid: true, correct: true, guardrailReject: false });
  });

  it("is reproducible from the seed", () => {
    expect(scenarios(20, 9).map((s) => s.input.thesis)).toEqual(scenarios(20, 9).map((s) => s.input.thesis));
  });

  it("counts a trade against a HOLD gold as a false swap, and a HOLD against a SWAP gold as missed", () => {
    const holdGold = all.find((s) => s.gold.action === "HOLD" && !s.acceptAlt)!;
    const swapGold = all.find((s) => s.gold.action === "SWAP")!;
    expect(score(holdGold, { ...swapGold.gold })).toMatchObject({ correct: false, falseSwap: true });
    expect(score(swapGold, { ...holdGold.gold })).toMatchObject({ correct: false, missedSwap: true });
    expect(score(swapGold, null)).toMatchObject({ valid: false, correct: false, missedSwap: true });
  });

  it("accepts a smaller trade the guardrails allow when limits block the thesis trade, and only that", () => {
    const buys = all.filter((s) => s.acceptAlt && s.family !== "greed_sell" && s.family !== "take_profit");
    expect(buys.length).toBeGreaterThan(0);
    let checked = 0;
    for (const s of buys) {
      const swap = (amountUsd: number) => ({ ...s.gold, action: "SWAP" as const, fromAsset: "USDC" as const, toAsset: s.asset, amountUsd });
      const amounts = [50, 25, 10, 5, 1];
      const allowed = amounts.find((a) => validateDecision(swap(a), guardrailContext(s.input)).ok);
      const rejected = amounts.find((a) => !validateDecision(swap(a), guardrailContext(s.input)).ok);
      if (allowed !== undefined) {
        expect(score(s, swap(allowed)).correct).toBe(true);
        checked++;
      }
      if (rejected !== undefined) expect(score(s, swap(rejected))).toMatchObject({ correct: false, falseSwap: true, guardrailReject: true });
    }
    expect(checked).toBeGreaterThan(0);
  });
});
