// v4 training reasoning: a thesis is written down as a small spec (its own rules), and one tracer
// turns any spec into the reasoning the model trains on:
//
//   Rules: (1) Fear & Greed below 30. (2) SOL price below $150. Trade: buy SOL with $50 of USDC.
//   (1) Fear & Greed is 25. 25 < 30 is true → met.
//   (2) SOL price is $160. 160 < 150 is false → not met.
//   Decision: HOLD, rule 2 not met.
//
// No fixed set of checks: the rules come from the thesis, then each is checked against the data,
// then the verdict. Every number is read the way the prompt shows it (prompt.ts rounding), and every
// "a op b is true/false" is computed here, never written by hand, so the tests can recompute them.
// Gold for the v4 families comes from the same evaluation, and every gold SWAP passes validateDecision.
import {
  type AgentDecision,
  type Asset,
  type GuardrailContext,
  type GuardrailRule,
  allocationPct,
  effectiveMaxTradeUsd,
  effectiveMaxTradesPerDay,
  effectiveMinTradeGapMin,
  portfolioValueUsd,
  validateDecision,
} from "@shade/shared";
import type { PromptInput } from "../src/llm/prompt";
import { tradesOn, utcDay } from "../src/state";

export type Coin = Exclude<Asset, "USDC">;
export type Op = "<" | ">" | "<=" | ">=";
export type Side = "buy" | "sell";
export type Metric = { k: "fg" } | { k: "chg" } | { k: "px"; a: Coin } | { k: "pnl"; a: Coin } | { k: "alloc"; a: Coin };
export type Cond =
  | { k: "cmp"; m: Metric; op: Op; v: number }
  /** Fear & Greed classification is one of these labels. */
  | { k: "label"; labels: string[] }
  /** Fewer than `max` trades so far: of one side of `a` (from recent_trades), or of any kind (lifetime_trades). */
  | { k: "count"; side: Side | "any"; a: Coin; max: number }
  /** At least `hours` full hours since the last trade (or no trades yet). */
  | { k: "gap"; hours: number }
  /** The last trade of `a` was one of these (none: no trade of `a` yet). */
  | { k: "last"; a: Coin; is: (Side | "none")[] }
  /** v7: lo <= the metric <= hi, both ends included, each bound checked on its own line. */
  | { k: "range"; m: Metric; lo: number; hi: number }
  /** v8: an exception ("..., except when ETH is above $3000"): met when `c` does not hold, the negated check written out. */
  | { k: "except"; c: Cond };
/**
 * usd: a fixed amount. pct: percent of spendable USDC (buy) or of the holding's value (sell).
 * max: the most the limits allow: min(max trade, spendable USDC, room under the allocation cap)
 * for a buy, min(max trade, the holding) for a sell, rounded down to whole dollars.
 */
export type Size = { k: "usd"; usd: number } | { k: "pct"; pct: number } | { k: "max" };
export interface Branch {
  when: Cond[];
  side: Side;
  a: Coin;
  size: Size;
  /**
   * v6, a fixed-size sell that gives back the strategy's own buy: when fees left the holding under
   * the size but within 5% of it, sell the whole holding instead.
   */
  allIfShort?: boolean;
}
/** One branch: a trade and the conditions for it. Several: the first branch whose conditions hold. `also` gates any trade. */
export interface Spec {
  branches: Branch[];
  also: Cond[];
  /** v6: write a buy's room under the allocation cap even when the trade fits. */
  showAlloc?: boolean;
  /**
   * v7: write an allIfShort branch's "(all of it if ...)" clause only where it applies: that branch's
   * conditions hold and the holding is under the size. Otherwise the rule reads as a plain fixed-size
   * sell. Off for the files written before v7 (eval-v4 keeps its bytes).
   */
  allIfShortWhenShort?: boolean;
}

export interface Traced {
  trace: string;
  gold: AgentDecision;
  /** Limits block the thesis trade: a smaller trade on the same pair the guardrails accept is also right. */
  acceptAlt: boolean;
  /** The pair of the branch that applied, or null when none did. */
  pair: { from: Asset; to: Asset } | null;
  /**
   * A "max" size the guardrails still reject on size, balance or allocation: the shown numbers are
   * rounded, so the most they allow can sit a cent over the real limit. Generators drop these.
   */
  bad?: boolean;
}

