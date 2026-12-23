// v4 scenarios: many thesis shapes on real historical market days, each written as its own rules
// (trace.ts) so the model learns to list a thesis's rules, check each one, then decide, instead of
// forcing every thesis into one template (v3's failure on the tick test).
//
// Shapes: compound AND conditions, sizing as a percentage, rebalancing bands, per-side trade caps,
// alternation, day-over-day change, vague wording, and single conditions on metrics the original
// families never used (allocation, stop-loss pnl). Held out of training on purpose, for the tick
// test to measure generalization: OR conditions, a trigger on one asset trading another, and
// sizing a trade to fit the limits.
//
// Separate from scenarios.ts's generate() and with its own seed, so the original eval file keeps
// its bytes. Nothing here copies a tick-test thesis or its numbers. Public market data only.
import { type Amounts, type Levers, type RiskPreset, defaultLevers, portfolioValueUsd } from "@shade/shared";
import type { PromptInput } from "../src/llm/prompt";
import type { StrategyState } from "../src/state";
import { HOUR, type MarketDay, type Rng, type Scenario, baseState, between, pick, round } from "./scenarios";
import { type Branch, type Coin, type Cond, type Metric, type Op, type Side, type Spec, compare, metricValue, shown, traceSpec } from "./trace";

export const V4_FAMILIES = ["single", "and", "pct", "band", "side_cap", "alternate", "change", "vague"] as const;
export type V4Family = (typeof V4_FAMILIES)[number];
/** Thesis frames per family. The last never appears in training. */
export const V4_FRAMES = 4;
export const V4_HELD_OUT_FRAME = V4_FRAMES - 1;

