// The fine-tuning dataset's gold labels and scorer, on synthetic market days (no network).
import { AUTOPILOT_HARD_CAP_USD, defaultLevers, parseDecision, validateDecision } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { buildMessages } from "../src/llm/prompt";
import { FAMILIES, type MarketDay, type Scenario, compare, generate, guardrailContext, rng, score, traceAction, trainingAnswer } from "../finetune/scenarios";
import { V4_FAMILIES, generateV4 } from "../finetune/scenarios-v4";
import { V5_FAMILIES, V5_HELD_OUT_FRAME, generateV5 } from "../finetune/scenarios-v5";
import { V6_FAMILIES, V6_HELD_OUT_FRAME, generateV6 } from "../finetune/scenarios-v6";
import { V7_FAMILIES, V7_HELD_OUT_FRAME, generateV7, tickClash } from "../finetune/scenarios-v7";
import { V8_FAMILIES, V8_HELD_OUT_FRAME, generateV8, tickClashV8 } from "../finetune/scenarios-v8";
import { round, traceSpec } from "../finetune/trace";

/**
 * Every arithmetic or comparison a trace states, recomputed: "a op b is true/false",
 * "P% of ... B = B × M = X", "A × M = X", "A − B = C", "min(a, b, c) = x[, rounded down to y]",
 * "S seconds ago = H hours" and "S seconds ago = M minutes". Returns how many were checked.
 */
function recheck(s: Pick<Scenario, "id" | "trace">): number {
  let n = 0;
  const t = s.trace!;
  for (const m of t.matchAll(/(-?\d+(?:\.\d+)?) (<=|>=|<|>) (-?\d+(?:\.\d+)?) is (true|false)/g)) {
    expect(compare(Number(m[1]), m[2] as "<", Number(m[3])), `${s.id}: ${m[0]}`).toBe(m[4] === "true");
    n++;
  }
  // Percentages are written out as a multiplication (v5): "25% of spendable_usdc 1710 = 1710 × 0.25 = 427.5."
  expect(t, s.id).not.toMatch(/\d% of \S+ [\d.]+ = [\d.]+\.(\s|$)/);
  for (const m of t.matchAll(/(\d+)% of \S+ (-?\d+(?:\.\d+)?) = (-?\d+(?:\.\d+)?) × (\d+(?:\.\d+)?) = (-?\d+(?:\.\d+)?)\./g)) {
    expect(m[3], `${s.id}: ${m[0]}`).toBe(m[2]);
    expect(Number(m[4]), `${s.id}: ${m[0]}`).toBe(Number(m[1]) / 100);
    n++;
  }
  for (const m of t.matchAll(/(-?\d+(?:\.\d+)?) × (\d+(?:\.\d+)?) = (-?\d+(?:\.\d+)?)/g)) {
    expect(round(Number(m[1]) * Number(m[2])), `${s.id}: ${m[0]}`).toBe(Number(m[3]));
    n++;
  }
  for (const m of t.matchAll(/(-?\d+(?:\.\d+)?) − (?:[A-Z]+ value_usd )?(-?\d+(?:\.\d+)?) = (-?\d+(?:\.\d+)?)/g)) {
    expect(round(Number(m[1]) - Number(m[2])), `${s.id}: ${m[0]}`).toBe(Number(m[3]));
    n++;
  }
  for (const m of t.matchAll(/min\(([-\d., ]+)\) = (-?\d+(?:\.\d+)?)(?:, rounded down to (-?\d+))?\./g)) {
    const terms = m[1]!.split(", ").map(Number);
    expect(round(Math.min(...terms)), `${s.id}: ${m[0]}`).toBe(Number(m[2]));
    if (m[3] !== undefined) expect(Math.floor(Number(m[2])), `${s.id}: ${m[0]}`).toBe(Number(m[3]));
    else expect(Number.isInteger(Number(m[2])) || Number(m[2]) < 1, `${s.id}: ${m[0]}`).toBe(true);
    n++;
  }
  for (const m of t.matchAll(/(\d+) seconds ago = (\d+) (hours|minutes)/g)) {
    expect(Math.floor(Number(m[1]) / (m[3] === "hours" ? 3600 : 60)), `${s.id}: ${m[0]}`).toBe(Number(m[2]));
    n++;
  }
  return n;
}

/** The prompt's market_context, parsed. */
const contextOf = (s: Pick<Scenario, "input">) => {
  const user = buildMessages(s.input)[1]!.content;
  return JSON.parse(user.split("<market_context>\n")[1]!.split("\n</market_context>")[0]!);
};

/**
 * Every number a limit or size line reads from the prompt is the prompt's: max trade, spendable
 * USDC, value_usd, the allocation cap, max_lifetime_trades, lifetime_trades, trades_today,
 * max_trades_per_day, min_minutes_between_trades and recent_trades[0].seconds_ago.
 */