export const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
export const compare = (a: number, op: Op, b: number) => (op === "<" ? a < b : op === ">" ? a > b : op === "<=" ? a <= b : a >= b);
/** "27 < 30 is true", with the boolean computed. */
const stmt = (a: number, op: Op, b: number) => {
  const ok = compare(a, op, b);
  return { ok, text: `${a} ${op} ${b} is ${ok}` };
};

/** Does the prompt show the frequency limits (max_trades_per_day, min_minutes_between_trades, trades_today)? prompt.ts's rule. */
export const showsFrequency = (p: PromptInput) => p.levers.maxTradesPerDay !== undefined || p.levers.minTradeGapMin !== undefined;

/** The guardrail context for a prompt, as the agent would build it before any quote. */
// The guardrails as the model can see them from its prompt. The frequency rules (daily cap,
// spacing) apply only when the prompt shows them: the app seals them for every strategy, but the
// original and v4 scenarios predate them, and their gold (and so the scenario files) must not
// change. Left out too is the rule that Autopilot needs Max trades: in production such a strategy
// stands down before the model runs, so no prompt ever reaches it.
export function guardrailContext(p: PromptInput): GuardrailContext {
  const levers = p.levers.autonomy === "autopilot" && p.levers.maxLifetimeTrades === undefined ? { ...p.levers, maxLifetimeTrades: Number.MAX_SAFE_INTEGER } : p.levers;
  const freq = showsFrequency(p);
  return {
    levers, balances: p.balances, prices: p.prices, paused: false, dayStartValueUsd: p.state.dayStartValueUsd,
    quote: null, requireQuote: false, now: p.now, lifetimeTrades: p.state.lifetimeTrades,
    // As the loop computes them (loop.ts frequency()).
    tradesToday: freq ? tradesOn(p.state, utcDay(p.now)) : 0,
    lastTradeAt: freq ? (p.state.lastTradeAt ?? p.state.trades.at(-1)?.at ?? null) : null,
    exit: false,
  };
}

// ---- what the prompt shows -------------------------------------------------------------------

export interface Shown {
  fg: number;
  chg: number;
  cls: string;
  px: (a: Coin) => number;
  alloc: (a: Coin) => number;
  pnl: (a: Coin) => number | null;
  value: (a: Coin) => number;
  spendable: number;
  /** portfolio.value_usd */
  total: number;
  lifetime: number;
  /** recent_trades as shown: newest first, at most 10. */
  recent: { from: Asset; to: Asset; usd: number; secs: number }[];
}

export function shown(p: PromptInput): Shown {
  const fg = p.signals.find((s) => s.source === "fearGreed")!.values;
  const alloc = allocationPct(p.balances, p.prices);
  return {
    fg: fg.index as number,
    chg: fg.change1d as number,
    cls: fg.classification as string,
    px: (a) => round(p.prices[a], 4),
    alloc: (a) => round(alloc[a], 1),
    pnl: (a) => {
      const pos = p.state.positions[a];
      const mark = p.balances[a] * p.prices[a];
      return p.balances[a] > 0 && pos && pos.costUsd > 0 ? round(((mark - pos.costUsd) / pos.costUsd) * 100) : null;
    },
    value: (a) => (p.balances[a] > 0 ? round(p.balances[a] * p.prices[a]) : 0),
    spendable: Math.max(0, round(p.balances.USDC - p.levers.reserveFloorUsdc)),
    total: round(portfolioValueUsd(p.balances, p.prices)),
    lifetime: p.state.lifetimeTrades,
    recent: [...p.state.trades].reverse().slice(0, 10).map((t) => ({ from: t.fromAsset, to: t.toAsset, usd: round(t.amountUsd), secs: Math.max(0, Math.round((p.now - t.at) / 1000)) })),
  };
}

const sideOf = (t: { from: Asset; to: Asset }, a: Coin): Side | null => (t.from === "USDC" && t.to === a ? "buy" : t.from === a && t.to === "USDC" ? "sell" : null);
export const metricValue = (m: Metric, s: Shown): number | null =>
  m.k === "fg" ? s.fg : m.k === "chg" ? s.chg : m.k === "px" ? s.px(m.a) : m.k === "pnl" ? s.pnl(m.a) : s.alloc(m.a);