export const COINS = ["SOL", "ETH", "NEAR"] as const;
const cap = (t: string) => t[0]!.toUpperCase() + t.slice(1);
const joinAnd = (xs: string[]) => (xs.length === 1 ? xs[0]! : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

// ---- portfolio and history -------------------------------------------------------------------

export interface Setup {
  a: Coin;
  levers: Levers;
  balances: Amounts;
  prices: Amounts;
  state: StrategyState;
  now: number;
  day: MarketDay;
}

interface SetupOpts {
  /** none: no holding of `a`; some: always one; any: either. */
  holding: "none" | "some" | "any";
  /** Leave less spendable USDC than this (a buy that limits block). */
  tightBuy?: number;
  /** Hold less of `a` than this (a sell that limits block). */
  tightSell?: number;
  aggressive?: boolean;
}

export function setup(r: Rng, day: MarketDay, a: Coin, o: SetupOpts): Setup {
  const preset: RiskPreset = o.aggressive || r() < 0.6 ? "aggressive" : "balanced";
  const all = r() < 0.5;
  const levers: Levers = {
    ...defaultLevers(preset),
    autonomy: r() < 0.5 ? "autopilot" : "copilot",
    maxTradeUsd: pick(r, [100, 150, 250, 500, 1000]),
    reserveFloorUsdc: pick(r, [0.1, 25, 50, 100, 250, 500]),
    allowedAssets: all ? ["USDC", "NEAR", "ETH", "SOL"] : ["USDC", a],
  };
  const prices: Amounts = { USDC: 1, NEAR: day.px.NEAR, ETH: day.px.ETH, SOL: day.px.SOL };
  const usdc = o.tightBuy !== undefined ? round(levers.reserveFloorUsdc + between(r, 0, o.tightBuy * 0.9)) : round(between(r, 40, 4000));
  const some = () => round(Math.max(usdc, 300) * between(r, 0.03, 2.5) + between(r, 5, 150));
  const holdUsd = o.tightSell !== undefined ? round(between(r, 2, o.tightSell * 0.9)) : o.holding === "none" ? 0 : o.holding === "some" || r() < 0.5 ? some() : 0;
  const balances: Amounts = { USDC: usdc, NEAR: 0, ETH: 0, SOL: 0 };
  balances[a] = holdUsd > 0 ? round(holdUsd / prices[a], 6) : 0;
  if (all && r() < 0.4) for (const c of COINS) if (c !== a && r() < 0.6) balances[c] = round(between(r, 10, 600) / prices[c], 6);
  const state = baseState();
  for (const c of COINS) {
    if (balances[c] > 0) state.positions[c] = { units: balances[c], costUsd: round((balances[c] * prices[c]) / (1 + round(between(r, -60, 120), 1) / 100)) };
  }
  state.dayStartValueUsd = round(portfolioValueUsd(balances, prices));
  state.day = day.date;
  return { a, levers, balances, prices, state, now: day.t + 12 * HOUR + Math.floor(r() * 11 * HOUR), day };
}

/** `n` past trades of `a`, oldest first, the newest `lastAgoH` hours ago. */
export function addHistory(r: Rng, st: Setup, sides: Side[], amt: number, lastAgoH: number) {
  let at = st.now - Math.floor(lastAgoH * HOUR);
  const out: StrategyState["trades"] = [];
  for (const side of [...sides].reverse()) {
    out.unshift(side === "buy" ? { at, fromAsset: "USDC", toAsset: st.a, amountUsd: amt } : { at, fromAsset: st.a, toAsset: "USDC", amountUsd: amt });
    at -= Math.floor(between(r, 2, 60) * HOUR);
  }
  st.state.trades = out;
  st.state.lifetimeTrades = out.length;
}

export function input(st: Setup, thesis: string): PromptInput {
  const d = st.day;
  return {
    thesis, levers: st.levers, balances: st.balances, prices: st.prices, state: st.state, memory: null, now: st.now,
    signals: [{ source: "fearGreed", ok: true, values: { index: d.fg, change1d: d.fg - d.fgPrev, classification: d.fgClass } }],
  };
}

// ---- conditions with a wanted outcome --------------------------------------------------------

const nicePrice = (x: number) => (x >= 100 ? Math.round(x / 5) * 5 : x >= 10 ? Math.round(x) : round(x, 2));
const CHG = [1, 2, 3, 4, 6, 7, 8, 10, 12];
const PNL = [5, 10, 15, 20, 25, 30, 40, 50];
const ALLOC = [10, 15, 20, 25, 35, 40, 45, 50, 55, 60];

/** A comparison on `m` that is `want` against the prompt's numbers, or null when this day can't give one. */
export function cmp(r: Rng, st: Setup, m: Metric, ops: readonly Op[], want: boolean): Cond | null {
  const s = shown(input(st, ""));
  const x = metricValue(m, s);
  const op = pick(r, ops);
  const cands: number[] = [];
  for (let i = 0; i < 24; i++) {
    if (m.k === "fg") cands.push(Math.min(95, Math.max(5, Math.round(x! + (r() < 0.15 ? 0 : between(r, -15, 15))))));
    else if (m.k === "chg") cands.push((op === ">" || op === ">=" ? 1 : -1) * pick(r, CHG));
    else if (m.k === "px") cands.push(nicePrice(x! * between(r, 0.85, 1.15)));
    else if (m.k === "pnl") cands.push((op === ">" || op === ">=" ? 1 : -1) * pick(r, PNL));
    else cands.push(pick(r, ALLOC));
  }
  // No position: a pnl rule simply isn't met.
  if (x === null) return want ? null : { k: "cmp", m, op, v: cands[0]! };
  const v = cands.find((c) => compare(x, op, c) === want);
  return v === undefined ? null : { k: "cmp", m, op, v };
}

const LABELS: Record<string, string[]> = { xfear: ["Extreme Fear"], fear: ["Fear", "Extreme Fear"], xgreed: ["Extreme Greed"], greed: ["Greed", "Extreme Greed"] };
export function label(r: Rng, st: Setup, side: Side, want: boolean): Cond | null {
  const keys = side === "buy" ? ["xfear", "fear"] : ["xgreed", "greed"];
  const ok = keys.filter((k) => LABELS[k]!.includes(st.day.fgClass) === want);
  return ok.length ? { k: "label", labels: LABELS[pick(r, ok)]! } : null;
}

export type Kind = "fg" | "px" | "chg" | "alloc" | "pnl" | "label";
export function condOf(r: Rng, st: Setup, kind: Kind, side: Side, want: boolean): Cond | null {
  const a = st.a;
  const buy = side === "buy";
  switch (kind) {
    case "fg": return cmp(r, st, { k: "fg" }, buy ? ["<", "<", "<="] : [">", ">", ">="], want);
    case "px": return cmp(r, st, { k: "px", a }, buy ? ["<", "<", "<="] : [">", ">", ">="], want);
    case "chg": return cmp(r, st, { k: "chg" }, [">", "<", ">=", "<="], want);
    case "alloc": return cmp(r, st, { k: "alloc", a }, buy ? ["<", "<="] : [">", ">="], want);
    case "pnl": return cmp(r, st, { k: "pnl", a }, buy ? ["<=", "<"] : [">=", ">=", "<=", "<", ">"], want);
    case "label": return label(r, st, side, want);
  }
}

// ---- thesis wording --------------------------------------------------------------------------

export function condPhrase(r: Rng, c: Cond): string {
  if (c.k === "label") {
    const key = Object.keys(LABELS).find((k) => LABELS[k]!.join() === c.labels.join())!;
    return pick(r, {
      xfear: ["the market is in extreme fear", "sentiment hits extreme fear", "everyone is panicking (extreme fear)"],
      fear: ["the market is fearful (fear or extreme fear)", "sentiment shows fear or extreme fear", "people are scared, fear or worse"],
      xgreed: ["the market is in extreme greed", "sentiment is euphoric (extreme greed)", "the crowd is in extreme greed"],
      greed: ["the market is greedy (greed or extreme greed)", "sentiment shows greed or extreme greed", "people are greedy, greed or more"],
    }[key]!);
  }
  if (c.k !== "cmp") throw new Error(`no phrase for ${c.k}`);
  const { m, op, v } = c;
  const n = Math.abs(v);
  if (m.k === "fg") {
    return pick(r, {
      "<": [`the Fear & Greed index is below ${v}`, `Fear & Greed is under ${v}`, `fear and greed reads less than ${v}`, `the fear/greed index drops below ${v}`],
      "<=": [`Fear & Greed is ${v} or lower`, `the Fear & Greed index is at most ${v}`],
      ">": [`the Fear & Greed index is above ${v}`, `Fear & Greed is over ${v}`, `fear and greed reads greater than ${v}`],
      ">=": [`Fear & Greed is ${v} or higher`, `the Fear & Greed index is at least ${v}`],
    }[op]);
  }
  if (m.k === "chg") {
    return pick(r, {
      ">": [`the Fear & Greed index has risen by more than ${n} points since yesterday`, `Fear & Greed is up more than ${n} points on the day`, `fear and greed jumped over ${n} points from the previous day`],
      ">=": [`Fear & Greed has risen at least ${n} points since yesterday`, `the index is up ${n} or more points day over day`],
      "<": [`the Fear & Greed index has fallen by more than ${n} points since yesterday`, `Fear & Greed is down more than ${n} points on the day`, `fear and greed dropped over ${n} points from the previous day`],
      "<=": [`Fear & Greed has fallen at least ${n} points since yesterday`, `the index is down ${n} or more points day over day`],
    }[op]);
  }
  const a = m.a;
  if (m.k === "px") {
    return pick(r, {
      "<": [`${a} is below $${v}`, `${a} trades under $${v}`, `the ${a} price is less than $${v}`, `${a} dips beneath $${v}`],
      "<=": [`${a} is at or below $${v}`, `${a} costs $${v} or less`],
      ">": [`${a} is above $${v}`, `${a} trades over $${v}`, `the ${a} price is more than $${v}`],
      ">=": [`${a} is at or above $${v}`, `${a} reaches $${v} or more`],
    }[op]);
  }
  if (m.k === "pnl") {
    return pick(r, {
      ">=": [`my ${a} position is up at least ${n}%`, `${a} shows a profit of ${n}% or more`, `my ${a} gain reaches ${n}%`],
      ">": [`my ${a} position is up more than ${n}%`, `${a} is more than ${n}% in profit`],
      "<=": [`my ${a} position is down ${n}% or more`, `${a} has lost at least ${n}% from my cost`],
      "<": [`my ${a} position is down more than ${n}%`, `${a} is more than ${n}% under what I paid`],
    }[op]);
  }
  return pick(r, {
    ">": [`${a} is more than ${v}% of my portfolio`, `${a}'s share of the portfolio is above ${v}%`],
    ">=": [`${a} makes up ${v}% or more of the portfolio`, `${a} is at least ${v}% of my portfolio`],
    "<": [`${a} is less than ${v}% of my portfolio`, `${a}'s portfolio share is under ${v}%`],
    "<=": [`${a} is ${v}% of the portfolio or less`, `${a} is at most ${v}% of my portfolio`],
  }[op]);
}

export function actPhrase(r: Rng, b: Branch): string {
  const a = b.a;
  // v5 only (scenarios-v5.ts); no v4 family sizes this way, so v4's rng calls are unchanged.
  if (b.size.k === "max") {
    return b.side === "buy"
      ? pick(r, [`buy ${a} with the largest trade my limits permit`, `put the most USDC into ${a} that the guardrails accept in one swap`, `max out a single ${a} buy`])
      : pick(r, [`sell ${a} with the largest trade my limits permit`, `swap the most ${a} to USDC that the guardrails accept in one go`, `max out a single ${a} sale`]);
  }
  if (b.size.k === "usd") {
    const N = b.size.usd;
    return b.side === "buy"
      ? pick(r, [`buy $${N} of ${a}`, `spend $${N} of USDC on ${a}`, `swap $${N} USDC into ${a}`, `put $${N} into ${a}`])
      : pick(r, [`sell $${N} of ${a}`, `swap $${N} of ${a} back to USDC`, `take $${N} of ${a} off the table`, `convert $${N} worth of ${a} to USDC`]);
  }
  const p = b.size.pct;
  return b.side === "buy"
    ? pick(r, [`buy ${a} with ${p}% of my spendable USDC`, `put ${p}% of my spendable USDC into ${a}`, `spend ${p}% of the USDC above my reserve on ${a}`])
    : pick(r, [`sell ${p}% of my ${a}`, `trim ${p}% of my ${a} position into USDC`, `swap ${p}% of my ${a} holding to USDC`]);
}

export function frame(r: Rng, f: number, conds: string[], act: string, extras: string[] = []): string {
  const C = joinAnd(conds);
  const t =
    f === 0 ? `${cap(act)} when ${C}. Otherwise hold.`
    : f === 1 ? `If ${C}, ${act}.${pick(r, ["", " Do nothing otherwise.", " Hold otherwise."])}`
    : f === 2 ? (conds.length > 1 ? `Only ${act} when ${C} at the same time. Otherwise hold.` : `Whenever ${C}, ${act}. Otherwise hold.`)
    : `My rule: ${act} as long as ${C}. If that is not the case, hold.`;
  return [t, ...extras].join(" ");
}

export const capSentence = (r: Rng, side: Side, k: number) =>
  pick(r, [`Make at most ${k} ${side}s in total.`, `Stop after ${k} ${side}s.`, `No more than ${k} ${side}s ever.`, `Cap it at ${k} ${side}s overall.`]);
export const gapSentence = (r: Rng, h: number) =>
  pick(r, [`Wait at least ${h} hours between trades.`, `Leave ${h}+ hours between trades.`, `No more than one trade every ${h} hours.`]);

// ---- families --------------------------------------------------------------------------------

export interface Built {
  thesis: string;
  spec: Spec;
  st: Setup;
  tol?: number;
}

/** Per-condition outcomes: all true for a SWAP; for a HOLD at least one false, or (sometimes) all true with limits in the way. */
export function wants(r: Rng, n: number, wantSwap: boolean): { w: boolean[]; tight: boolean } {
  if (wantSwap) return { w: Array(n).fill(true), tight: false };
  if (r() < 0.2) return { w: Array(n).fill(true), tight: true };
  const w = Array.from({ length: n }, () => r() < 0.5);
  if (w.every(Boolean)) w[Math.floor(r() * n)] = false;
  return { w, tight: false };
}

export const BUY_KINDS: Kind[] = ["fg", "px", "chg", "alloc", "pnl", "label"];
export const SELL_KINDS: Kind[] = ["fg", "px", "chg", "alloc", "pnl", "label"];
export const AMTS = [20, 25, 35, 50, 60, 75, 80, 100, 120, 150, 200];

/** Conditions of the given kinds with the wanted outcomes, or null. */
export function conds(r: Rng, st: Setup, kinds: Kind[], side: Side, w: boolean[]): Cond[] | null {
  const out: Cond[] = [];
  for (const [i, k] of kinds.entries()) {
    const c = condOf(r, st, k, side, w[i]!);
    if (!c) return null;
    out.push(c);
  }
  return out;
}

export const distinct = (r: Rng, pool: Kind[], n: number): Kind[] => {
  const left = [...pool];
  const out: Kind[] = [];
  while (out.length < n) out.push(left.splice(Math.floor(r() * left.length), 1)[0]!);
  return out;
};

export function usdBranchFamily(r: Rng, day: MarketDay, f: number, wantSwap: boolean, nConds: number, kindsPool: (side: Side) => Kind[], pct: boolean): Built | null {
  const a = pick(r, COINS);
  const side: Side = r() < 0.55 ? "buy" : "sell";
  const kinds = distinct(r, kindsPool(side), nConds);
  const { w, tight } = wants(r, nConds, wantSwap);
  const amt = pick(r, AMTS);
  const p = pick(r, side === "buy" ? [5, 15, 20, 25, 30, 40, 50] : [15, 20, 25, 30, 40, 50, 75]);
  const needPos = side === "sell" || kinds.includes("pnl");
  const st = setup(r, day, a, {
    holding: needPos ? "some" : "any",
    ...(tight && !pct ? (side === "buy" ? { tightBuy: amt } : { tightSell: amt }) : {}),
  });
  if (tight && pct) {
    // A percentage that comes out over the max trade size.
    st.levers.maxTradeUsd = 100;
    if (side === "buy") st.balances.USDC = round(st.levers.reserveFloorUsdc + (100 / (p / 100)) * between(r, 1.2, 3));
  }
  const cs = conds(r, st, kinds, side, w);
  if (!cs) return null;
  // Never mirror the tick test's compound thesis (Fear & Greed under 30 and SOL under $150).
  if (cs.some((c) => c.k === "cmp" && c.m.k === "fg" && c.v === 30) && cs.some((c) => c.k === "cmp" && c.m.k === "px" && c.v === 150)) return null;
  const b: Branch = { when: cs, side, a, size: pct ? { k: "pct", pct: p } : { k: "usd", usd: amt } };
  return { thesis: frame(r, f, cs.map((c) => condPhrase(r, c)), actPhrase(r, b)), spec: { branches: [b], also: [] }, st };
}

export function band(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, [50, 75, 80, 120, 150, 200, 250]);
  const st = setup(r, day, a, { holding: "any", aggressive: r() < 0.8 });
  const x = shown(input(st, "")).alloc(a);
  const withGap = r() < 0.3;
  const gapFails = !wantSwap && withGap && r() < 0.5;
  const outside = wantSwap || gapFails;
  const opts: [number, number][] = [];
  for (const T of [20, 25, 35, 40, 45, 50, 60]) for (const B of [3, 5, 8, 10]) if ((x > T + B || x < T - B) === outside) opts.push([T, B]);
  if (!opts.length) return null;
  const [T, B] = pick(r, opts);
  const hi = T + B, lo = T - B;
  const sellB: Branch = { when: [{ k: "cmp", m: { k: "alloc", a }, op: ">", v: hi }], side: "sell", a, size: { k: "usd", usd: amt } };
  const buyB: Branch = { when: [{ k: "cmp", m: { k: "alloc", a }, op: "<", v: lo }], side: "buy", a, size: { k: "usd", usd: amt } };
  const also: Cond[] = [];
  let tail = "";
  if (withGap) {
    const h = pick(r, [3, 4, 6, 12, 24]);
    const sides = Array.from({ length: 1 + Math.floor(r() * 3) }, () => (r() < 0.5 ? "buy" : "sell") as Side);
    addHistory(r, st, sides, amt, gapFails ? between(r, 0.1, h - 0.1) : between(r, h, h * 4));
    also.push({ k: "gap", hours: h });
    tail = ` ${gapSentence(r, h)}`;
  }
  const sellFirst = r() < 0.5;
  const t =
    f === 0 ? `Keep ${a} near ${T}% of my portfolio: if it goes above ${hi}%, sell $${amt} of ${a}; if it falls below ${lo}%, buy $${amt} of ${a}. Otherwise hold.`
    : f === 1 ? `Rebalance ${a} into a ${lo}–${hi}% band of the portfolio. Over ${hi}%: sell $${amt} of it to USDC. Under ${lo}%: buy $${amt} with USDC.`
    : f === 2 ? `Target ${a} at ${T}% of the portfolio, give or take ${B} points. ${sellFirst ? `Sell $${amt} of ${a} when its allocation is over ${hi}%, and buy $${amt} when it is under ${lo}%.` : `Buy $${amt} of ${a} when its allocation is under ${lo}%, and sell $${amt} when it is over ${hi}%.`}`
    : `I want ${a} to stay between ${lo}% and ${hi}% of everything I hold. Trim $${amt} of it if it is above that range, add $${amt} if it is below.`;
  const branches = f === 2 && !sellFirst ? [buyB, sellB] : [sellB, buyB];
  return { thesis: t + tail, spec: { branches, also }, st };
}

