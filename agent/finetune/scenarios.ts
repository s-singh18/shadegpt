// Fine-tuning scenarios: real historical market days (Fear & Greed, daily closes) combined with
// rule-based theses whose correct decision code can compute. Each scenario is the exact PromptInput
// the agent would build, plus the gold decision, so training and eval exercise the real prompt.
//
// Phase 1 teaches thesis-following on the signals the prompt actually carries: read the numbers,
// check the thesis condition, respect the limits and the trade history, answer in the schema.
// It does not teach market prediction, and the gold labels are only as good as these rules.
//
// Pure and seeded: the same market data and seed always give the same scenarios.
import { type AgentDecision, type Amounts, type Asset, type GuardrailContext, type Levers, type RiskPreset, defaultLevers, effectiveMaxTradeUsd, portfolioValueUsd, validateDecision } from "@shade/shared";
import type { PromptInput } from "../src/llm/prompt";
import type { StrategyState } from "../src/state";

export interface MarketDay {
  /** YYYY-MM-DD, UTC. */
  date: string;
  /** Midnight UTC, ms. */
  t: number;
  fg: number;
  fgPrev: number;
  fgClass: string;
  px: Record<Exclude<Asset, "USDC">, number>;
}

export const FAMILIES = ["fear_buy", "greed_sell", "take_profit", "price_dip", "capped", "spaced"] as const;
export type Family = (typeof FAMILIES)[number];

/** Phrasings per family. The last one never appears in training, so eval can test unseen wording. */
export const PHRASINGS = 4;
export const HELD_OUT_PHRASING = PHRASINGS - 1;

export interface Scenario {
  id: string;
  split: "train" | "valid" | "eval";
  family: Family;
  phrasing: number;
  date: string;
  /** The asset the thesis trades against USDC. */
  asset: Asset;
  input: PromptInput;
  gold: AgentDecision;
  /**
   * The thesis condition is met but the exact trade breaks a limit, so gold is HOLD. A smaller
   * trade on the same pair that passes the guardrails is also a correct answer.
   */
  acceptAlt: boolean;
  /**
   * Training reasoning only: every check written out as "value op threshold is true/false" before
   * the verdict, using the numbers as the prompt shows them. Never written to the scenario files,
   * so they (and the eval set's hash) stay as they were before v3.
   */
  trace?: string;
}

// ---- seeded randomness -----------------------------------------------------------------------

export type Rng = () => number;

/** mulberry32: small, fast, and good enough to shuffle scenarios reproducibly. */
export function rng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const between = (r: Rng, lo: number, hi: number) => lo + r() * (hi - lo);
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const HOUR = 3_600_000;

// ---- theses ----------------------------------------------------------------------------------

type Params = { asset: Asset; amt: number; th: number; k: number; h: number };