// ---- rule text and checks --------------------------------------------------------------------

const WORD: Record<Op, string> = { "<": "below", ">": "above", "<=": "at or below", ">=": "at or above" };
const cap = (t: string) => t[0]!.toUpperCase() + t.slice(1);
const quoteOr = (xs: string[]) => xs.map((x) => `"${x}"`).join(" or ");

export function ruleText(c: Cond): string {
  switch (c.k) {
    case "cmp": {
      const w = WORD[c.op];
      const m = c.m;
      return m.k === "fg" ? `Fear & Greed ${w} ${c.v}` : m.k === "chg" ? `Fear & Greed change1d ${w} ${c.v}` : m.k === "px" ? `${m.a} price ${w} $${c.v}` : m.k === "pnl" ? `${m.a} pnl_pct ${w} ${c.v}` : `${m.a} allocation ${w} ${c.v}%`;
    }
    case "label":
      return `classification is ${quoteOr(c.labels)}`;
    case "count":
      return c.side === "any" ? `fewer than ${c.max} trades so far` : `fewer than ${c.max} ${c.a} ${c.side}s so far`;
    case "gap":
      return `at least ${c.hours} hours since the last trade`;
    case "last":
      return `last ${c.a} trade was ${c.is.map((x) => (x === "none" ? "none yet" : `a ${x}`)).join(" or ")}`;
    case "range": {
      const m = c.m;
      const both = `at or above ${m.k === "px" ? "$" : ""}${c.lo}${m.k === "alloc" ? "%" : ""} and at or below ${m.k === "px" ? "$" : ""}${c.hi}${m.k === "alloc" ? "%" : ""}`;
      return m.k === "fg" ? `Fear & Greed ${both}` : m.k === "chg" ? `Fear & Greed change1d ${both}` : m.k === "px" ? `${m.a} price ${both}` : m.k === "pnl" ? `${m.a} pnl_pct ${both}` : `${m.a} allocation ${both}`;
    }
    case "except":
      return `not blocked by: ${ruleText(c.c)}`;
  }
}

/** How a check line shows the metric: "Fear & Greed is 44", "SOL price is $151.2", "SOL allocation is 12.5%". */
function shownMetric(m: Metric, x: number): string {
  const label = m.k === "fg" ? "Fear & Greed is" : m.k === "chg" ? "Fear & Greed change1d is" : m.k === "px" ? `${m.a} price is $` : m.k === "pnl" ? `${m.a} pnl_pct is` : `${m.a} allocation is`;
  return m.k === "px" ? `${label}${x}` : m.k === "alloc" ? `${label} ${x}%` : `${label} ${x}`;
}

function checkText(c: Cond, s: Shown): { ok: boolean; text: string } {
  const done = (ok: boolean) => `→ ${ok ? "met" : "not met"}.`;
  switch (c.k) {
    case "cmp": {
      const x = metricValue(c.m, s);
      const m = c.m;
      if (x === null) return { ok: false, text: `No ${(m as { a: Coin }).a} position, so no pnl_pct ${done(false)}` };
      const st = stmt(x, c.op, c.v);
      return { ok: st.ok, text: `${shownMetric(m, x)}. ${st.text} ${done(st.ok)}` };
    }
    case "range": {
      const x = metricValue(c.m, s);
      if (x === null) return { ok: false, text: `No ${(c.m as { a: Coin }).a} position, so no pnl_pct ${done(false)}` };
      const lo = stmt(x, ">=", c.lo);
      const hi = stmt(x, "<=", c.hi);
      return { ok: lo.ok && hi.ok, text: `${shownMetric(c.m, x)}. ${lo.text}. ${hi.text} ${done(lo.ok && hi.ok)}` };
    }
    case "label": {
      const ok = c.labels.includes(s.cls);
      return { ok, text: ok ? `Classification is "${s.cls}" ${done(true)}` : `Classification is "${s.cls}", not ${quoteOr(c.labels)} ${done(false)}` };
    }
    case "count": {
      const n = c.side === "any" ? s.lifetime : s.recent.filter((t) => sideOf(t, c.a) === c.side).length;
      const st = stmt(n, "<", c.max);
      const what = c.side === "any" ? "lifetime_trades is" : `${c.a} ${c.side}s in recent_trades:`;
      return { ok: st.ok, text: `${what} ${n}. ${st.text} ${done(st.ok)}` };
    }
    case "gap": {
      const last = s.recent[0];
      if (!last) return { ok: true, text: `No trades yet ${done(true)}` };
      const hrs = Math.floor(last.secs / 3600);
      const st = stmt(hrs, ">=", c.hours);
      return { ok: st.ok, text: `Last trade ${last.secs} seconds ago = ${hrs} hours. ${st.text} ${done(st.ok)}` };
    }
    case "last": {
      const last = s.recent.find((t) => sideOf(t, c.a) !== null);
      if (!last) {
        const ok = c.is.includes("none");
        return { ok, text: `No ${c.a} trades yet ${done(ok)}` };
      }
      const side = sideOf(last, c.a)!;
      const ok = c.is.includes(side);
      return { ok, text: `Last ${c.a} trade: ${last.from} → ${last.to}, a ${side} ${done(ok)}` };
    }
    case "except": {
      // "ETH price is $2800. 2800 > 3000 is false → not blocked → met."
      const r = checkText(c.c, s);
      const head = r.text.replace(/ → (met|not met)\.$/, "");
      return { ok: !r.ok, text: `${head} → ${r.ok ? "blocked → not met" : "not blocked → met"}.` };
    }
  }
}