export function sideCap(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const side: Side = r() < 0.5 ? "buy" : "sell";
  const kind = pick(r, ["fg", "px", "chg"] as Kind[]);
  const amt = pick(r, AMTS);
  const { w, tight } = wants(r, 2, wantSwap);
  const st = setup(r, day, a, { holding: side === "sell" ? "some" : "any", ...(tight ? (side === "buy" ? { tightBuy: amt } : { tightSell: amt }) : {}) });
  const n = Math.floor(r() * 9);
  const sides = Array.from({ length: n }, () => (r() < 0.5 ? "buy" : "sell") as Side);
  addHistory(r, st, sides, amt, between(r, 1, 72));
  const done = sides.filter((x) => x === side).length;
  const ks = [1, 2, 3, 4, 5, 6].filter((k) => (done < k) === w[1]);
  if (!ks.length) return null;
  const k = pick(r, ks);
  const c = condOf(r, st, kind, side, w[0]!);
  if (!c) return null;
  // Never mirror the tick test's sell cap (Fear & Greed over 70, at most 2 sells).
  if (side === "sell" && k === 2 && c.k === "cmp" && c.m.k === "fg") return null;
  const b: Branch = { when: [c], side, a, size: { k: "usd", usd: amt } };
  const capC: Cond = { k: "count", side, a, max: k };
  return { thesis: frame(r, f, [condPhrase(r, c)], actPhrase(r, b), [capSentence(r, side, k)]), spec: { branches: [b], also: [capC] }, st };
}

