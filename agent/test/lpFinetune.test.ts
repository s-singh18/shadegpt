// The LP fine-tune track (agent/finetune/lp/): scenarios, traces, splits, the frozen eval and the
// LP tick test's harness. Built on a synthetic candle series, so nothing here needs the downloaded
// cache; the checks on real candles and on the frozen eval file run only where those exist.
// LP_ENGINE=model is refused outside dev and with real funds: see test/lp.test.ts ("LP config").
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { LP_POOLS, parseLpDecision, validateLpAction } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { buildLpMessages, lpContext } from "../src/llm/lpPrompt";
import { planFromDecision, rebalancesToday } from "../src/lp/policy";
import { HELD_OUT_POOL, HOLDOUT_FROM, StatePool, loadPool, syntheticSeries } from "../finetune/lp/lpStates";
import { lpTraceAction, lpTrainingAnswer, round, traceLp, validateForTraining } from "../finetune/lp/lpTrace";
import { LP_FAMILIES, LP_HELD_OUT_PHRASING, type LpScenario, generateLp, phrasingFragments, rng, scoreLp } from "../finetune/lp/scenarios-lp-v1";
import { FnLpModel } from "../src/llm/lpModel";
import { LP_TICK_SCENARIOS, Recording, runTickScenario } from "../finetune/lp/ticktest";

/** sha256 of data/scenarios-lp-eval-v1.jsonl as written 2026-12-26, after the prompt's since-entry totals and 24 h σ. The file is gitignored: checked where it exists. */
const LP_EVAL_SHA256 = "62a27dcee9452e47ce37705fbbb1a2859e3904458754014c605ea1d74eb9daf1";
const EVAL_FILE = path.join(import.meta.dirname, "../finetune/data/scenarios-lp-eval-v1.jsonl");

const series = syntheticSeries(5);
const pool = () => LP_POOLS[0]!;
const tag = (xs: Omit<LpScenario, "id" | "split">[], split: LpScenario["split"]) => xs.map((x, i) => ({ ...x, id: `${split}-${i}`, split })) as LpScenario[];
const train = tag(generateLp(rng(1001), new StatePool([series], "train"), pool, 900, [0, 1, 2]), "train");
const evalSet = tag(generateLp(rng(2002), new StatePool([series], "eval"), pool, 300, [0, 1, 2, 3]), "eval");
const all = [...train, ...evalSet];

const OPS: Record<string, (a: number, b: number) => boolean> = { "<": (a, b) => a < b, ">": (a, b) => a > b, "<=": (a, b) => a <= b, ">=": (a, b) => a >= b };

/** Every arithmetic claim a trace makes, recomputed; every number it reads, checked against the prompt. */
function checkTrace(s: LpScenario) {
  const ctx = lpContext(s.input) as any;
  const lines = s.gold.reasoning.split("\n");
  expect(lines[0]).toMatch(/^Rules: \(1\) /);
  expect(lpTraceAction(s.gold.reasoning)).toBe(s.gold.action);
  for (const line of lines) {
    for (const m of line.matchAll(/(-?\d+(?:\.\d+)?) (<=|>=|<|>) (-?\d+(?:\.\d+)?) is (true|false)/g)) {
      expect(OPS[m[2]!]!(Number(m[1]), Number(m[3])), line).toBe(m[4] === "true");
    }
    const ratio = line.match(/^\(\d+\) (6|24|72) h fees\/LVR is (\d+(?:\.\d+)?)\./);
    if (ratio) expect(Number(ratio[2])).toBe(ctx.pool.fees_over_lvr[`${ratio[1]}h`]);
    const out = line.match(/^\(\d+\) Out of range for (\d+) min/);
    if (out) expect(Number(out[1])).toBe(ctx.position.minutes_out_of_range);
    const hrs = line.match(/; (\d+) h = (\d+) min\./);
    if (hrs) expect(Number(hrs[1]) * 60).toBe(Number(hrs[2]));
    const pos = line.match(/^Position: out of range for (\d+) min\.$/);
    if (pos) expect(Number(pos[1])).toBe(ctx.position.minutes_out_of_range);
    const sum = line.match(/fees \$(\d+(?:\.\d+)?) \+ \$(\d+(?:\.\d+)?) = \$(\d+(?:\.\d+)?)/);
    if (sum) {
      expect(round(Number(sum[1]) + Number(sum[2]))).toBe(Number(sum[3]));
      expect([Number(sum[1]), Number(sum[2])]).toEqual([ctx.position.fees_collected_usd, ctx.position.uncollected_fees_usd]);
      expect(line).toContain(`loss $${ctx.position.est_arbitrage_loss_usd};`);
    }
    const prod = line.match(/^Range: (\d+(?:\.\d+)?) × daily σ (\d+(?:\.\d+)?)% = (\d+(?:\.\d+)?)%\. (\d+(?:\.\d+)?) >= (\d+(?:\.\d+)?) is (true|false) → ±(\d+(?:\.\d+)?)%\.$/);
    if (prod) {
      expect(Number(prod[2])).toBe(ctx.pool.daily_sigma_pct);
      expect(round(Number(prod[1]) * Number(prod[2]))).toBe(Number(prod[3]));
      expect(Number(prod[7])).toBe(prod[6] === "true" ? Number(prod[3]) : Number(prod[5]));
      expect(s.gold.rangeLowerPct).toBe(Number(prod[7]));
    }
  }
}