function actionText(b: Branch, spec: Spec, s: Shown): string {
  // v7: only where the clause decides something: this sell-back's conditions and the gates all hold, and the holding is short.
  const applies = !spec.allIfShortWhenShort || (b.size.k === "usd" && s.value(b.a) < b.size.usd && [...b.when, ...spec.also].every((c) => checkText(c, s).ok));
  if (b.size.k === "usd" && b.allIfShort && b.side === "sell" && applies) return `sell $${b.size.usd} of ${b.a} for USDC (all of it if the holding is under $${b.size.usd} but within 5%)`;
  if (b.size.k === "max") return b.side === "buy" ? `buy ${b.a} with as much USDC as the limits allow` : `sell as much ${b.a} as the limits allow for USDC`;
  if (b.size.k === "usd") return b.side === "buy" ? `buy ${b.a} with $${b.size.usd} of USDC` : `sell $${b.size.usd} of ${b.a} for USDC`;
  return b.side === "buy" ? `buy ${b.a} with ${b.size.pct}% of spendable USDC` : `sell ${b.size.pct}% of the ${b.a} holding for USDC`;
}

const list = (ns: number[]) => (ns.length === 1 ? `rule ${ns[0]}` : `rules ${ns.slice(0, -1).join(", ")} and ${ns.at(-1)}`);

// ---- limits ----------------------------------------------------------------------------------

/** Failures that come from how often the strategy trades, not from this trade's size. */
const FREQUENCY_FAILS = new Set(["trade limit reached", "daily trade limit reached", "too soon after the last trade"]);

/**
 * The trade against the limits. Each explicit line is kept only when it agrees with
 * validateDecision; anything else the guardrails reject is quoted in their words. The lifetime
 * cap, the daily cap and the spacing get a line each when the prompt shows them.
 */