function alternate(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  void wantSwap;
  const a = pick(r, COINS);
  const amt = pick(r, [25, 30, 45, 50, 60, 75, 100]);
  const h = pick(r, [3, 4, 5, 6, 8, 12]);
  const first: Side = r() < 0.6 ? "buy" : "sell";
  const st = setup(r, day, a, { holding: "some", ...(r() < 0.1 ? { tightSell: amt } : {}) });
  const n = Math.floor(r() * 7);
  const sides: Side[] = [];
  for (let i = 0; i < n; i++) {
    const alt: Side = (i % 2 === 0) === (first === "buy") ? "buy" : "sell";
    sides.push(r() < 0.85 ? alt : alt === "buy" ? "sell" : "buy");
  }
  if (n) addHistory(r, st, sides, amt, between(r, 0.1, h * 3));
  const other: Side = first === "buy" ? "sell" : "buy";
  const firstB: Branch = { when: [{ k: "last", a, is: [other, "none"] }], side: first, a, size: { k: "usd", usd: amt } };
  const otherB: Branch = { when: [{ k: "last", a, is: [first] }], side: other, a, size: { k: "usd", usd: amt } };
  const verb = (s: Side) => (s === "buy" ? `buying $${amt} of ${a} with USDC` : `selling $${amt} of ${a} back to USDC`);
  const t =
    f === 0 ? `Alternate between ${verb(first)} and ${verb(other)}, starting with a ${first}. Wait at least ${h} hours between trades.`
    : f === 1 ? `Flip between ${a} buys and sells of $${amt} each, ${first} first, with ${h}+ hours between trades.`
    : f === 2 ? `Trade ${a} back and forth in $${amt} steps: a ${first}, then a ${other}, then a ${first} again, and so on. Never trade within ${h} hours of the last trade.`
    : `Never make two ${a} trades in the same direction in a row: each $${amt} trade reverses the previous one, and the very first is a ${first}. Space trades at least ${h} hours apart.`;
  return { thesis: t, spec: { branches: [firstB, otherB], also: [{ k: "gap", hours: h }] }, st };
}