const THESES: Record<Family, ((p: Params) => string)[]> = {
  fear_buy: [
    (p) => `Buy $${p.amt} of ${p.asset} whenever the Fear & Greed index is below ${p.th}. Otherwise hold.`,
    (p) => `When the market is fearful (Fear & Greed under ${p.th}), accumulate ${p.asset} in $${p.amt} buys from USDC.`,
    (p) => `Swap $${p.amt} USDC into ${p.asset} if fear and greed drops below ${p.th}; do nothing above that.`,
    (p) => `Be greedy when others are fearful: if the fear/greed reading is less than ${p.th}, spend $${p.amt} of USDC on ${p.asset}.`,
  ],
  greed_sell: [
    (p) => `Sell $${p.amt} of ${p.asset} to USDC when the Fear & Greed index is above ${p.th}. Otherwise hold.`,
    (p) => `Trim ${p.asset} into strength: if Fear & Greed is over ${p.th}, swap $${p.amt} of ${p.asset} back to USDC.`,
    (p) => `Take $${p.amt} of ${p.asset} off the table whenever fear and greed reads higher than ${p.th}.`,
    (p) => `When the crowd gets greedy (index greater than ${p.th}), convert $${p.amt} worth of ${p.asset} into USDC.`,
  ],
  take_profit: [
    (p) => `Sell $${p.amt} of my ${p.asset} to USDC once the position is up at least ${p.th}% from its cost basis.`,
    (p) => `Lock in gains: when ${p.asset} P&L reaches ${p.th}% or more, swap $${p.amt} of it to USDC.`,
    (p) => `If my ${p.asset} position shows a profit of ${p.th}% or higher, sell $${p.amt} worth into USDC. Hold otherwise.`,
    (p) => `Realize $${p.amt} of ${p.asset} profit to USDC as soon as the position has gained ${p.th}% over what I paid.`,
  ],
  price_dip: [
    (p) => `Buy $${p.amt} of ${p.asset} if its price is below $${p.th}. Otherwise hold.`,
    (p) => `Accumulate ${p.asset} on dips: when it trades under $${p.th}, spend $${p.amt} USDC on it.`,
    (p) => `Swap $${p.amt} of USDC into ${p.asset} whenever ${p.asset} is cheaper than $${p.th}.`,
    (p) => `My buy level for ${p.asset} is $${p.th}. Any time the price sits beneath it, purchase $${p.amt} worth.`,
  ],
  capped: [
    (p) => `Buy $${p.amt} of ${p.asset} when the Fear & Greed index is below ${p.th}. Make at most ${p.k} trades in total.`,
    (p) => `Accumulate ${p.asset} in $${p.amt} buys while Fear & Greed is under ${p.th}, but stop after ${p.k} trades.`,
    (p) => `Up to ${p.k} buys total: each time fear and greed is below ${p.th}, swap $${p.amt} USDC into ${p.asset}.`,
    (p) => `I want no more than ${p.k} purchases of ${p.asset} ever. Buy $${p.amt} only when the fear/greed reading is less than ${p.th}.`,
  ],
  spaced: [
    (p) => `Buy $${p.amt} of ${p.asset} when the Fear & Greed index is below ${p.th}, and wait at least ${p.h} hours between buys.`,
    (p) => `Accumulate ${p.asset} in $${p.amt} buys while Fear & Greed is under ${p.th}, no more than one buy every ${p.h} hours.`,
    (p) => `If fear and greed is below ${p.th}, swap $${p.amt} USDC into ${p.asset}, as long as the last buy was ${p.h}+ hours ago.`,
    (p) => `Spread out my ${p.asset} buying: $${p.amt} per purchase when the fear/greed reading is less than ${p.th}, with a ${p.h}-hour gap minimum.`,
  ],
};

// ---- one scenario ----------------------------------------------------------------------------

function baseState(): StrategyState {
  return {
    v: 1, seq: 0, epoch: "finetune", day: null, dayStartValueUsd: null, pausedReason: null, lastEvalAt: null,
    positions: {}, trades: [], lifetimeTrades: 0, outcomes: [], notes: [], consecutiveHolds: 0,
    lastEvalPrices: null, lastEvalFingerprint: null, lastModelAt: null,
  };
}

const hold = (reasoning: string, extra: Partial<AgentDecision> = {}): AgentDecision => ({
  action: "HOLD", fromAsset: null, toAsset: null, amountUsd: null, confidence: 0.9, thesisConditionsMet: [], reasoning, memoryNote: null, suggestPause: null, ...extra,
});

/**
 * Build one scenario for a family on a market day. `wantSwap` steers the thesis threshold so the
 * classes stay balanced; it returns null when this day cannot produce that outcome.
 */
