// The fine-tuning dataset's gold labels and scorer, on synthetic market days (no network).
import { parseDecision, validateDecision } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { FAMILIES, type MarketDay, type Scenario, compare, generate, guardrailContext, rng, score, traceAction, trainingAnswer } from "../finetune/scenarios";
import { V4_FAMILIES, generateV4 } from "../finetune/scenarios-v4";
import { round } from "../finetune/trace";

/**
 * Every arithmetic or comparison a trace states, recomputed: "a op b is true/false",
 * "P% of ... B = X" and "S seconds ago = H hours". Returns how many were checked.
 */
function recheck(s: Pick<Scenario, "id" | "trace">): number {
  let n = 0;
  for (const m of s.trace!.matchAll(/(-?[\d.]+) (<=|>=|<|>) (-?[\d.]+) is (true|false)/g)) {
    expect(compare(Number(m[1]), m[2] as "<", Number(m[3])), `${s.id}: ${m[0]}`).toBe(m[4] === "true");
    n++;
  }
  for (const m of s.trace!.matchAll(/(\d+)% of \S+ (-?[\d.]+) = (-?[\d.]+)\./g)) {
    expect(round((Number(m[1]) / 100) * Number(m[2])), `${s.id}: ${m[0]}`).toBe(Number(m[3]));
    n++;
  }
  for (const m of s.trace!.matchAll(/(\d+) seconds ago = (\d+) hours/g)) {
    expect(Math.floor(Number(m[1]) / 3600), `${s.id}: ${m[0]}`).toBe(Number(m[2]));
    n++;
  }
  return n;
}