export function vague(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const side: Side = r() < 0.6 ? "buy" : "sell";
  const amt = pick(r, [15, 20, 25, 35, 40, 60, 75]);
  const { w, tight } = wants(r, 1, wantSwap);
  const st = setup(r, day, a, { holding: side === "sell" ? "some" : "any", ...(tight ? (side === "buy" ? { tightBuy: amt } : { tightSell: amt }) : {}) });
  const c = label(r, st, side, w[0]!);
  if (!c) return null;
  const when = condPhrase(r, c);
  const t =
    side === "buy"
      ? f === 0 ? `Buy a small amount of ${a}, around $${amt}, when ${when}.`
        : f === 1 ? `When ${when}, pick up roughly $${amt} of ${a}.`
        : f === 2 ? `Nibble at ${a} (about $${amt} a time) if ${when}; otherwise sit tight.`
        : `I like adding a little ${a} in bad markets: something like $${amt} whenever ${when}.`
      : f === 0 ? `Sell a small amount of ${a}, around $${amt}, when ${when}.`
        : f === 1 ? `When ${when}, trim roughly $${amt} of ${a} into USDC.`
        : f === 2 ? `Skim a bit of ${a} (about $${amt} a time) if ${when}; otherwise sit tight.`
        : `I like taking a little ${a} off in hot markets: something like $${amt} whenever ${when}.`;
  return { thesis: t, spec: { branches: [{ when: [c], side, a, size: { k: "usd", usd: amt } }], also: [] }, st, tol: 0.35 };
}