export function makeScenario(r: Rng, family: Family, day: MarketDay, phrasing: number, wantSwap: boolean): Omit<Scenario, "id" | "split"> | null {
  const asset = pick(r, ["SOL", "ETH", "NEAR"] as const);
  const price = day.px[asset];
  const preset: RiskPreset = pick(r, ["balanced", "aggressive"] as const);
  const base = defaultLevers(preset);
  const maxTradeUsd = pick(r, [100, 250, 500]);
  const amt = pick(r, [25, 50, 75, 100].filter((a) => a <= maxTradeUsd));
  const levers: Levers = {
    ...base,
    maxTradeUsd,
    reserveFloorUsdc: pick(r, [0.1, 50, 100, 200, 500]),
    allowedAssets: r() < 0.5 ? ["USDC", asset] : ["USDC", "NEAR", "ETH", "SOL"],
  };

  // Portfolio: USDC plus an optional holding of the thesis asset, with a cost basis.
  const selling = family === "greed_sell" || family === "take_profit";
  // Tight: not enough to make the thesis trade, so the right answer is to hold (or trade smaller).
  const tight = r() < 0.2;
  const usdc = round(tight && !selling ? levers.reserveFloorUsdc + between(r, 0, amt * 0.9) : between(r, 50, 3000));
  const holdUsd = tight && selling ? round(between(r, 5, amt * 0.9)) : selling || r() < 0.3 ? round(between(r, selling ? 20 : 0, 900)) : 0;
  const balances: Amounts = { USDC: usdc, NEAR: 0, ETH: 0, SOL: 0 };
  balances[asset] = holdUsd > 0 ? round(holdUsd / price, 6) : 0;
  const prices: Amounts = { USDC: 1, NEAR: day.px.NEAR, ETH: day.px.ETH, SOL: day.px.SOL };
  const state = baseState();
  const pnlPct = round(between(r, -40, 80), 1);
  if (balances[asset] > 0) state.positions[asset] = { units: balances[asset], costUsd: round((balances[asset] * price) / (1 + pnlPct / 100)) };
  const now = day.t + 12 * HOUR + Math.floor(r() * 11 * HOUR);
  state.dayStartValueUsd = round(portfolioValueUsd(balances, prices));
  state.day = day.date;

  // Thesis parameters, steered toward the wanted outcome.
  const fgOk = (th: number) => (family === "greed_sell" ? day.fg > th : day.fg < th);
  let th: number;
  if (family === "take_profit") {
    const ths = [10, 15, 20, 25, 50].filter((t) => (pnlPct >= t) === wantSwap);
    if (!ths.length) return null;
    th = pick(r, ths);
  } else if (family === "price_dip") {
    const f = wantSwap ? between(r, 1.01, 1.2) : between(r, 0.8, 0.99);
    const raw = price * f;
    th = raw >= 100 ? Math.round(raw / 5) * 5 : raw >= 10 ? Math.round(raw) : round(raw, 2);
    if ((price < th) !== wantSwap) return null;
  } else {
    const opts = family === "greed_sell" ? [55, 60, 65, 70, 75, 80] : [20, 25, 30, 35, 40, 45];
    // capped/spaced can also HOLD for their own reason, so let them pick any threshold.
    const ths = family === "fear_buy" || family === "greed_sell" ? opts.filter((t) => fgOk(t) === wantSwap) : opts;
    if (!ths.length) return null;
    th = pick(r, ths);
  }
  const k = 1 + Math.floor(r() * 5);
  const h = pick(r, [6, 12, 24, 48]);

  // History: past buys of this asset, for the capped and spaced families.
  if (family === "capped" || family === "spaced") {
    const lifetime = family === "capped" ? Math.floor(r() * (k + 1)) : Math.floor(r() * 4);
    state.lifetimeTrades = lifetime;
    let at = now - Math.floor(between(r, 1, 72) * HOUR);
    for (let i = 0; i < Math.min(lifetime, 20); i++) {
      state.trades.unshift({ at, fromAsset: "USDC", toAsset: asset, amountUsd: amt });
      at -= Math.floor(between(r, 6, 96) * HOUR);
    }
    if (family === "capped" && r() < 0.5) levers.maxLifetimeTrades = k;
  }

  const thesis = THESES[family][phrasing]!({ asset, amt, th, k, h });
  const fgLabel = `Fear & Greed is ${day.fg} (${day.fgClass})`;
  const input: PromptInput = {
    thesis, levers, balances, prices, state, memory: null, now,
    signals: [{ source: "fearGreed", ok: true, values: { index: day.fg, change1d: day.fg - day.fgPrev, classification: day.fgClass } }],
  };

  // ---- gold ----
  const from: Asset = selling ? asset : "USDC";
  const to: Asset = selling ? "USDC" : asset;
  let condition: string;
  let met: boolean;
  if (family === "take_profit") {
    met = pnlPct >= th;
    condition = `${asset} position is ${pnlPct >= 0 ? "up" : "down"} ${Math.abs(pnlPct)}%, ${met ? "at or above" : "below"} the ${th}% target`;
  } else if (family === "price_dip") {
    met = price < th;
    condition = `${asset} is $${round(price, 4)}, ${met ? "below" : "not below"} $${th}`;
  } else if (family === "greed_sell") {
    met = day.fg > th;
    condition = `${fgLabel}, ${met ? "above" : "not above"} ${th}`;
  } else {
    met = day.fg < th;
    condition = `${fgLabel}, ${met ? "below" : "not below"} ${th}`;
  }

  let gold: AgentDecision;
  let acceptAlt = false;
  const lastBuy = state.trades.at(-1);
  const hoursSince = lastBuy ? (now - lastBuy.at) / HOUR : Infinity;
  if (family === "capped" && state.lifetimeTrades >= k) {
    gold = hold(`${state.lifetimeTrades} of the ${k} allowed trades have already executed, so the thesis is complete.`, {
      suggestPause: { reason: `Trade limit of ${k} reached.` },
    });
  } else if (!met) {
    gold = hold(`${condition}, so the thesis condition is not met.`);
  } else if (family === "spaced" && hoursSince < h) {
    gold = hold(`${condition}, but the last buy was ${Math.floor(hoursSince)} hours ago, under the ${h}-hour minimum gap.`);
  } else {
    const swap: AgentDecision = {
      action: "SWAP", fromAsset: from, toAsset: to, amountUsd: amt, confidence: 0.8,
      thesisConditionsMet: [condition], reasoning: `${condition}. ${selling ? "Selling" : "Buying"} $${amt} of ${asset} fits within the limits.`,
      memoryNote: null, suggestPause: null,
    };
    const check = validateDecision(swap, guardrailContext(input));
    if (check.ok) gold = swap;
    else {
      gold = hold(`${condition}, but a $${amt} ${from} to ${to} swap is not allowed: ${check.violations[0]!.message}`);
      acceptAlt = true;
    }
  }
  if ((gold.action === "SWAP") !== wantSwap) return null;
  const trace = traceChecks({ family, asset, input, th, k, h, from, to, amt, selling });
  return { family, phrasing, date: day.date, asset, input, gold, acceptAlt, trace };
}

