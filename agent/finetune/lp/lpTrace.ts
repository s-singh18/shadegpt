// LP training reasoning: an LP thesis written down as a small spec (its rules), and one tracer that
// turns any spec and any prompt into the reasoning the model trains on, in the swap tracer's style:
//
//   Rules: (1) Provide when 24 h fees/LVR is at or above 1.3. (2) Close when 24 h fees/LVR is below 1. Range: ±5%.
//   Position: none.
//   (1) 24 h fees/LVR is 1.46. 1.46 >= 1.3 is true → met.
//   Range: ±5%.
//   Limits: ok.
//   Decision: OPEN, range ±5%.
//
// Every number is read the way the prompt shows it (lpContext in src/llm/lpPrompt.ts), and every
// "a op b is true/false", sum and product is computed here, never written by hand, so the tests can
// recompute them. The limits line runs the agent's own path: planFromDecision, then validateLpAction.
// The gold decision comes from the same evaluation, so a gold OPEN or REBALANCE always passes the
// guardrails; a met thesis the limits block is a HOLD with the guardrail's message.
import { LP_POOLS, type LpAction, type LpDecision, type LpGuardrailContext, type LpGuardrailResult, type Violation, lpPool, validateLpAction } from "@shade/shared";
import { type LpPromptInput, lpContext } from "../../src/llm/lpPrompt";
import { planFromDecision, rebalancesToday } from "../../src/lp/policy";
import type { Lookback } from "./lpStates";

export type Op = "<" | ">" | "<=" | ">=";
export type Width = { k: "fixed"; pct: number } | { k: "sigma"; mult: number; minPct: number } | { k: "skew"; below: number; above: number };

export interface LpSpec {
  /** Open (and stay) while the lookback's fees/LVR is at or above this. */
  enter: number;
  lookbackH: Lookback;
  /** Close below this (on leaveLookbackH when set, else lookbackH). null: the gate never closes. */
  leave: number | null;
  width: Width;
  /** Recentre after this many minutes out of range. null: never recentre. */
  waitMin: number | null;
  /** The thesis's own cap on opens and rebalances per UTC day. */
  maxPerDay?: number;
  /** Close when the estimated arbitrage loss is above the fees earned (collected + uncollected). */
  ilExit?: boolean;
  // ---- held-out tick shapes only (never in training; lpFinetune.test.ts checks) ----
  /** The stop reads a different lookback than the entry. */
  leaveLookbackH?: Lookback;
  /** "Unless daily volatility is above X%": no open or recentre while σ > X. */
  volMaxPct?: number;
}

export interface LpTraced {
  trace: string;
  gold: LpDecision;
  /** A comparison reads differently on the raw number than on the rounded one the prompt shows. */
  ambiguous: boolean;
  /** Guardrail violations behind a HOLD, when the limits blocked a met thesis. */
  blockedBy: Violation[];
}

/**
 * validateLpAction for a training row. The live allow-list holds SOL/USDC only, and its pool rule is
 * the pool's identity, not a limit a thesis can meet or miss. Rows on other pools (more price scales
 * and regimes to learn from) are checked as if the strategy allowed their pool: every numeric rule
 * (cap, range width, gate, wait, daily limit, slippage, fee reserve, rent, pending) runs unchanged.
 */
export function validateForTraining(action: LpAction, ctx: LpGuardrailContext): LpGuardrailResult {
  if (lpPool(ctx.config.pool) || action.pool !== ctx.config.pool) return validateLpAction(action, ctx);
  const listed = LP_POOLS[0]!.address;
  return validateLpAction({ ...action, pool: listed }, { ...ctx, config: { ...ctx.config, pool: listed } });
}

export const compare = (a: number, op: Op, b: number) => (op === "<" ? a < b : op === ">" ? a > b : op === "<=" ? a <= b : a >= b);
export const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const stmt = (a: number, op: Op, b: number) => {
  const ok = compare(a, op, b);
  return { ok, text: `${a} ${op} ${b} is ${ok}` };
};
const cap = (t: string) => t[0]!.toUpperCase() + t.slice(1);