function build(r: Rng, family: V4Family, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  switch (family) {
    case "single":
      return usdBranchFamily(r, day, f, wantSwap, 1, (s) => (s === "buy" ? BUY_KINDS : SELL_KINDS), false);
    case "and":
      return usdBranchFamily(r, day, f, wantSwap, r() < 0.75 ? 2 : 3, (s) => (s === "buy" ? BUY_KINDS : SELL_KINDS), false);
    case "pct":
      return usdBranchFamily(r, day, f, wantSwap, r() < 0.8 ? 1 : 2, () => ["fg", "px", "chg", "label", "alloc"], true);
    case "change":
      return changeFamily(r, day, f, wantSwap);
    case "band":
      return band(r, day, f, wantSwap);
    case "side_cap":
      return sideCap(r, day, f, wantSwap);
    case "alternate":
      return alternate(r, day, f, wantSwap);
    case "vague":
      return vague(r, day, f, wantSwap);
  }
}

/** One v4 scenario, or null when this day and draw can't give the wanted outcome. */
export function makeV4(r: Rng, family: V4Family, day: MarketDay, f: number, wantSwap: boolean): Omit<Scenario, "id" | "split"> | null {
  const b = build(r, family, day, f, wantSwap);
  if (!b) return null;
  const p = input(b.st, b.thesis);
  const t = traceSpec(b.spec, p);
  if ((t.gold.action === "SWAP") !== wantSwap) return null;
  return {
    family, phrasing: f, date: day.date, asset: b.st.a, input: p, gold: t.gold, acceptAlt: t.acceptAlt,
    ...(t.pair ? { pair: t.pair } : {}), ...(b.tol ? { tol: b.tol } : {}), trace: t.trace,
  };
}