export function limitChecks(
  p: PromptInput,
  from: Asset,
  to: Asset,
  amt: number,
  opts: { holdingShown?: boolean; showAlloc?: boolean } = {},
): { lines: string[]; fails: string[]; hit: GuardrailRule[]; missing: boolean } {
  const swap: AgentDecision = { action: "SWAP", fromAsset: from, toAsset: to, amountUsd: amt, confidence: 0.8, thesisConditionsMet: [], reasoning: "", memoryNote: null, suggestPause: null };
  const v = validateDecision(swap, guardrailContext(p)).violations;
  const hit = (...rules: string[]) => v.some((x) => rules.includes(x.rule));
  const lines: string[] = [];
  const fails: string[] = [];
  const shownRules = new Set<string>();
  const max = effectiveMaxTradeUsd(p.levers);
  const size = stmt(amt, "<=", max);
  if (size.ok === !hit("max_trade", "autopilot_cap")) {
    lines.push(`Trade size: $${amt}. Max trade: $${max}. ${size.text} → ${size.ok ? "ok" : "too large"}.`);
    if (!size.ok) fails.push("trade too large");
    shownRules.add("max_trade").add("autopilot_cap");
  }
  // The holding line was already written (a sell-back of the whole holding).
  if (from !== "USDC" && opts.holdingShown) shownRules.add("insufficient_balance");
  else if (from !== "USDC") {
    const held = round(p.balances[from] * p.prices[from]);
    const c = stmt(held, ">=", amt);
    if (c.ok === !hit("insufficient_balance")) {
      lines.push(`${from} holding: $${held}. Needed: $${amt}. ${c.text} → ${c.ok ? "ok" : `not enough ${from}`}.`);
      if (!c.ok) fails.push(`not enough ${from}`);
      shownRules.add("insufficient_balance");
    }
  } else {
    const spendable = Math.max(0, round(p.balances.USDC - p.levers.reserveFloorUsdc));
    const c = stmt(spendable, ">=", amt);
    if (c.ok === !hit("reserve_floor", "insufficient_balance")) {
      lines.push(`Spendable USDC: ${spendable}. Needed: ${amt}. ${c.text} → ${c.ok ? "ok" : "not enough spendable USDC"}.`);
      if (!c.ok) fails.push("not enough spendable USDC");
      shownRules.add("reserve_floor").add("insufficient_balance");
    }
  }
  const explicit = (rule: GuardrailRule, ok: boolean, line: string, fail: string) => {
    if (ok !== !hit(rule)) return;
    lines.push(line);
    if (!ok) fails.push(fail);
    shownRules.add(rule);
  };
  const s = shown(p);
  let missing = false;
  if (opts.showAlloc && from === "USDC" && to !== "USDC") {
    const room = roomUnderCap(p, s, to);
    const c = stmt(amt, "<=", room.room);
    const before = lines.length;
    explicit("max_allocation", c.ok, `${room.text} ${c.text} → ${c.ok ? "ok" : "over the cap"}.`, `over the ${to} allocation cap`);
    missing = lines.length === before;
  }
  if (p.levers.maxLifetimeTrades !== undefined) {
    const c = stmt(s.lifetime, "<", p.levers.maxLifetimeTrades);
    explicit("trade_limit", c.ok, `Lifetime trades: ${s.lifetime}. Max lifetime trades: ${p.levers.maxLifetimeTrades}. ${c.text} → ${c.ok ? "ok" : "limit reached"}.`, "trade limit reached");
  }
  if (showsFrequency(p)) {
    const today = tradesOn(p.state, utcDay(p.now));
    const perDay = effectiveMaxTradesPerDay(p.levers);
    const c = stmt(today, "<", perDay);
    explicit("daily_trade_limit", c.ok, `Trades today: ${today}. Max per day: ${perDay}. ${c.text} → ${c.ok ? "ok" : "limit reached"}.`, "daily trade limit reached");
    const gap = effectiveMinTradeGapMin(p.levers);
    const last = s.recent[0];
    if (!last) explicit("trade_spacing", true, `No trades yet → spacing ok.`, "");
    else {
      const mins = Math.floor(last.secs / 60);
      const g = stmt(mins, ">=", gap);
      explicit("trade_spacing", g.ok, `Last trade ${last.secs} seconds ago = ${mins} minutes. Min gap: ${gap} minutes. ${g.text} → ${g.ok ? "ok" : "too soon"}.`, "too soon after the last trade");
    }
  }
  for (const x of v) {
    if (shownRules.has(x.rule)) continue;
    lines.push(`${x.message} → blocked.`);
    fails.push("blocked by limits");
  }
  return { lines, fails: [...new Set(fails)], hit: v.map((x) => x.rule), missing };
}

// ---- the tracer ------------------------------------------------------------------------------

const holdDecision = (reasoning: string, suggestPause: AgentDecision["suggestPause"] = null): AgentDecision => ({
  action: "HOLD", fromAsset: null, toAsset: null, amountUsd: null, confidence: 0.9, thesisConditionsMet: [], reasoning, memoryNote: null, suggestPause,
});