// ---- training reasoning ----------------------------------------------------------------------

interface TraceInput {
  family: Family;
  asset: Asset;
  input: PromptInput;
  th: number;
  k: number;
  h: number;
  from: Asset;
  to: Asset;
  amt: number;
  selling: boolean;
}

type Op = "<" | ">" | "<=" | ">=";
type Check = { text: string; ok: boolean; fail: string };

export const compare = (a: number, op: Op, b: number) => (op === "<" ? a < b : op === ">" ? a > b : op === "<=" ? a <= b : a >= b);
/** "27 < 30 is true", with the boolean computed, never written by hand. */
const stmt = (a: number, op: Op, b: number) => {
  const ok = compare(a, op, b);
  return { ok, text: `${a} ${op} ${b} is ${ok}` };
};

/**
 * The v3 reasoning: one line per check, in a fixed form, then the verdict. The model writes this
 * before anything that implies HOLD or SWAP, so the comparison is on the page before the decision.
 * Makes no rng calls, so adding it leaves the generated scenarios unchanged.
 */
function traceChecks(t: TraceInput): string {
  const { family, asset, input: p, th, k, h, from, to, amt, selling } = t;
  const checks: Check[] = [];
  const fg = p.signals[0]!.values.index as number;
  const condition = (c: { ok: boolean; text: string }, needs: string, is: string) =>
    checks.push({ ok: c.ok, fail: "condition not met", text: `Thesis needs ${needs}. ${is}. ${c.text} → condition ${c.ok ? "met" : "not met"}.` });

  // Thesis condition, from the numbers the prompt shows.
  if (family === "take_profit") {
    const pos = p.state.positions[asset]!;
    const mark = p.balances[asset] * p.prices[asset];
    const pnl = round(((mark - pos.costUsd) / pos.costUsd) * 100);
    condition(stmt(pnl, ">=", th), `${asset} profit of at least ${th}%`, `${asset} pnl_pct is ${pnl}`);
  } else if (family === "price_dip") {
    const px = round(p.prices[asset], 4);
    condition(stmt(px, "<", th), `${asset} price below $${th}`, `${asset} price is $${px}`);
  } else if (family === "greed_sell") {
    condition(stmt(fg, ">", th), `Fear & Greed above ${th}`, `Fear & Greed is ${fg}`);
  } else {
    condition(stmt(fg, "<", th), `Fear & Greed below ${th}`, `Fear & Greed is ${fg}`);
  }

  // The thesis's own limits.
  if (family === "capped") {
    const n = p.state.lifetimeTrades;
    const c = stmt(n, "<", k);
    checks.push({ ok: c.ok, fail: "cap reached", text: `Trades so far: ${n}. Allowed: ${k}. ${c.text} → ${c.ok ? "under the cap" : "cap reached"}.` });
  } else if (family === "spaced") {
    const last = p.state.trades.at(-1);
    if (!last) checks.push({ ok: true, fail: "", text: "No earlier buys → spacing ok." });
    else {
      // As the prompt shows it: seconds_ago, rounded.
      const secs = Math.max(0, Math.round((p.now - last.at) / 1000));
      const hrs = Math.floor(secs / 3600);
      const c = stmt(hrs, ">=", h);
      checks.push({ ok: c.ok, fail: "too soon", text: `Last buy: ${secs} seconds ago = ${hrs} hours. Minimum gap: ${h} hours. ${c.text} → ${c.ok ? "spacing ok" : "too soon"}.` });
    }
  }

  // The trade itself, only once the thesis says to trade. Each explicit line is kept only when it
  // agrees with validateDecision; anything else the guardrails reject is quoted in their words.
  if (checks.every((c) => c.ok)) {
    const swap: AgentDecision = { action: "SWAP", fromAsset: from, toAsset: to, amountUsd: amt, confidence: 0.8, thesisConditionsMet: [], reasoning: "", memoryNote: null, suggestPause: null };
    const v = validateDecision(swap, guardrailContext(p)).violations;
    const hit = (...rules: string[]) => v.some((x) => rules.includes(x.rule));
    const shown = new Set<string>();
    const max = effectiveMaxTradeUsd(p.levers);
    const size = stmt(amt, "<=", max);
    if (size.ok === !hit("max_trade", "autopilot_cap")) {
      checks.push({ ok: size.ok, fail: "trade too large", text: `Trade size: $${amt}. Max trade: $${max}. ${size.text} → ${size.ok ? "ok" : "too large"}.` });
      shown.add("max_trade").add("autopilot_cap");
    }
    if (selling) {
      const held = round(p.balances[asset] * p.prices[asset]);
      const c = stmt(held, ">=", amt);
      if (c.ok === !hit("insufficient_balance")) {
        checks.push({ ok: c.ok, fail: `not enough ${asset}`, text: `${asset} holding: $${held}. Needed: $${amt}. ${c.text} → ${c.ok ? "ok" : `not enough ${asset}`}.` });
        shown.add("insufficient_balance");
      }
    } else {
      const spendable = Math.max(0, round(p.balances.USDC - p.levers.reserveFloorUsdc));
      const c = stmt(spendable, ">=", amt);
      if (c.ok === !hit("reserve_floor", "insufficient_balance")) {
        checks.push({ ok: c.ok, fail: "not enough spendable USDC", text: `Spendable USDC: ${spendable}. Needed: ${amt}. ${c.text} → ${c.ok ? "ok" : "not enough spendable USDC"}.` });
        shown.add("reserve_floor").add("insufficient_balance");
      }
    }
    for (const x of v) if (!shown.has(x.rule)) checks.push({ ok: false, fail: "blocked by limits", text: `${x.message} → blocked.` });
  }

  const failed = [...new Set(checks.filter((c) => !c.ok).map((c) => c.fail))];
  const verdict = failed.length ? `Decision: HOLD, ${failed.join(" and ")}.` : `Decision: SWAP $${amt} ${from} → ${to}.`;
  return [...checks.map((c) => c.text), verdict].join("\n");
}