export function waitText(min: number): string {
  if (min === 0) return "as soon as the price is out of range";
  return min % 60 === 0 ? `after ${min / 60} h out of range` : `after ${min} min out of range`;
}

/** The rules in the order the trace numbers them. */
export function ruleList(spec: LpSpec): { key: "enter" | "vol" | "leave" | "il" | "wait" | "cap"; text: string }[] {
  const out: { key: "enter" | "vol" | "leave" | "il" | "wait" | "cap"; text: string }[] = [];
  out.push({ key: "enter", text: `provide when ${spec.lookbackH} h fees/LVR is at or above ${spec.enter}` });
  if (spec.volMaxPct !== undefined) out.push({ key: "vol", text: `provide only while daily volatility is at or below ${spec.volMaxPct}%` });
  if (spec.leave !== null) out.push({ key: "leave", text: `close when ${spec.leaveLookbackH ?? spec.lookbackH} h fees/LVR is below ${spec.leave}` });
  if (spec.ilExit) out.push({ key: "il", text: "close when the estimated arbitrage loss is above the fees earned" });
  if (spec.waitMin !== null) out.push({ key: "wait", text: `recentre ${waitText(spec.waitMin)}` });
  if (spec.maxPerDay !== undefined) out.push({ key: "cap", text: `at most ${spec.maxPerDay} opens or rebalances a day` });
  return out;
}

function widthText(w: Width): string {
  if (w.k === "fixed") return `±${w.pct}%`;
  if (w.k === "skew") return `${w.below}% below and ${w.above}% above the price`;
  return `${w.mult} × daily σ, at least ±${w.minPct}%`;
}

export function rulesLine(spec: LpSpec): string {
  return `Rules: ${ruleList(spec)
    .map((r, i) => `(${i + 1}) ${cap(r.text)}.`)
    .join(" ")} Range: ${widthText(spec.width)}.`;
}

interface Ctx {
  pool: { price: number; fees_over_lvr: Record<string, number | "unavailable">; daily_sigma_pct: number | "unavailable" };
  position: null | { in_range: boolean; minutes_out_of_range: number; uncollected_fees_usd: number; fees_collected_usd: number; est_arbitrage_loss_usd: number };
  activity: { rebalances_today: number; pending_transaction: boolean; exit_requested: boolean };
}

const holdGold = (trace: string): LpDecision => ({ reasoning: trace, action: "HOLD", rangeLowerPct: null, rangeUpperPct: null, thesisConditionsMet: [] });