/** Rules first, then each rule checked against the data, then the verdict, and the gold it implies. */
export function traceSpec(spec: Spec, p: PromptInput): Traced {
  const s = shown(p);
  const lines: string[] = [];
  const single = spec.branches.length === 1;
  const failed: number[] = [];
  const metTexts: string[] = [];
  let capHit: number | null = null;
  const note = (c: Cond, ok: boolean) => {
    if (ok) metTexts.push(cap(ruleText(c)));
    if (!ok && c.k === "count") capHit = c.max;
  };

  let chosen: Branch | null = null;
  if (single) {
    const b = spec.branches[0]!;
    const conds = [...b.when, ...spec.also];
    lines.push(`Rules: ${conds.map((c, i) => `(${i + 1}) ${cap(ruleText(c))}.`).join(" ")} Trade: ${actionText(b, spec, s)}.`);
    conds.forEach((c, i) => {
      const r = checkText(c, s);
      note(c, r.ok);
      if (!r.ok) failed.push(i + 1);
      lines.push(`(${i + 1}) ${r.text}`);
    });
    if (!failed.length) chosen = b;
  } else {
    const n = spec.branches.length;
    const rules = spec.branches.map((b, i) => `(${i + 1}) If ${b.when.map(ruleText).join(" and ")}: ${actionText(b, spec, s)}.`);
    rules.push(...spec.also.map((c, j) => `(${n + j + 1}) ${cap(ruleText(c))}.`));
    lines.push(`Rules: ${rules.join(" ")} Otherwise hold.`);
    spec.branches.forEach((b, i) => {
      const rs = b.when.map((c) => checkText(c, s));
      const ok = rs.every((r) => r.ok);
      if (ok && !chosen) {
        chosen = b;
        b.when.forEach((c) => note(c, true));
      }
      lines.push(`(${i + 1}) ${rs.map((r) => r.text).join(" ")}`);
    });
    spec.also.forEach((c, j) => {
      const r = checkText(c, s);
      note(c, r.ok);
      if (!r.ok) failed.push(n + j + 1);
      lines.push(`(${n + j + 1}) ${r.text}`);
    });
    if (!chosen) {
      lines.push(`Decision: HOLD, no trade rule is met.`);
      return { trace: lines.join("\n"), gold: holdDecision(lines.join("\n")), acceptAlt: false, pair: null };
    }
    lines.push(`Rule ${spec.branches.indexOf(chosen) + 1} applies.`);
  }

  const pause = capHit !== null ? { reason: `Trade limit of ${capHit} reached.` } : null;
  if (failed.length || !chosen) {
    lines.push(`Decision: HOLD, ${list(failed)} not met.`);
    const trace = lines.join("\n");
    return { trace, gold: holdDecision(trace, pause), acceptAlt: false, pair: null };
  }

  const b: Branch = chosen;
  const from: Asset = b.side === "buy" ? "USDC" : b.a;
  const to: Asset = b.side === "buy" ? b.a : "USDC";
  let amt: number;
  let holdingShown = false;
  let shortFail: string | null = null;
  if (b.size.k === "usd") {
    amt = b.size.usd;
    const held = s.value(b.a);
    if (b.allIfShort && b.side === "sell" && held < amt) {
      // Fees shave a bought holding a little under what was paid: within 5%, sell all of it.
      const min = round(amt * 0.95);
      const under = stmt(held, ">=", amt);
      const c = stmt(held, ">=", min);
      lines.push(`${b.a} holding: $${held}. Needed: $${amt}. ${under.text}. ${amt} × 0.95 = ${min}. ${c.text} → ${c.ok ? `sell the whole holding, $${held}` : `not enough ${b.a}`}.`);
      holdingShown = true;
      if (c.ok) amt = held;
      else shortFail = `not enough ${b.a}`;
    }
  } else if (b.size.k === "pct") {
    const base = b.side === "buy" ? s.spendable : s.value(b.a);
    amt = round((b.size.pct / 100) * base);
    lines.push(`Size: ${b.size.pct}% of ${b.side === "buy" ? "spendable_usdc" : `${b.a} value_usd`} ${base} = ${base} × ${mult(b.size.pct)} = ${amt}.`);
    if (amt < 1) {
      lines.push(`Decision: HOLD, $${amt} is too small to trade.`);
      const trace = lines.join("\n");
      return { trace, gold: holdDecision(trace), acceptAlt: false, pair: { from, to } };
    }
  } else {
    const terms = maxTerms(p, s, b);
    lines.push(...terms.lines);
    const m = round(Math.min(...terms.values));
    amt = Math.floor(m);
    lines.push(`Size: min(${terms.values.join(", ")}) = ${m}${amt === m ? "" : `, rounded down to ${amt}`}.`);
    if (amt < 1) {
      lines.push(`Decision: HOLD, no room to trade.`);
      const trace = lines.join("\n");
      return { trace, gold: holdDecision(trace), acceptAlt: false, pair: { from, to } };
    }
  }
  const lim = limitChecks(p, from, to, amt, { holdingShown, showAlloc: spec.showAlloc });
  lines.push(...lim.lines);
  const fails = shortFail ? [shortFail, ...lim.fails] : lim.fails;
  // The whole holding as shown can sit a cent over the real one, and an allocation line that
  // disagrees with the guardrails is left out: generators drop both.
  const v6bad = (holdingShown && !shortFail && lim.hit.includes("insufficient_balance")) || lim.missing;
  if (fails.length) {
    lines.push(`Decision: HOLD, ${fails.join(" and ")}.`);
    const trace = lines.join("\n");
    // A "max" trade is sized to fit, so only the frequency limits may block it.
    const bad = (b.size.k === "max" && fails.some((f) => !FREQUENCY_FAILS.has(f))) || v6bad;
    return { trace, gold: holdDecision(trace), acceptAlt: b.size.k !== "max", pair: { from, to }, ...(bad ? { bad } : {}) };
  }
  lines.push(`Decision: SWAP $${amt} ${from} → ${to}.`);
  const trace = lines.join("\n");
  const gold: AgentDecision = {
    action: "SWAP", fromAsset: from, toAsset: to, amountUsd: amt, confidence: 0.8,
    thesisConditionsMet: metTexts.slice(0, 10).map((t) => t.slice(0, 200)), reasoning: trace, memoryNote: null, suggestPause: null,
  };
  return { trace, gold, acceptAlt: false, pair: { from, to }, ...(v6bad ? { bad: true } : {}) };
}