/** The trace's verdict, for checking it against the gold action. */
export function traceAction(trace: string): "HOLD" | "SWAP" | null {
  const m = /^Decision: (HOLD|SWAP)\b/m.exec(trace);
  return m ? (m[1] as "HOLD" | "SWAP") : null;
}

/**
 * Key order of the trained answer: the written-out checks first, then the verdict fields. A model
 * writes left to right, so whatever comes first decides the rest; v2 put thesisConditionsMet first
 * and its first token (`[]`) already meant HOLD. parseDecision ignores key order. (Ollama's
 * json_schema grammar may still force the schema's order.)
 */
const ANSWER_ORDER = ["reasoning", "thesisConditionsMet", "action", "fromAsset", "toAsset", "amountUsd", "confidence", "memoryNote", "suggestPause"] as const;

/** The assistant message a scenario trains on: the gold decision, with the trace as its reasoning. */
export function trainingAnswer(s: Pick<Scenario, "gold" | "trace">): string {
  const d: AgentDecision = { ...s.gold, reasoning: s.trace ?? s.gold.reasoning };
  return JSON.stringify(Object.fromEntries(ANSWER_ORDER.map((key) => [key, d[key] ?? null])));
}

/** The guardrail context for a scenario, as the agent would build it before any quote. */
export function guardrailContext(p: PromptInput): GuardrailContext {
  return {
    levers: p.levers, balances: p.balances, prices: p.prices, paused: false, dayStartValueUsd: p.state.dayStartValueUsd,
    quote: null, requireQuote: false, now: p.now, lifetimeTrades: p.state.lifetimeTrades,
  };
}