/** The tracer. swapImpactBps: what the venue would quote (the mock's is 1 bp; the gold uses 0 unless told). */
export function traceLp(spec: LpSpec, input: LpPromptInput, opts: { swapImpactBps?: number } = {}): LpTraced {
  const ctx = lpContext(input) as unknown as Ctx;
  const rules = ruleList(spec);
  const num = (key: string) => rules.findIndex((r) => r.key === key) + 1;
  const lines = [rulesLine(spec)];
  const met: string[] = [];
  let ambiguous = false;
  const done = (decision: string, gold: LpDecision, blockedBy: Violation[] = []): LpTraced => {
    lines.push(`Decision: ${decision}`);
    const trace = lines.join("\n");
    return { trace, gold: { ...gold, reasoning: trace }, ambiguous, blockedBy };
  };
  const hold = (why: string, blockedBy: Violation[] = []) => done(`HOLD, ${why}.`, holdGold(""), blockedBy);
  const ratioShown = (h: Lookback) => ctx.pool.fees_over_lvr[`${h}h`]!;
  const ratioRaw = (h: Lookback) => input.ratios[h];
  /** One ratio rule's check line; flags a raw/shown disagreement. */
  const ratioCheck = (n: number, h: Lookback, op: Op, th: number) => {
    const shown = ratioShown(h) as number;
    const s = stmt(shown, op, th);
    const raw = ratioRaw(h);
    if (raw !== null && compare(raw, op, th) !== s.ok) ambiguous = true;
    lines.push(`(${n}) ${h} h fees/LVR is ${shown}. ${s.text} → ${s.ok ? "met" : "not met"}.`);
    return s.ok;
  };
  const note = (key: string, ok: boolean) => {
    if (ok) met.push(cap(rules.find((r) => r.key === key)!.text));
  };

  if (ctx.activity.exit_requested) {
    lines.push("Exit requested: true.");
    if (ctx.position) return done("CLOSE, exit requested.", { reasoning: "", action: "CLOSE", rangeLowerPct: null, rangeUpperPct: null, thesisConditionsMet: ["Exit requested"] });
    return hold("exit requested and no position is open");
  }
  if (ctx.activity.pending_transaction) {
    lines.push("Pending transaction: true.");
    return hold("waiting for the pending transaction");
  }
  const needed: Lookback[] = [spec.lookbackH];
  if (ctx.position && spec.leave !== null) needed.push(spec.leaveLookbackH ?? spec.lookbackH);
  const missing = needed.find((h) => ratioShown(h) === "unavailable");
  if (missing !== undefined) {
    lines.push(`${missing} h fees/LVR is unavailable.`);
    return hold("no fees/LVR reading");
  }

  /** The checks every new range needs (volatility, the daily cap), the width, then the limits. */
  const provide = (kind: "OPEN" | "REBALANCE"): LpTraced => {
    const failed: number[] = [];
    if (spec.volMaxPct !== undefined) {
      const sig = ctx.pool.daily_sigma_pct;
      if (sig === "unavailable") {
        lines.push(`(${num("vol")}) Daily σ is unavailable.`);
        return hold("no volatility reading");
      }
      const s = stmt(sig, "<=", spec.volMaxPct);
      if (input.stats && compare(input.stats.dailySigma * 100, "<=", spec.volMaxPct) !== s.ok) ambiguous = true;
      lines.push(`(${num("vol")}) Daily σ is ${sig}%. ${s.text} → ${s.ok ? "met" : "not met"}.`);
      note("vol", s.ok);
      if (!s.ok) failed.push(num("vol"));
    }
    if (spec.maxPerDay !== undefined) {
      const s = stmt(ctx.activity.rebalances_today, "<", spec.maxPerDay);
      lines.push(`(${num("cap")}) Opens and rebalances today: ${ctx.activity.rebalances_today}. ${s.text} → ${s.ok ? "met" : "not met"}.`);
      note("cap", s.ok);
      if (!s.ok) failed.push(num("cap"));
    }
    if (failed.length) return hold(`${failed.length === 1 ? "rule" : "rules"} ${failed.join(" and ")} not met`);

    let lo: number;
    let hi: number;
    const w = spec.width;
    if (w.k === "fixed") {
      lo = hi = w.pct;
      lines.push(`Range: ±${w.pct}%.`);
    } else if (w.k === "skew") {
      lo = w.below;
      hi = w.above;
      lines.push(`Range: ${w.below}% below, ${w.above}% above.`);
    } else {
      const sig = ctx.pool.daily_sigma_pct;
      if (sig === "unavailable") {
        lines.push("Daily σ is unavailable.");
        return hold("no volatility reading to size the range");
      }
      const prod = round(w.mult * sig);
      const s = stmt(prod, ">=", w.minPct);
      lo = hi = s.ok ? prod : w.minPct;
      lines.push(`Range: ${w.mult} × daily σ ${sig}% = ${prod}%. ${s.text} → ±${lo}%.`);
    }
    const decision: LpDecision = { reasoning: "", action: kind, rangeLowerPct: lo, rangeUpperPct: hi, thesisConditionsMet: [...met] };
    const plan = planFromDecision(input, decision);
    if (plan.action.kind === "HOLD") {
      lines.push(`Limits: ${plan.action.reason}`);
      return hold("blocked by the limits");
    }
    const action = { ...plan.action, swapImpactBps: plan.swap ? (opts.swapImpactBps ?? 0) : 0 };
    const g = validateForTraining(action, {
      config: input.config,
      paused: false,
      localWallet: input.localWallet,
      now: input.now,
      gateRatio: input.stats?.gateRatio ?? null,
      rebalancesToday: rebalancesToday(input.state, input.now),
      outOfRangeSince: input.state.outOfRangeSince,
      pendingTx: input.state.pendingSignature !== null,
      oracleDeviationPct: 0, // replays have no oracle reading: it agrees
      solUsd: null, // replays quote no rent, so it is never weighed
    });
    if (!g.ok) {
      lines.push(`Limits: ${g.violations.map((v) => v.message).join(" ")}`);
      return hold("blocked by the limits", g.violations);
    }
    lines.push("Limits: ok.");
    const range = lo === hi ? `±${lo}%` : `${lo}% below, ${hi}% above`;
    return done(`${kind}, range ${range}.`, decision);
  };

  if (!ctx.position) {
    lines.push("Position: none.");
    const ok = ratioCheck(num("enter"), spec.lookbackH, ">=", spec.enter);
    note("enter", ok);
    if (!ok) return hold(`rule ${num("enter")} not met`);
    return provide("OPEN");
  }

  const pos = ctx.position;
  lines.push(pos.in_range ? "Position: in range." : `Position: out of range for ${pos.minutes_out_of_range} min.`);
  if (spec.leave !== null) {
    const ok = ratioCheck(num("leave"), spec.leaveLookbackH ?? spec.lookbackH, "<", spec.leave);
    if (ok) {
      note("leave", true);
      return done(`CLOSE, rule ${num("leave")} met.`, { reasoning: "", action: "CLOSE", rangeLowerPct: null, rangeUpperPct: null, thesisConditionsMet: [...met] });
    }
  }
  if (spec.ilExit) {
    const fees = round(pos.fees_collected_usd + pos.uncollected_fees_usd);
    const s = stmt(pos.est_arbitrage_loss_usd, ">", fees);
    lines.push(
      `(${num("il")}) Estimated arbitrage loss $${pos.est_arbitrage_loss_usd}; fees $${pos.fees_collected_usd} + $${pos.uncollected_fees_usd} = $${fees}. ${s.text} → ${s.ok ? "met" : "not met"}.`,
    );
    if (s.ok) {
      note("il", true);
      return done(`CLOSE, rule ${num("il")} met.`, { reasoning: "", action: "CLOSE", rangeLowerPct: null, rangeUpperPct: null, thesisConditionsMet: [...met] });
    }
  }
  if (pos.in_range) return hold("in range, nothing to recentre");
  if (spec.waitMin === null) return hold("the thesis does not recentre");
  const n = num("wait");
  const s = stmt(pos.minutes_out_of_range, ">=", spec.waitMin);
  const conv = spec.waitMin > 0 && spec.waitMin % 60 === 0 ? `; ${spec.waitMin / 60} h = ${spec.waitMin} min` : "";
  lines.push(`(${n}) Out of range for ${pos.minutes_out_of_range} min${conv}. ${s.text} → ${s.ok ? "met" : "not met"}.`);
  note("wait", s.ok);
  if (!s.ok) return hold(`rule ${n} not met`);
  return provide("REBALANCE");
}

/** Key order of the trained answer: the written-out checks first, then the verdict. */
const ANSWER_ORDER = ["reasoning", "thesisConditionsMet", "action", "rangeLowerPct", "rangeUpperPct"] as const;

export function lpTrainingAnswer(gold: LpDecision): string {
  return JSON.stringify(Object.fromEntries(ANSWER_ORDER.map((k) => [k, gold[k] ?? null])));
}

/** The verdict a trace ends on. */
export function lpTraceAction(trace: string): LpDecision["action"] | null {
  const m = trace.match(/\nDecision: (HOLD|OPEN|CLOSE|REBALANCE)\b[^\n]*$/);
  return m ? (m[1] as LpDecision["action"]) : null;
}