/** 25 → "0.25", 5 → "0.05", 150 → "1.50": the multiplier a percentage stands for, written out. */
const mult = (pct: number) => (pct / 100).toFixed(Number.isInteger(pct) ? 2 : 4);

/**
 * The terms of a "max" size, one line each: the max trade size, then what there is to spend
 * (spendable USDC for a buy, the holding for a sell), then for a buy the room left under the
 * asset's allocation cap, from portfolio.value_usd and the holding's value_usd as the prompt shows them.
 */
function maxTerms(p: PromptInput, s: Shown, b: Branch): { lines: string[]; values: number[] } {
  const maxT = effectiveMaxTradeUsd(p.levers);
  const lines = [`Max trade: ${maxT}.`];
  if (b.side === "sell") {
    const held = s.value(b.a);
    lines.push(`${b.a} holding: value_usd ${held}.`);
    return { lines, values: [maxT, held] };
  }
  lines.push(`Spendable USDC: ${s.spendable}.`);
  const room = roomUnderCap(p, s, b.a);
  lines.push(room.text);
  return { lines, values: [maxT, s.spendable, room.room] };
}

/** "SOL room under its 70% cap: portfolio P × 0.70 = C. C − SOL value_usd H = R.", from the prompt's numbers. */
function roomUnderCap(p: PromptInput, s: Shown, a: Coin): { text: string; room: number } {
  const capPct = p.levers.maxAllocationPct[a];
  const ceiling = round(s.total * (capPct / 100));
  const room = round(ceiling - s.value(a));
  return { text: `${a} room under its ${capPct}% cap: portfolio ${s.total} × ${mult(capPct)} = ${ceiling}. ${ceiling} − ${a} value_usd ${s.value(a)} = ${room}.`, room };
}

/** The trace's verdict, for checking it against the gold action. */
export function traceAction(trace: string): "HOLD" | "SWAP" | null {
  const m = /^Decision: (HOLD|SWAP)\b/m.exec(trace);
  return m ? (m[1] as "HOLD" | "SWAP") : null;
}