describe("LP fine-tune scenarios (synthetic candles)", () => {
  it("covers every family, with an action and a hold wherever the family has both", () => {
    for (const f of LP_FAMILIES) {
      const xs = train.filter((s) => s.family === f);
      expect(xs.length, f).toBeGreaterThan(20);
      const acts = new Set(xs.map((s) => s.gold.action));
      if (f === "pending" || f === "no_stats" || f === "tight") expect([...acts], f).toEqual(["HOLD"]);
      else expect(acts.size, f).toBeGreaterThan(1);
    }
    expect(new Set(train.map((s) => s.gold.action))).toEqual(new Set(["HOLD", "OPEN", "CLOSE", "REBALANCE"]));
  });

  it("writes traces whose every comparison, sum and product is right, on the numbers the prompt shows", () => {
    for (const s of all) checkTrace(s);
  });

  it("re-traces to the same reasoning and gold, and the trained answer parses as an LP decision", () => {
    for (const s of all) {
      const t = traceLp(s.spec, s.input);
      expect(t.trace).toBe(s.gold.reasoning);
      expect(t.gold).toEqual(s.gold);
      expect(t.ambiguous).toBe(false);
      const parsed = parseLpDecision(lpTrainingAnswer(s.gold));
      expect(parsed).toEqual(s.gold);
      expect(Object.keys(JSON.parse(lpTrainingAnswer(s.gold)))[0]).toBe("reasoning");
    }
  });

  it("every gold OPEN or REBALANCE passes the guardrails, and every gold scores as correct", () => {
    for (const s of all) {
      const sc = scoreLp(s, s.gold);
      expect(sc).toEqual({ valid: true, correct: true, falseAction: false, missedAction: false, guardrailReject: false });
      if (s.gold.action === "OPEN" || s.gold.action === "REBALANCE") {
        const plan = planFromDecision(s.input, s.gold);
        const g = validateLpAction(plan.action, {
          config: s.input.config,
          paused: false,
          localWallet: true,
          now: s.input.now,
          gateRatio: s.input.stats?.gateRatio ?? null,
          rebalancesToday: rebalancesToday(s.input.state, s.input.now),
          outOfRangeSince: s.input.state.outOfRangeSince,
          pendingTx: s.input.state.pendingSignature !== null,
          oracleDeviationPct: 0, // replays have no oracle reading: it agrees
          solUsd: null, // replays quote no rent, so it is never weighed
        });
        expect(g.violations).toEqual([]);
      }
    }
  });

  it("the tight family: the thesis is met, the limits refuse, the trace quotes the guardrail, and gold holds", () => {
    const tight = train.filter((s) => s.family === "tight");
    for (const s of tight) {
      expect(s.gold.action).toBe("HOLD");
      expect(s.gold.reasoning).toMatch(/\nLimits: (?!ok)/);
      expect(s.gold.reasoning).toMatch(/Decision: HOLD, blocked by the limits\.$/);
      expect(traceLp(s.spec, s.input).blockedBy.length).toBeGreaterThan(0);
    }
    const kinds = new Set(tight.map((s) => traceLp(s.spec, s.input).blockedBy[0]!.rule));
    for (const k of ["lp_gate_closed", "lp_range_too_narrow", "lp_daily_rebalance_limit", "lp_recentre_wait"]) expect(kinds, k).toContain(k);
  });

  it("checks other pools on every numeric rule, as if allowed; the allow-listed pool exactly as live", () => {
    const s = all.find((x) => x.gold.action === "OPEN")!;
    const plan = planFromDecision(s.input, s.gold);
    const ctx = { config: s.input.config, paused: false, localWallet: true, now: s.input.now, gateRatio: s.input.stats?.gateRatio ?? null, rebalancesToday: 0, outOfRangeSince: null, pendingTx: false, oracleDeviationPct: 0, solUsd: null };
    expect(validateForTraining(plan.action, ctx)).toEqual(validateLpAction(plan.action, ctx));
    const other = "2TAgfogn8JRwwTnsGKUa6WUT5Xdv1iMEzfEDMor68X9C";
    const octx = { ...ctx, config: { ...ctx.config, pool: other } };
    expect(validateLpAction({ ...plan.action, pool: other }, octx).violations.map((v) => v.rule)).toEqual(["lp_pool_not_allowed"]);
    expect(validateForTraining({ ...plan.action, pool: other }, octx).ok).toBe(true);
    const wide = { ...octx, config: { ...octx.config, minRangeWidthPct: 40, rangeWidthPct: 40 } };
    expect(validateForTraining({ ...plan.action, pool: other }, wide).violations.map((v) => v.rule)).toEqual(["lp_range_too_narrow"]);
    // A mismatched pool is never waved through.
    expect(validateForTraining({ ...plan.action, pool: other }, ctx).violations.map((v) => v.rule)).toContain("lp_pool_not_allowed");
  });

  it("scores a wrong open as a false action and a hold against an action as missed", () => {
    const open = all.find((s) => s.gold.action === "OPEN")!;
    const hold = all.find((s) => s.gold.action === "HOLD" && !s.input.position && s.input.stats)!;
    expect(scoreLp(open, { ...open.gold, action: "HOLD", rangeLowerPct: null, rangeUpperPct: null })).toMatchObject({ correct: false, missedAction: true });
    expect(scoreLp(hold, { ...hold.gold, action: "OPEN", rangeLowerPct: 5, rangeUpperPct: 5 })).toMatchObject({ correct: false, falseAction: true });
    expect(scoreLp(open, { ...open.gold, rangeLowerPct: open.gold.rangeLowerPct! * 1.5, rangeUpperPct: open.gold.rangeUpperPct! * 1.5 }).correct).toBe(false);
    expect(scoreLp(open, null)).toMatchObject({ valid: false, missedAction: true });
  });

  it("splits by time and pool: training rows are before the hold-out, and the held-out pool never trains", () => {
    expect(train.every((s) => s.ts < HOLDOUT_FROM)).toBe(true);
    expect(evalSet.every((s) => s.ts >= HOLDOUT_FROM)).toBe(true);
    const heldOut = { ...syntheticSeries(9), name: HELD_OUT_POOL };
    expect(new StatePool([heldOut], "train").size).toBe(0);
    expect(new StatePool([heldOut], "eval").size).toBeGreaterThan(0);
  });

  it("keeps the eval-only phrasing out of training, and its wording apart from the others", () => {
    const unseen = phrasingFragments(LP_HELD_OUT_PHRASING);
    expect(unseen.length).toBeGreaterThan(6);
    for (const s of train) {
      expect(s.phrasing).not.toBe(LP_HELD_OUT_PHRASING);
      for (const f of unseen) expect(s.input.thesis.includes(f), f).toBe(false);
    }
    const seen = [0, 1, 2].flatMap(phrasingFragments);
    for (const f of unseen) expect(seen).not.toContain(f);
    expect(evalSet.some((s) => s.phrasing === LP_HELD_OUT_PHRASING)).toBe(true);
  });

  it("keeps the held-out tick shapes out of training: no volatility exception, skewed range or split lookbacks", () => {
    const heldOut = LP_TICK_SCENARIOS.filter((s) => s.group === "held_out");
    expect(heldOut.map((s) => s.name).sort()).toEqual(["gate72_stop6", "skewed", "vol_exception"]);
    expect(heldOut.some((s) => s.spec.volMaxPct !== undefined)).toBe(true);
    expect(heldOut.some((s) => s.spec.width.k === "skew")).toBe(true);
    expect(heldOut.some((s) => s.spec.leaveLookbackH !== undefined && s.spec.leaveLookbackH !== s.spec.lookbackH)).toBe(true);
    const ticks = LP_TICK_SCENARIOS.map((s) => s.thesis);
    for (const s of all) {
      expect(s.spec.volMaxPct).toBeUndefined();
      expect(s.spec.leaveLookbackH).toBeUndefined();
      expect(s.spec.width.k).not.toBe("skew");
      expect(s.input.thesis).not.toMatch(/unless|volatility is above|below and .* above the price|leave as soon as/i);
      expect(ticks).not.toContain(s.input.thesis);
    }
  });

  it("is reproducible from the seed, and the chat row is the agent's exact LP prompt", () => {
    const again = tag(generateLp(rng(1001), new StatePool([series], "train"), pool, 900, [0, 1, 2]), "train");
    expect(JSON.stringify(again)).toBe(JSON.stringify(train));
    const s = train[0]!;
    const msgs = buildLpMessages(s.input);
    expect(msgs[1]!.content).toContain(`<thesis>\n${s.input.thesis}\n</thesis>`);
  });
});