function readsPrompt(s: Scenario): number {
  const c = contextOf(s);
  const t = s.trace!;
  let n = 0;
  const eq = (got: string | undefined, want: unknown, what: string) => {
    expect(got === undefined ? undefined : Number(got), `${s.id}: ${what}\n${t}`).toBe(want);
    n++;
  };
  const line = (re: RegExp) => re.exec(t) ?? undefined;
  const life = line(/^Lifetime trades: (\d+)\. Max lifetime trades: (\d+)\./m);
  if (c.limits.max_lifetime_trades !== undefined && life) {
    eq(life[1], c.short_term.lifetime_trades, "lifetime_trades");
    eq(life[2], c.limits.max_lifetime_trades, "max_lifetime_trades");
  } else expect(life, s.id).toBeUndefined();
  const day = line(/^Trades today: (\d+)\. Max per day: (\d+)\./m);
  const gap = line(/^Last trade (\d+) seconds ago = \d+ minutes\. Min gap: (\d+) minutes\./m);
  if (c.limits.max_trades_per_day === undefined) {
    expect(day, s.id).toBeUndefined();
    expect(gap, s.id).toBeUndefined();
  }
  if (day) {
    eq(day[1], c.short_term.trades_today, "trades_today");
    eq(day[2], c.limits.max_trades_per_day, "max_trades_per_day");
  }
  if (gap) {
    eq(gap[1], c.short_term.recent_trades[0].seconds_ago, "seconds_ago");
    eq(gap[2], c.limits.min_minutes_between_trades, "min_minutes_between_trades");
  }
  const maxT = line(/^Max trade: ([\d.]+)\.$/m);
  if (maxT) eq(maxT[1], c.limits.max_trade_usd, "max_trade_usd");
  const spend = line(/^Spendable USDC: ([\d.]+)\.$/m);
  if (spend) eq(spend[1], c.portfolio.spendable_usdc, "spendable_usdc");
  const room = line(/^([A-Z]+) room under its (\d+)% cap: portfolio ([\d.]+) × [\d.]+ = [\d.]+\. [\d.]+ − [A-Z]+ value_usd ([\d.]+) = /m);
  if (room) {
    eq(room[2], c.limits.max_allocation_pct[room[1]!], "max_allocation_pct");
    eq(room[3], c.portfolio.value_usd, "value_usd");
    eq(room[4], c.portfolio.positions?.[room[1]!]?.value_usd ?? 0, "position value_usd");
  }
  const held = line(/^([A-Z]+) holding: value_usd ([\d.]+)\.$/m);
  if (held) eq(held[2], c.portfolio.positions?.[held[1]!]?.value_usd ?? 0, "position value_usd");
  const needed = line(/^([A-Z]+) holding: \$([\d.]+)\. Needed: /m);
  if (needed) eq(needed[2], c.portfolio.positions?.[needed[1]!]?.value_usd ?? 0, "position value_usd");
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
    return /→ not met\.|→ blocked\.|→ too large\.|→ not enough |→ limit reached\.|→ too soon\.|→ over the cap\./.test(l);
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

  describe("v5 families", () => {
    const v5: Scenario[] = generateV5(rng(11), days, 1400, [0, 1, 2, 3]).map((s, i) => ({ ...s, id: `v5-${i}`, split: "eval" }));
    const of = (f: string) => v5.filter((s) => s.family === f);
    const freq = (s: Scenario) => s.input.levers.maxTradesPerDay !== undefined;

    it("covers every family with both outcomes, most rows with the frequency fields", () => {
      for (const f of V5_FAMILIES) {
        expect(of(f).length, f).toBeGreaterThan(40);
        expect(of(f).some((s) => s.gold.action === "SWAP"), f).toBe(true);
        expect(of(f).some((s) => s.gold.action === "HOLD"), f).toBe(true);
      }
      const share = v5.filter(freq).length / v5.length;
      expect(share).toBeGreaterThan(0.65);
      expect(share).toBeLessThan(0.9);
    });

    it("writes well-formed traces whose every comparison and sum is right, on the numbers the prompt shows", () => {
      let n = 0;
      let read = 0;
      for (const s of v5) {
        wellFormed(s);
        n += recheck(s);
        read += readsPrompt(s);
      }
      expect(n).toBeGreaterThan(v5.length * 2);
      expect(read).toBeGreaterThan(v5.length);
      for (const re of [/^Trades today: .* → limit reached\.$/m, /^Last trade .* minutes\. Min gap: .* → too soon\.$/m, /^Lifetime trades: .* → limit reached\.$/m, /^No trades yet → spacing ok\.$/m, / room under its \d+% cap: /, /, rounded down to \d+\./]) {
        expect(v5.some((s) => re.test(s.trace!)), String(re)).toBe(true);
      }
    });

    it("only labels SWAPs the guardrails would sign (frequency rules included), and scores every gold as correct", () => {
      for (const s of v5) {
        if (s.gold.action === "SWAP") {
          expect(validateDecision(s.gold, guardrailContext(s.input)).ok, s.id).toBe(true);
          expect(s.pair, s.id).toEqual({ from: s.gold.fromAsset, to: s.gold.toAsset });
        }
        expect(score(s, s.gold), s.id).toMatchObject({ valid: true, correct: true, guardrailReject: false });
      }
    });

    it("blocks a met thesis on the daily cap, the spacing or the lifetime cap, and those holds are guardrail-true", () => {
      const blocked = v5.filter((s) => s.gold.action === "HOLD" && /→ (limit reached|too soon)\.$/m.test(s.trace!));
      expect(blocked.length).toBeGreaterThan(v5.length * 0.03);
      for (const s of blocked) {
        const swap = { ...s.gold, action: "SWAP" as const, fromAsset: s.pair!.from, toAsset: s.pair!.to, amountUsd: 1 };
        const rules = validateDecision(swap, guardrailContext(s.input)).violations.map((v) => v.rule);
        expect(rules.some((r) => r === "daily_trade_limit" || r === "trade_spacing" || r === "trade_limit"), `${s.id}\n${s.trace}`).toBe(true);
      }
    });

    it("applies the frequency rules only when the prompt shows them", () => {
      const s = v5.find((x) => freq(x) && /^Trades today: .* → limit reached\.$/m.test(x.trace!))!;
      const { maxTradesPerDay: _d, minTradeGapMin: _g, ...levers } = s.input.levers;
      const hidden = { ...s.input, levers };
      expect(guardrailContext(hidden)).toMatchObject({ tradesToday: 0, lastTradeAt: null });
      expect(contextOf({ input: hidden }).short_term.trades_today).toBeUndefined();
    });

    it("alternation: a fresh strategy that starts with a buy holds none, and the allocation cap blocks rarely", () => {
      const alt = of("alternate");
      const fresh = alt.filter((s) => !s.input.state.trades.length && /^Rules: \(1\) If last \w+ trade was a sell or none yet: buy/.test(s.trace!));
      expect(fresh.length).toBeGreaterThan(5);
      for (const s of fresh) expect(s.input.balances[s.asset], `${s.id} ${s.input.thesis}\n${s.trace}`).toBe(0);
      expect(fresh.some((s) => s.gold.action === "SWAP")).toBe(true);
      const overCap = alt.filter((s) => /would be .*% of the portfolio/.test(s.trace!)).length / alt.length;
      expect(overCap).toBeLessThan(0.08);
      expect(alt.filter((s) => s.gold.action === "SWAP").length / alt.length).toBeGreaterThan(0.3);
    });

    it("OR rules: a SWAP often has just one of its rules met", () => {
      const swaps = of("or").filter((s) => s.gold.action === "SWAP");
      const oneMet = swaps.filter((s) => (s.trace!.match(/→ met\./g) ?? []).length === 1);
      expect(oneMet.length / swaps.length).toBeGreaterThan(0.5);
      for (const s of swaps) expect(s.trace, s.id).toMatch(/^Rule \d applies\.$/m);
    });

    it("fit to the limits: each term binds somewhere, and the size is the floor of the smallest", () => {
      const swaps = of("fit").filter((s) => s.gold.action === "SWAP");
      const bound = new Set<string>();
      for (const s of swaps) {
        const m = /^Size: min\(([^)]*)\) = /m.exec(s.trace!)!;
        const terms = m[1]!.split(", ").map(Number);
        const i = terms.indexOf(Math.min(...terms));
        bound.add(`${s.gold.fromAsset === "USDC" ? "buy" : "sell"}-${i}`);
        expect(s.gold.amountUsd, s.id).toBe(Math.floor(Math.min(...terms)));
        expect(s.gold.amountUsd!, s.id).toBeLessThanOrEqual(Math.min(s.input.levers.maxTradeUsd, s.input.levers.autonomy === "autopilot" ? AUTOPILOT_HARD_CAP_USD : Infinity));
      }
      expect([...bound].sort()).toEqual(["buy-0", "buy-1", "buy-2", "sell-0", "sell-1"]);
      expect(of("fit").some((s) => /Decision: HOLD, no room to trade\./.test(s.trace!))).toBe(true);
    });

    it("never repeats a tick-test thesis or its numbers, nor a held-out tick shape", () => {
      for (const s of v5) {
        const t = s.input.thesis;
        expect(/(under|below|less than) 30\b/.test(t) && /SOL .*\$150\b/.test(t), t).toBe(false);
        expect(/\b10% of my spendable/.test(t), t).toBe(false);
        expect(/\$40 /.test(t) && /\b2 hours/.test(t), t).toBe(false);
        if (s.family === "or") expect(s.trace, s.id).not.toMatch(/Fear & Greed (below|above|at or below|at or above) 75\b|ETH price (below|above|at or below|at or above) \$4000\b/);
        expect(/as much .* as my limits allow/.test(t), t).toBe(false);
        // Held-out shapes: an "unless" exception, a condition on another asset, a cap per day.
        expect(/\bunless\b/i.test(t), t).toBe(false);
        expect(/per day|a day\b|today/i.test(t), t).toBe(false);
        for (const c of ["SOL", "ETH", "NEAR"].filter((x) => x !== s.asset)) expect(t.includes(c), t).toBe(false);
      }
      for (const s of of("fit")) {
        expect(s.input.levers.maxTradeUsd, s.id).not.toBe(150);
        expect(s.input.levers.reserveFloorUsdc, s.id).not.toBe(1600);
      }
    });

    it("keeps the original theses' unseen phrasing out", () => {
      expect(of("classic").some((s) => s.phrasing === V5_HELD_OUT_FRAME)).toBe(false);
    });

    it("is reproducible from the seed", () => {
      const a = generateV5(rng(5), days, 40, [0, 1, 2]).map((s) => s.trace);
      expect(generateV5(rng(5), days, 40, [0, 1, 2]).map((s) => s.trace)).toEqual(a);
    });
  });

  describe("v6 families", () => {
    const v6: Scenario[] = generateV6(rng(13), days, 1200, [0, 1, 2, 3]).map((s, i) => ({ ...s, id: `v6-${i}`, split: "eval" }));
    const of = (f: string) => v6.filter((s) => s.family === f);
    const freq = (s: Scenario) => s.input.levers.maxTradesPerDay !== undefined;
    const SELL_ALL = /^([A-Z]+) holding: \$([\d.]+)\. Needed: \$(\d+)\. [\d.]+ >= \d+ is false\. \d+ × 0\.95 = [\d.]+\. [\d.]+ >= [\d.]+ is (true|false) → (sell the whole holding, \$([\d.]+)|not enough [A-Z]+)\.$/m;

    it("covers every family with both outcomes, most rows with the frequency fields", () => {
      for (const f of V6_FAMILIES) {
        expect(of(f).length, f).toBeGreaterThan(100);
        expect(of(f).some((s) => s.gold.action === "SWAP"), f).toBe(true);
        expect(of(f).some((s) => s.gold.action === "HOLD"), f).toBe(true);
      }
      const share = v6.filter(freq).length / v6.length;
      expect(share).toBeGreaterThan(0.6);
      expect(share).toBeLessThan(0.9);
      const alloc = of("alloc_near").filter(freq).length / of("alloc_near").length;
      expect(alloc).toBeGreaterThan(0.3);
      expect(alloc).toBeLessThan(0.7);
    });

    it("writes well-formed traces whose every comparison and sum is right, on the numbers the prompt shows", () => {
      let n = 0;
      let read = 0;
      for (const s of v6) {
        wellFormed(s);
        n += recheck(s);
        read += readsPrompt(s);
      }
      expect(n).toBeGreaterThan(v6.length * 2);
      expect(read).toBeGreaterThan(v6.length);
    });

    it("only labels SWAPs the guardrails would sign, never shows a drawdown breach, and scores every gold as correct", () => {
      for (const s of v6) {
        if (s.gold.action === "SWAP") {
          expect(validateDecision(s.gold, guardrailContext(s.input)).ok, `${s.id}\n${s.trace}`).toBe(true);
          expect(s.pair, s.id).toEqual({ from: s.gold.fromAsset, to: s.gold.toAsset });
        }
        // The loop stands down on a breach before the model runs, so no prompt shows one.
        expect(validateDecision({ ...s.gold, action: "HOLD" }, guardrailContext(s.input)).ok, s.id).toBe(true);
        expect(score(s, s.gold), s.id).toMatchObject({ valid: true, correct: true, guardrailReject: false });
      }
    });

    it("sell-backs: a fee-shaved holding within 5% is sold whole, a shorter one holds", () => {
      const lines = of("sellback").map((s) => ({ s, m: SELL_ALL.exec(s.trace!) })).filter((x) => x.m);
      const all = lines.filter((x) => x.m![4] === "true");
      expect(all.filter((x) => x.s.gold.action === "SWAP").length).toBeGreaterThan(40);
      expect(lines.some((x) => x.m![4] === "false")).toBe(true);
      for (const { s, m } of lines) {
        const held = Number(m![2]);
        const size = Number(m![3]);
        expect(held, s.id).toBeLessThan(size);
        expect(held >= size * 0.95, `${s.id}\n${s.trace}`).toBe(m![4] === "true");
        if (m![4] === "true") {
          expect(Number(m![6]), s.id).toBe(held);
          if (s.gold.action === "SWAP") expect(s.gold.amountUsd, s.id).toBe(held);
        } else expect(s.gold.action, s.id).toBe("HOLD");
      }
      // Every other trace keeps the literal size: the rule is only for selling back the strategy's own buy.
      for (const s of v6.filter((x) => x.family !== "sellback")) expect(s.trace, s.id).not.toMatch(/× 0\.95 = /);
    });

    it("thresholds next to the index: equality, and the classification pointing the other way", () => {
      const edge = of("edge");
      const fgRule = (s: Scenario) => /^\(1\) Fear & Greed is (\d+)\. \d+ (<|>|<=|>=) (\d+) is (true|false)/m.exec(s.trace!);
      const rows = edge.map((s) => ({ s, m: fgRule(s) })).filter((x) => x.m);
      expect(rows.length).toBeGreaterThan(edge.length / 2);
      for (const { s, m } of rows) expect(Math.abs(Number(m![1]) - Number(m![3])), s.id).toBeLessThanOrEqual(5);
      expect(rows.some(({ m }) => m![1] === m![3])).toBe(true);
      const cls = (s: Scenario) => s.input.signals[0]!.values.classification as string;
      expect(rows.some(({ s }) => s.gold.action === "HOLD" && s.gold.fromAsset === null && /Greed/.test(cls(s)) && /^Rules: .*Fear & Greed (above|at or above)/.test(s.trace!))).toBe(true);
      expect(rows.some(({ s }) => s.gold.action === "HOLD" && /Fear/.test(cls(s)) && /^Rules: .*Fear & Greed (below|at or below)/.test(s.trace!))).toBe(true);
    });

    it("allocation: the room under the cap is written out whether the buy fits or not", () => {
      const a = of("alloc_near");
      expect(a.some((s) => / room under its \d+% cap: .* is true → ok\.$/m.test(s.trace!) && s.gold.action === "SWAP")).toBe(true);
      expect(a.some((s) => / room under its \d+% cap: .* is false → over the cap\.$/m.test(s.trace!) && s.gold.action === "HOLD")).toBe(true);
      expect(v6.some((s) => /would be .*% of the portfolio/.test(s.trace!) && s.gold.fromAsset === "USDC")).toBe(false);
    });

    it("down days: day_start_value_usd above value_usd, inside the limit", () => {
      for (const s of of("downday")) {
        const c = contextOf(s);
        expect(c.portfolio.day_start_value_usd, s.id).toBeGreaterThan(c.portfolio.value_usd);
      }
      expect(v6.filter((s) => contextOf(s).portfolio.day_start_value_usd !== contextOf(s).portfolio.value_usd).length / v6.length).toBeGreaterThan(0.5);
    });

    it("per-side caps: exactly reached holds, one short trades", () => {
      const c = of("cap_edge");
      const count = (s: Scenario) => /^\(\d\) \w+ (buy|sell)s in recent_trades: (\d+)\. \d+ < (\d+)/m.exec(s.trace!);
      expect(c.some((s) => s.gold.action === "HOLD" && count(s)?.[2] === count(s)?.[3])).toBe(true);
      expect(c.some((s) => s.gold.action === "SWAP" && Number(count(s)?.[2]) === Number(count(s)?.[3]) - 1)).toBe(true);
    });

    it("never repeats a tick-test thesis or its numbers, a held-out tick shape, or eval-163's wording", () => {
      for (const s of v6) {
        const t = s.input.thesis;
        expect(/\$40 /.test(t) && /\b2 hours/.test(t), t).toBe(false);
        expect(/\$65 of SOL/.test(t), t).toBe(false);
        expect(/\$70 of SOL/.test(t), t).toBe(false);
        expect(/between \d+ and \d+/i.test(t), t).toBe(false);
        expect(/\b(hold|own) (no|none|any)\b|when I hold|if I hold/i.test(t), t).toBe(false);
        expect(/crowd gets greedy|index greater than/i.test(t), t).toBe(false);
        expect(/\bunless\b/i.test(t), t).toBe(false);
        expect(/per day|a day\b|today/i.test(t), t).toBe(false);
        for (const c of ["SOL", "ETH", "NEAR"].filter((x) => x !== s.asset)) expect(t.includes(c), t).toBe(false);
        // The tick sell cap: a Fear & Greed level, at most 2 sells.
        expect(s.trace, s.id).not.toMatch(/^Rules: \(1\) Fear & Greed (above|at or above) \d+\. \(2\) Fewer than 2 \w+ sells/);
      }
    });

    it("keeps the held-out frame out of the frames it is given", () => {
      expect(generateV6(rng(5), days, 60, [0, 1, 2]).some((s) => s.phrasing === V6_HELD_OUT_FRAME)).toBe(false);
    });

    it("v7's opt-in changes only the sell-all clause, and writes it only where its check line is", () => {
      const fixed: Scenario[] = generateV6(rng(13), days, 1200, [0, 1, 2, 3], undefined, undefined, { allIfShortWhenShort: true }).map((s, i) => ({ ...s, id: `v6f-${i}`, split: "eval" }));
      expect(fixed.length).toBe(v6.length);
      let changed = 0;
      for (const [i, s] of fixed.entries()) {
        const o = v6[i]!;
        expect(s.input, s.id).toEqual(o.input);
        const { reasoning: _a, ...g } = s.gold;
        const { reasoning: _b, ...og } = o.gold;
        expect(g, s.id).toEqual(og);
        const [rules, ...rest] = s.trace!.split("\n");
        const [oRules, ...oRest] = o.trace!.split("\n");
        expect(rest, s.id).toEqual(oRest);
        if (rules !== oRules) {
          changed++;
          expect(rules, s.id).toBe(oRules!.replace(/ \(all of it if the holding is under \$\d+ but within 5%\)/g, ""));
        }
        expect(/all of it if/.test(s.trace!), `${s.id}\n${s.trace}`).toBe(/ × 0\.95 = /.test(s.trace!));
      }
      expect(changed).toBeGreaterThan(of("sellback").length / 2);
    });

    it("is reproducible from the seed", () => {
      const a = generateV6(rng(5), days, 40, [0, 1, 2]).map((s) => s.trace);
      expect(generateV6(rng(5), days, 40, [0, 1, 2]).map((s) => s.trace)).toEqual(a);
    });
  });

  describe("v7 families", () => {
    const v7: Scenario[] = generateV7(rng(17), days, 1200, [0, 1, 2, 3]).map((s, i) => ({ ...s, id: `v7-${i}`, split: "eval" }));
    const of = (f: string) => v7.filter((s) => s.family === f);
    const freq = (s: Scenario) => s.input.levers.maxTradesPerDay !== undefined;
    const tradesOf = (s: Scenario) => s.input.state.trades.filter((t) => t.fromAsset === s.asset || t.toAsset === s.asset);

    it("covers every family with both outcomes, most rows with the frequency fields", () => {
      for (const f of V7_FAMILIES) {
        expect(of(f).length, f).toBeGreaterThan(150);
        expect(of(f).some((s) => s.gold.action === "SWAP"), f).toBe(true);
        expect(of(f).some((s) => s.gold.action === "HOLD"), f).toBe(true);
      }
      const share = v7.filter(freq).length / v7.length;
      expect(share).toBeGreaterThan(0.6);
      expect(share).toBeLessThan(0.9);
    });

    it("writes well-formed traces whose every comparison and sum is right, on the numbers the prompt shows", () => {
      let n = 0;
      let read = 0;
      for (const s of v7) {
        wellFormed(s);
        n += recheck(s);
        read += readsPrompt(s);
      }
      expect(n).toBeGreaterThan(v7.length * 2);
      expect(read).toBeGreaterThan(v7.length);
    });

    it("only labels SWAPs the guardrails would sign, never shows a drawdown breach, and scores every gold as correct", () => {
      for (const s of v7) {
        if (s.gold.action === "SWAP") {
          expect(validateDecision(s.gold, guardrailContext(s.input)).ok, `${s.id}\n${s.trace}`).toBe(true);
          expect(s.pair, s.id).toEqual({ from: s.gold.fromAsset, to: s.gold.toAsset });
        }
        expect(validateDecision({ ...s.gold, action: "HOLD" }, guardrailContext(s.input)).ok, s.id).toBe(true);
        expect(score(s, s.gold), s.id).toMatchObject({ valid: true, correct: true, guardrailReject: false });
      }
    });

    it("the first trade: no trades yet, and the first buy or sell is made", () => {
      const none = of("first_trade").filter((s) => !tradesOf(s).length);
      expect(none.length).toBeGreaterThan(of("first_trade").length / 3);
      const swaps = none.filter((s) => s.gold.action === "SWAP");
      expect(new Set(swaps.map((s) => s.gold.fromAsset === "USDC")).size).toBe(2);
      for (const s of swaps) expect(s.trace, s.id).toMatch(/No \w+ trades yet → met\./);
      for (const s of none.filter((x) => x.gold.toAsset === x.asset && /^Rules: \(1\) If last \w+ trade was a sell or none yet: buy/.test(x.trace!))) expect(s.input.balances[s.asset], s.id).toBe(0);
      expect(of("first_trade").some((s) => tradesOf(s).length === 1 && s.gold.fromAsset === s.asset)).toBe(true);
    });

    it("sell-backs: the sell-all clause only where it applies; a holding that covers the size sells exactly the size", () => {
      for (const s of v7) {
        expect(/all of it if/.test(s.trace!), `${s.id}\n${s.trace}`).toBe(/ × 0\.95 = /.test(s.trace!));
        const held = s.gold.fromAsset === s.asset ? Number(contextOf(s).portfolio.positions?.[s.asset]?.value_usd ?? 0) : 0;
        const size = Number(/sell \$(\d+) of /.exec(s.trace!)?.[1] ?? Infinity);
        if (s.gold.action === "SWAP" && s.gold.fromAsset === s.asset && held >= size) expect(s.gold.amountUsd, `${s.id}\n${s.trace}`).toBe(size);
      }
      const big = of("sellback_big").filter((s) => s.gold.action === "SWAP");
      expect(big.length).toBeGreaterThan(50);
      for (const s of big) {
        expect(s.gold.fromAsset, s.id).toBe(s.asset);
        expect(s.trace, s.id).not.toMatch(/all of it|whole holding/);
      }
      const wellAbove = big.filter((s) => Number(contextOf(s).portfolio.positions[s.asset].value_usd) >= 1.25 * s.gold.amountUsd!);
      expect(wellAbove.length / big.length).toBeGreaterThan(0.7);
    });

    it("spacing: a last trade minutes ago is 0 hours, and gaps an hour or more are read both ways", () => {
      const sp = of("spacing_min");
      const gap = (s: Scenario) => /^\(\d\) Last trade (\d+) seconds ago = (\d+) hours\. \d+ >= (\d+) is (true|false)/m.exec(s.trace!);
      const rows = sp.map((s) => ({ s, m: gap(s) })).filter((x) => x.m);
      expect(rows.length).toBeGreaterThan(sp.length * 0.8);
      const minutes = rows.filter(({ m }) => Number(m![1]) < 3600);
      expect(minutes.length).toBeGreaterThan(rows.length / 4);
      for (const { s, m } of minutes) {
        expect(m![2], s.id).toBe("0");
        expect(s.gold.action, s.id).toBe("HOLD");
      }
      const hours = rows.filter(({ m }) => Number(m![2]) >= 1);
      expect(hours.some(({ m }) => m![4] === "true")).toBe(true);
      expect(hours.some(({ m }) => m![4] === "false")).toBe(true);
    });

    it("ranges: both bounds checked, ends included, inside and outside on each side, never worded \"between\"", () => {
      const re = /^\(1\) (?:Fear & Greed is |\w+ price is \$|\w+ allocation is )(-?[\d.]+)%?\. [\d.]+ >= ([\d.]+) is (true|false)\. [\d.]+ <= ([\d.]+) is (true|false) → (met|not met)\.$/m;
      const rows = of("range").map((s) => ({ s, m: re.exec(s.trace!) }));
      for (const { s, m } of rows) {
        expect(m, `${s.id}\n${s.trace}`).not.toBeNull();
        expect(s.trace, s.id).toMatch(/^Rules: \(1\) .* at or above \$?[\d.]+%? and at or below \$?[\d.]+%?\./);
        expect(m![6] === "met", s.id).toBe(m![3] === "true" && m![5] === "true");
        expect(/between/i.test(s.input.thesis), s.input.thesis).toBe(false);
      }
      const at = (f: (x: number, lo: number, hi: number) => boolean) => rows.some(({ m }) => f(Number(m![1]), Number(m![2]), Number(m![4])));
      expect(at((x, lo) => x === lo)).toBe(true);
      expect(at((x, _lo, hi) => x === hi)).toBe(true);
      expect(at((x, lo, hi) => x > lo && x < hi)).toBe(true);
      expect(at((x, lo) => x < lo)).toBe(true);
      expect(at((x, _lo, hi) => x > hi)).toBe(true);
      expect(new Set(rows.map(({ s }) => /^Rules: \(1\) (Fear & Greed|\w+ price|\w+ allocation)/.exec(s.trace!)![1]!.replace(/^\w+ /, ""))).size).toBe(3);
    });

    it("tight caps: 5-20%, the room always written, both outcomes, and never an allocation over 100%", () => {
      const c = of("cap_tight");
      for (const s of c) {
        const capPct = s.input.levers.maxAllocationPct[s.asset];
        expect(capPct, s.id).toBeGreaterThanOrEqual(5);
        expect(capPct, s.id).toBeLessThanOrEqual(20);
        expect([9, 13], s.id).not.toContain(capPct);
      }
      expect(c.some((s) => / room under its \d+% cap: .* is true → ok\.$/m.test(s.trace!) && s.gold.action === "SWAP")).toBe(true);
      expect(c.some((s) => / room under its \d+% cap: .* is false → over the cap\.$/m.test(s.trace!) && s.gold.action === "HOLD")).toBe(true);
      expect(c.some((s) => / value_usd [\d.]+ = -[\d.]+\. /.test(s.trace!))).toBe(true);
      for (const s of v7) for (const m of s.trace!.matchAll(/would be ([\d.]+)% of the portfolio/g)) expect(Number(m[1]), s.id).toBeLessThanOrEqual(100);
      expect(v7.some((s) => /would be .*% of the portfolio/.test(s.trace!) && s.gold.fromAsset === "USDC")).toBe(false);
    });

    it("never repeats a tick-test thesis or its numbers, nor a held-out wording", () => {
      for (const s of v7) {
        const t = s.input.thesis;
        expect(tickClash(t, s.asset), t).toBe(false);
        for (const c of ["SOL", "ETH", "NEAR"].filter((x) => x !== s.asset)) expect(t.includes(c), t).toBe(false);
        expect(/Never make two/.test(t), t).toBe(false);
      }
      expect(tickClash("Buy $35 of ETH while Fear & Greed is between 40 and 50, both ends included. Otherwise hold.", "ETH")).toBe(true);
      expect(tickClash("Buy $50 of NEAR whenever NEAR is in the $2.40–$2.60 window, edges included. Otherwise hold.", "NEAR")).toBe(true);
      expect(tickClash("Buy $80 of ETH each time Fear & Greed is below 60. Otherwise hold.", "ETH")).toBe(true);
    });

    it("keeps the held-out frame out of the frames it is given", () => {
      expect(generateV7(rng(5), days, 60, [0, 1, 2]).some((s) => s.phrasing === V7_HELD_OUT_FRAME)).toBe(false);
    });

    it("is reproducible from the seed", () => {
      const a = generateV7(rng(5), days, 40, [0, 1, 2]).map((s) => s.trace);
      expect(generateV7(rng(5), days, 40, [0, 1, 2]).map((s) => s.trace)).toEqual(a);
    });

    it("v8's training mode puts the sell-all clause on every sell-back rule and changes nothing else", () => {
      const always: Scenario[] = generateV7(rng(17), days, 1200, [0, 1, 2, 3], undefined, undefined, { allIfShortWhenShort: false }).map((s, i) => ({ ...s, id: `v7a-${i}`, split: "eval" }));
      expect(always.length).toBe(v7.length);
      let changed = 0;
      for (const [i, s] of always.entries()) {
        const o = v7[i]!;
        expect(s.input, s.id).toEqual(o.input);
        const { reasoning: _a, ...g } = s.gold;
        const { reasoning: _b, ...og } = o.gold;
        expect(g, s.id).toEqual(og);
        const [rules, ...rest] = s.trace!.split("\n");
        const [oRules, ...oRest] = o.trace!.split("\n");
        expect(rest, s.id).toEqual(oRest);
        if (rules !== oRules) {
          changed++;
          expect(rules!.replace(/ \(all of it if the holding is under \$\d+ but within 5%\)/g, ""), s.id).toBe(oRules!.replace(/ \(all of it if the holding is under \$\d+ but within 5%\)/g, ""));
        }
        // Every sell-back rule carries the clause; the check line only where the holding is short.
        for (const m of rules!.matchAll(/sell \$(\d+) of (\w+) for USDC( \(all of it)?/g)) if (/a buy: sell|a buy and .*: sell/.test(rules!)) expect(m[3] !== undefined || !/If last \w+ trade was a buy/.test(rules!), `${s.id}\n${s.trace}`).toBe(true);
      }
      expect(changed).toBeGreaterThan(of("sellback_big").length / 2);
    });
  });

  describe("v8 families", () => {
    const v8: Scenario[] = generateV8(rng(19), days, 1200, [0, 1, 2, 3]).map((s, i) => ({ ...s, id: `v8-${i}`, split: "eval" }));
    const of = (f: string) => v8.filter((s) => s.family === f);
    const freq = (s: Scenario) => s.input.levers.maxTradesPerDay !== undefined;
    const tradesOf = (s: Scenario) => s.input.state.trades.filter((t) => t.fromAsset === s.asset || t.toAsset === s.asset);
    const SELL_ALL = /^([A-Z]+) holding: \$([\d.]+)\. Needed: \$(\d+)\. [\d.]+ >= \d+ is false\. \d+ × 0\.95 = [\d.]+\. [\d.]+ >= [\d.]+ is (true|false) → (sell the whole holding, \$([\d.]+)|not enough [A-Z]+)\.$/m;

    it("covers every family with both outcomes, most rows with the frequency fields", () => {
      for (const f of V8_FAMILIES) {
        expect(of(f).length, f).toBeGreaterThan(250);
        expect(of(f).some((s) => s.gold.action === "SWAP"), f).toBe(true);
        expect(of(f).some((s) => s.gold.action === "HOLD"), f).toBe(true);
      }
      const share = v8.filter(freq).length / v8.length;
      expect(share).toBeGreaterThan(0.6);
      expect(share).toBeLessThan(0.9);
    });

    it("writes well-formed traces whose every comparison and sum is right, on the numbers the prompt shows", () => {
      let n = 0;
      let read = 0;
      for (const s of v8) {
        wellFormed(s);
        n += recheck(s);
        read += readsPrompt(s);
      }
      expect(n).toBeGreaterThan(v8.length * 2);
      expect(read).toBeGreaterThan(v8.length);
    });

    it("only labels SWAPs the guardrails would sign, never shows a drawdown breach, and scores every gold as correct", () => {
      for (const s of v8) {
        if (s.gold.action === "SWAP") {
          expect(validateDecision(s.gold, guardrailContext(s.input)).ok, `${s.id}\n${s.trace}`).toBe(true);
          expect(s.pair, s.id).toEqual({ from: s.gold.fromAsset, to: s.gold.toAsset });
        }
        expect(validateDecision({ ...s.gold, action: "HOLD" }, guardrailContext(s.input)).ok, s.id).toBe(true);
        expect(score(s, s.gold), s.id).toMatchObject({ valid: true, correct: true, guardrailReject: false });
      }
    });

    it("sell-backs: the clause on every sell-back rule; a fee-shaved holding is sold whole, a shorter one holds, a bigger one sells the size", () => {
      for (const s of v8) {
        const rules = s.trace!.split("\n")[0]!;
        for (const m of rules.matchAll(/(\(\d+\) If last \w+ trade was a buy[^:]*): sell \$(\d+) of \w+ for USDC([^.]*)\./g)) expect(m[3], `${s.id}\n${rules}`).toBe(` (all of it if the holding is under $${m[2]} but within 5%)`);
      }
      const lines = of("sellback_short").map((s) => ({ s, m: SELL_ALL.exec(s.trace!) })).filter((x) => x.m);
      expect(lines.filter((x) => x.m![4] === "true" && x.s.gold.action === "SWAP").length).toBeGreaterThan(80);
      expect(lines.filter((x) => x.m![4] === "false").length).toBeGreaterThan(30);
      for (const { s, m } of lines) {
        const held = Number(m![2]);
        const size = Number(m![3]);
        expect(held >= size * 0.95, `${s.id}\n${s.trace}`).toBe(m![4] === "true");
        if (m![4] === "true" && s.gold.action === "SWAP") expect(s.gold.amountUsd, s.id).toBe(held);
        if (m![4] === "false") expect(s.gold.action, s.id).toBe("HOLD");
      }
      // A holding that covers the size sells exactly the size.
      const covered = of("sellback_short").filter((s) => s.gold.action === "SWAP" && s.gold.fromAsset === s.asset && !SELL_ALL.test(s.trace!));
      expect(covered.length).toBeGreaterThan(20);
      for (const s of covered) expect(s.gold.amountUsd, s.id).toBe(Number(/sell \$(\d+) of /.exec(s.trace!)![1]));
      // After just the first buy, too.
      expect(of("sellback_short").some((s) => tradesOf(s).length === 1 && s.gold.action === "SWAP" && SELL_ALL.test(s.trace!))).toBe(true);
      // Sizes spread wide, never 55.
      const sizes = new Set(of("sellback_short").map((s) => Number(/sell \$(\d+) of /.exec(s.trace!)?.[1])));
      expect(sizes.size).toBeGreaterThan(14);
      for (const s of v8) expect(/\$55\b/.test(s.input.thesis), s.input.thesis).toBe(false);
    });

    it("exceptions: checked as their negation, blocked or not, and never worded \"unless\"", () => {
      const ex = of("except");
      const re = /^\(2\) .*?(-?[\d.]+) (<|>|<=|>=) (-?[\d.]+) is (true|false) → (blocked → not met|not blocked → met)\.$/m;
      for (const s of ex) {
        expect(s.trace, s.id).toMatch(/^Rules: \(1\) .*\(2\) Not blocked by: /);
        const m = re.exec(s.trace!);
        expect(m, `${s.id}\n${s.trace}`).not.toBeNull();
        expect(m![5], s.id).toBe(m![4] === "true" ? "blocked → not met" : "not blocked → met");
        if (m![4] === "true") expect(s.gold.action, s.id).toBe("HOLD");
        expect(/\bunless\b/i.test(s.input.thesis), s.input.thesis).toBe(false);
      }
      const fired = ex.filter((s) => /→ blocked → not met\./.test(s.trace!) && /^\(1\) .*→ met\.$/m.test(s.trace!));
      expect(fired.length).toBeGreaterThan(ex.length / 6);
      expect(ex.filter((s) => s.gold.action === "SWAP" && /→ not blocked → met\./.test(s.trace!)).length).toBeGreaterThan(ex.length / 3);
      for (const w of [/except when/, /but not if/, /except if/, /as long as \w+.* is not (above|below)/, /Skip it if|Skip the trade if|Don't trade if/]) expect(ex.some((s) => w.test(s.input.thesis)), String(w)).toBe(true);
      // Another asset's price, written into allowed_assets so the prompt shows it.
      const cross = ex.filter((s) => /^Rules: .*Not blocked by: (\w+) price/.exec(s.trace!)?.[1] !== undefined && /^Rules: .*Not blocked by: (\w+) price/.exec(s.trace!)![1] !== s.asset);
      expect(cross.length).toBeGreaterThan(10);
      for (const s of cross) expect(s.input.levers.allowedAssets, s.id).toContain(/Not blocked by: (\w+) price/.exec(s.trace!)![1]);
    });

    it("alternation by side: buy-first and sell-first about even, the rule order often reversed", () => {
      const alt = of("alt_side");
      const sellFirst = alt.filter((s) => /^Rules: .*If last \w+ trade was a buy or none yet: sell/.test(s.trace!));
      expect(sellFirst.length / alt.length).toBeGreaterThan(0.35);
      expect(sellFirst.length / alt.length).toBeLessThan(0.65);
      // Reversed: rule (1) is the branch for after a trade (no "none yet"), rule (2) the first trade's.
      const reversed = alt.filter((s) => /^Rules: \(1\) If last \w+ trade was a (buy|sell): /.test(s.trace!));
      expect(reversed.length / alt.length).toBeGreaterThan(0.35);
      expect(reversed.length / alt.length).toBeLessThan(0.65);
      // Rule 1 and rule 2 each apply on both sides.
      const applies = (n: number, side: "USDC" | "asset") => alt.some((s) => s.gold.action === "SWAP" && s.trace!.includes(`Rule ${n} applies.`) && (side === "USDC" ? s.gold.fromAsset === "USDC" : s.gold.fromAsset === s.asset));
      for (const n of [1, 2]) for (const side of ["USDC", "asset"] as const) expect(applies(n, side), `rule ${n} ${side}`).toBe(true);
    });

    it("the first trade: no trades yet, buy-first and sell-first about even", () => {
      const none = of("first_trade").filter((s) => !tradesOf(s).length && s.gold.action === "SWAP");
      expect(none.length).toBeGreaterThan(60);
      const buys = none.filter((s) => s.gold.fromAsset === "USDC").length / none.length;
      expect(buys).toBeGreaterThan(0.45);
      expect(buys).toBeLessThan(0.8);
      for (const s of none) expect(s.trace, s.id).toMatch(/No \w+ trades yet → met\./);
    });

    it("never repeats a tick-test thesis or its numbers, nor a held-out wording", () => {
      for (const s of v8) {
        const t = s.input.thesis;
        expect(tickClashV8(t, s.asset), t).toBe(false);
        expect(/between \$?\d/i.test(t), t).toBe(false);
        if (s.family !== "except") for (const c of ["SOL", "ETH", "NEAR"].filter((x) => x !== s.asset)) expect(t.includes(c), t).toBe(false);
      }
      expect(tickClashV8("Buy $45 of ETH whenever Fear & Greed is below 40, unless ETH is above $3,000. Otherwise hold.", "ETH")).toBe(true);
      expect(tickClashV8("Rotate between buying $85 of SOL and selling those $85 back to USDC. The first trade is a buy, and at least 2 hours must separate any two trades.", "SOL")).toBe(true);
      expect(tickClashV8("Sell $60 of NEAR when Fear & Greed is above 60, but hold off if NEAR trades under $2.20. Otherwise hold.", "NEAR")).toBe(true);
      expect(tickClashV8("See-saw on ETH: sell $75 of it to USDC, then buy $75 back, then sell again, and so on, with 2 hours or more between trades. Start with a sell.", "ETH")).toBe(true);
      expect(tickClashV8("Buy $35 of ETH while Fear & Greed is between 40 and 50, both ends included. Otherwise hold.", "ETH")).toBe(true);
      expect(tickClashV8("Alternate between buying $40 of NEAR with USDC and selling $40 of NEAR back to USDC, starting with a buy. Wait at least 2 hours between trades.", "NEAR")).toBe(true);
      // v3's alternation wording itself, on other numbers, is trained.
      expect(v8.some((s) => /^Alternate between buying \$\d+ of \w+ with USDC and selling/.test(s.input.thesis))).toBe(true);
      expect(tickClashV8("Take turns on ETH: buy $55 of it, then sell $55 back, then buy again, and so on, always waiting 3 hours or more between trades. The opening trade is a buy.", "ETH")).toBe(true);
    });

    it("keeps the held-out frame out of the frames it is given", () => {
      expect(generateV8(rng(5), days, 60, [0, 1, 2]).some((s) => s.phrasing === V8_HELD_OUT_FRAME)).toBe(false);
    });

    it("is reproducible from the seed", () => {
      const a = generateV8(rng(5), days, 40, [0, 1, 2]).map((s) => s.trace);
      expect(generateV8(rng(5), days, 40, [0, 1, 2]).map((s) => s.trace)).toEqual(a);
    });
  });

  it("exception lines: the negated check, blocked or not", () => {
    const input = { ...all[0]!.input, signals: [{ source: "fearGreed" as const, ok: true, values: { index: 30, change1d: 0, classification: "Fear" } }], prices: { ...all[0]!.input.prices, ETH: 2800 } };
    const spec = (v: number) => ({ branches: [{ when: [{ k: "cmp" as const, m: { k: "fg" as const }, op: "<" as const, v: 40 }, { k: "except" as const, c: { k: "cmp" as const, m: { k: "px" as const, a: "ETH" as const }, op: ">" as const, v } }], side: "buy" as const, a: "SOL" as const, size: { k: "usd" as const, usd: 1 } }], also: [] });
    expect(traceSpec(spec(3000), input).trace).toContain("Rules: (1) Fear & Greed below 40. (2) Not blocked by: ETH price above $3000.");
    expect(traceSpec(spec(3000), input).trace).toContain("(2) ETH price is $2800. 2800 > 3000 is false → not blocked → met.");
    expect(traceSpec(spec(2500), input).trace).toContain("(2) ETH price is $2800. 2800 > 2500 is true → blocked → not met.");
    expect(traceSpec(spec(2500), input).gold.action).toBe("HOLD");
  });

  it("range lines: each bound on its own, both ends included", () => {
    const input = { ...all[0]!.input, signals: [{ source: "fearGreed" as const, ok: true, values: { index: 40, change1d: 0, classification: "Fear" } }] };
    const spec = (lo: number, hi: number) => ({ branches: [{ when: [{ k: "range" as const, m: { k: "fg" as const }, lo, hi }], side: "buy" as const, a: "SOL" as const, size: { k: "usd" as const, usd: 1 } }], also: [] });
    expect(traceSpec(spec(40, 50), input).trace).toContain("Rules: (1) Fear & Greed at or above 40 and at or below 50.");
    expect(traceSpec(spec(40, 50), input).trace).toContain("(1) Fear & Greed is 40. 40 >= 40 is true. 40 <= 50 is true → met.");
    expect(traceSpec(spec(30, 40), input).trace).toContain("(1) Fear & Greed is 40. 40 >= 30 is true. 40 <= 40 is true → met.");
    expect(traceSpec(spec(41, 50), input).trace).toContain("(1) Fear & Greed is 40. 40 >= 41 is false. 40 <= 50 is true → not met.");
  });

  it("frequency lines: a trade too soon after the last one, from the prompt's seconds_ago", () => {
    const levers = { ...defaultLevers("balanced"), allowedAssets: ["USDC", "SOL"] as ("USDC" | "SOL")[], maxTradesPerDay: 3, minTradeGapMin: 90 };
    const now = Date.UTC(2024, 5, 1, 15);
    const state = { ...all[0]!.input.state, trades: [{ at: now - 80 * 60_000, fromAsset: "USDC" as const, toAsset: "SOL" as const, amountUsd: 20 }], lifetimeTrades: 1, tradesToday: 1, tradesDay: "2024-06-01", lastTradeAt: now - 80 * 60_000 };
    const input = { ...all[0]!.input, levers, state, now, balances: { USDC: 1000, NEAR: 0, ETH: 0, SOL: 0 } };
    const t = traceSpec({ branches: [{ when: [], side: "buy", a: "SOL", size: { k: "usd", usd: 20 } }], also: [] }, input);
    expect(t.trace).toContain("Trades today: 1. Max per day: 3. 1 < 3 is true → ok.");
    expect(t.trace).toContain("Last trade 4800 seconds ago = 80 minutes. Min gap: 90 minutes. 80 >= 90 is false → too soon.");
    expect(t.gold.action).toBe("HOLD");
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