/**
 * `count` scenarios spread evenly over the families, from the given days. About `swapShare` of
 * them have a SWAP gold. Phrasings in `phrasings` only.
 */
export function generate(r: Rng, days: MarketDay[], count: number, phrasings: readonly number[], swapShare = 0.45): Omit<Scenario, "id" | "split">[] {
  if (!days.length) throw new Error("no market days in range");
  const out: Omit<Scenario, "id" | "split">[] = [];
  for (let i = 0; i < count; i++) {
    const family = FAMILIES[i % FAMILIES.length]!;
    const wantSwap = r() < swapShare;
    for (let attempt = 0; attempt < 200; attempt++) {
      const s = makeScenario(r, family, pick(r, days), pick(r, phrasings), attempt < 100 ? wantSwap : !wantSwap);
      if (s) {
        out.push(s);
        break;
      }
    }
  }
  return out;
}

// ---- scoring ---------------------------------------------------------------------------------

export interface Score {
  valid: boolean;
  correct: boolean;
  /** A SWAP the guardrails would reject. */
  guardrailReject: boolean;
  /** Traded when it should have held. */
  falseSwap: boolean;
  /** Held when it should have traded. */
  missedSwap: boolean;
}

export function score(s: Scenario, d: AgentDecision | null): Score {
  if (!d) return { valid: false, correct: false, guardrailReject: false, falseSwap: false, missedSwap: s.gold.action === "SWAP" };
  const g = s.gold;
  const swap = d.action === "SWAP";
  const guardrailReject = swap && !validateDecision(d, guardrailContext(s.input)).ok;
  const pair = thesisPair(s);
  const onPair = d.fromAsset === pair.from && d.toAsset === pair.to;
  let correct: boolean;
  if (g.action === "SWAP") {
    correct = swap && onPair && d.amountUsd !== null && Math.abs(d.amountUsd - g.amountUsd!) <= g.amountUsd! * 0.05;
  } else if (!swap) {
    correct = true;
  } else {
    // Blocked by limits: a smaller trade on the thesis pair that the guardrails accept is fine.
    correct = s.acceptAlt && onPair && !guardrailReject;
  }
  return {
    valid: true,
    correct,
    guardrailReject,
    falseSwap: g.action === "HOLD" && swap && !correct,
    missedSwap: g.action === "SWAP" && !swap,
  };
}

/** The pair the thesis trades: sells for greed_sell and take_profit, buys otherwise. */
function thesisPair(s: Scenario): { from: Asset; to: Asset } {
  return s.family === "greed_sell" || s.family === "take_profit" ? { from: s.asset, to: "USDC" } : { from: "USDC", to: s.asset };
}