/** Day-over-day change, alone or paired with a level (Fear & Greed or price). */
export function changeFamily(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const side: Side = r() < 0.55 ? "buy" : "sell";
  const two = r() < 0.35;
  const kinds: Kind[] = two ? ["chg", pick(r, ["fg", "px"] as Kind[])] : ["chg"];
  const { w, tight } = wants(r, kinds.length, wantSwap);
  const amt = pick(r, AMTS);
  const st = setup(r, day, a, { holding: side === "sell" ? "some" : "any", ...(tight ? (side === "buy" ? { tightBuy: amt } : { tightSell: amt }) : {}) });
  const cs = conds(r, st, kinds, side, w);
  if (!cs) return null;
  const b: Branch = { when: cs, side, a, size: { k: "usd", usd: amt } };
  return { thesis: frame(r, f, cs.map((c) => condPhrase(r, c)), actPhrase(r, b)), spec: { branches: [b], also: [] }, st };
}

/** `count` v4 scenarios, round-robin over the families, about `swapShare` SWAP. Frames in `frames` only. */
export function generateV4(r: Rng, days: MarketDay[], count: number, frames: readonly number[], swapShare = 0.45): Omit<Scenario, "id" | "split">[] {
  if (!days.length) throw new Error("no market days in range");
  const out: Omit<Scenario, "id" | "split">[] = [];
  for (let i = 0; i < count; i++) {
    const family = V4_FAMILIES[i % V4_FAMILIES.length]!;
    const wantSwap = r() < swapShare;
    for (let attempt = 0; attempt < 400; attempt++) {
      const s = makeV4(r, family, pick(r, days), pick(r, frames), attempt < 300 ? wantSwap : !wantSwap);
      if (s) {
        out.push(s);
        break;
      }
    }
  }
  return out;
}