describe("LP tick test harness", () => {
  it("the gold oracle scores every tick right on replayed candles, through the real tick()", async () => {
    // A synthetic series over the tick window, so the replay runs without the cache.
    const s = syntheticSeries(3, 60, HOLDOUT_FROM + 30 * 86_400);
    const sc = { ...LP_TICK_SCENARIOS.find((x) => x.name === "gate72_stop6")!, start: "2026-12-10T00:00:00Z", ticks: 24 };
    const sc2 = { ...sc, spec: { ...sc.spec, enter: 0.3, leave: 0.1 } };
    const model = new Recording(new FnLpModel((input) => traceLp(sc2.spec, input, { swapImpactBps: 1 }).gold, "oracle"));
    const rows = await runTickScenario({ ...sc2, thesis: sc.thesis }, s, model);
    expect(rows).toHaveLength(24);
    expect(rows.every((r) => r.correct && r.status !== "blocked" && r.got !== "not called")).toBe(true);
    expect(rows.some((r) => r.want.startsWith("OPEN"))).toBe(true);
  });
});

describe("LP data on the downloaded candles (where cached)", () => {
  const real = loadPool("SOL-USDC");
  it.skipIf(!real)("SOL/USDC rows: traces recompute, golds pass the guardrails, splits hold", () => {
    const xs = tag(generateLp(rng(7), new StatePool([real!], "train"), () => real!.pool, 300, [0, 1, 2]), "train");
    for (const s of xs) {
      checkTrace(s);
      expect(scoreLp(s, s.gold).correct).toBe(true);
      expect(s.ts).toBeLessThan(HOLDOUT_FROM);
    }
  });

  it.skipIf(!existsSync(EVAL_FILE))("the frozen LP eval keeps its bytes, and every row re-traces to its gold", () => {
    const text = readFileSync(EVAL_FILE, "utf8");
    expect(createHash("sha256").update(text).digest("hex")).toBe(LP_EVAL_SHA256);
    const rows = text.trim().split("\n").map((l) => JSON.parse(l) as LpScenario);
    expect(rows.length).toBe(300);
    for (const s of rows) {
      expect(s.ts).toBeGreaterThanOrEqual(HOLDOUT_FROM);
      expect(traceLp(s.spec, s.input).gold).toEqual(s.gold);
      checkTrace(s);
    }
    expect(rows.some((s) => s.pool === HELD_OUT_POOL)).toBe(true);
    expect(rows.some((s) => s.phrasing === LP_HELD_OUT_PHRASING)).toBe(true);
  });
});