/** Rules, then one check line per numbered rule, then the verdict last; every numbered rule is checked. */
function wellFormed(s: Pick<Scenario, "id" | "trace" | "gold">) {
  const lines = s.trace!.split("\n");
  expect(lines[0], s.id).toMatch(/^Rules: \(1\) /);
  expect(lines.at(-1), s.id).toMatch(/^Decision: (HOLD|SWAP)/);
  expect(traceAction(s.trace!), `${s.id}\n${s.trace}`).toBe(s.gold.action);
  const rules = [...lines[0]!.matchAll(/\((\d+)\) /g)].map((m) => m[1]);
  const checked = lines.slice(1).map((l) => /^\((\d+)\) /.exec(l)?.[1]).filter(Boolean);
  expect(checked, s.id).toEqual(rules);
  // A SWAP only when nothing failed. With several trade rules (each "If ...: trade"), only the one
  // that applies has to be met; the others are checked and fail.
  const branches = (lines[0]!.match(/\(\d+\) If /g) ?? []).length;
  const failed = lines.slice(1, -1).some((l) => {
    const rule = Number(/^\((\d+)\) /.exec(l)?.[1] ?? 0);
    if (rule && rule <= branches) return false;
    return /→ not met\.|→ blocked\.|→ too large\.|→ not enough /.test(l);
  });
  if (s.gold.action === "SWAP") expect(failed, `${s.id}\n${s.trace}`).toBe(false);
  expect(s.trace!.length).toBeLessThanOrEqual(1200);
}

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

  describe("v4 training reasoning (trace)", () => {
    it("is present on every scenario: rules, a check per rule, then a verdict that matches gold", () => {
      for (const s of all) wellFormed(s);
    });

    it("states every comparison with the boolean it actually has", () => {
      let n = 0;
      for (const s of all) n += recheck(s);
      expect(n).toBeGreaterThan(all.length);
    });

    it("writes reasoning first in the training answer, which still parses as a decision", () => {
      for (const s of all.slice(0, 50)) {
        const raw = trainingAnswer(s);
        expect(Object.keys(JSON.parse(raw))[0]).toBe("reasoning");
        expect(parseDecision(raw)).toMatchObject({ action: s.gold.action, reasoning: s.trace });
      }
    });

    it("leaves gold untouched, so the scenario files keep their pre-v3 bytes", () => {
      for (const s of all.slice(0, 50)) {
        const { trace: _t, ...rest } = s;
        expect(Object.keys(rest)).toEqual(["family", "phrasing", "date", "asset", "input", "gold", "acceptAlt", "id", "split"]);
        expect(s.gold.reasoning).not.toContain("Decision:");
      }
    });
  });

  describe("v4 families", () => {
    const v4: Scenario[] = generateV4(rng(3), days, 800, [0, 1, 2, 3]).map((s, i) => ({ ...s, id: `v4-${i}`, split: "eval" }));

    it("covers every family with both outcomes", () => {
      for (const f of V4_FAMILIES) {
        const of = v4.filter((s) => s.family === f);
        expect(of.length, f).toBeGreaterThan(50);
        expect(of.some((s) => s.gold.action === "SWAP"), f).toBe(true);
        expect(of.some((s) => s.gold.action === "HOLD"), f).toBe(true);
      }
    });

    it("trains both directions where the thesis goes either way", () => {
      for (const f of ["band", "alternate"]) {
        const swaps = v4.filter((s) => s.family === f && s.gold.action === "SWAP");
        expect(new Set(swaps.map((s) => s.gold.fromAsset === "USDC")).size, f).toBe(2);
      }
    });

    it("writes well-formed traces whose every stated comparison and sum is right", () => {
      let n = 0;
      for (const s of v4) {
        wellFormed(s);
        n += recheck(s);
      }
      expect(n).toBeGreaterThan(v4.length);
      expect(v4.some((s) => /% of \S+ [\d.]+ = /.test(s.trace!))).toBe(true);
      expect(v4.some((s) => / seconds ago = /.test(s.trace!))).toBe(true);
    });

    it("only labels SWAPs the guardrails would sign, and scores every gold as correct", () => {
      for (const s of v4) {
        if (s.gold.action === "SWAP") {
          expect(validateDecision(s.gold, guardrailContext(s.input)).ok, s.id).toBe(true);
          expect(s.pair, s.id).toEqual({ from: s.gold.fromAsset, to: s.gold.toAsset });
        }
        expect(score(s, s.gold), s.id).toMatchObject({ valid: true, correct: true, guardrailReject: false });
      }
    });

    it("scores the pair the branch chose: the opposite direction is a false swap", () => {
      const swap = v4.find((s) => s.family === "band" && s.gold.action === "SWAP")!;
      const flipped = { ...swap.gold, fromAsset: swap.gold.toAsset, toAsset: swap.gold.fromAsset };
      expect(score(swap, flipped).correct).toBe(false);
    });

    it("accepts an approximate amount only where the thesis is approximate", () => {
      const v = v4.find((s) => s.family === "vague" && s.gold.action === "SWAP")!;
      const fixed = v4.find((s) => s.family === "single" && s.gold.action === "SWAP")!;
      expect(score(v, { ...v.gold, amountUsd: v.gold.amountUsd! * 1.3 }).correct).toBe(true);
      expect(score(fixed, { ...fixed.gold, amountUsd: fixed.gold.amountUsd! * 1.3 }).correct).toBe(false);
    });

    it("never repeats a tick-test thesis or its numbers", () => {
      for (const s of v4) {
        const t = s.input.thesis;
        expect(/(under|below|less than) 30\b/.test(t) && /SOL .*\$150\b/.test(t), t).toBe(false);
        expect(/10% of my spendable/.test(t), t).toBe(false);
        expect(/\$40 /.test(t) && /2 hours/.test(t), t).toBe(false);
      }
    });

    it("is reproducible from the seed", () => {
      const a = generateV4(rng(5), days, 40, [0, 1, 2]).map((s) => s.trace);
      expect(generateV4(rng(5), days, 40, [0, 1, 2]).map((s) => s.trace)).toEqual(a);
    });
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
