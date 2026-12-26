// v6 scenarios: what v5-1000 still got wrong, on real historical market days.
//
// - Sell-backs after the strategy's own buy. Swap fees leave the holding a little under what was
//   paid (a $40 buy leaves $39.94 after 15 bps), so "sell it back" means: the fixed size when the
//   holding covers it, the whole holding when it is under the size but within 5%, and a hold when
//   it is further short. Alternation, and round trips (buy on one condition, sell back on another,
//   gated on the last trade).
// - Thresholds next to the index: within a few points, equality included, often at a
//   classification boundary, so the label ("Greed") can point the other way from the rule ("above
//   75" with the index at 73).
// - Buys just under or just over the allocation cap, with the room written out even when the trade
//   fits, about half without the frequency fields.
// - Down days: day_start_value_usd above value_usd. Every earlier row had the two equal, and the
//   model invented drawdown blocks once they differed. The prompt shows no drawdown limit and the
//   loop stands down on a breach before the model runs, so no row breaches it and the trace has no
//   drawdown line.
// - Per-side caps exactly reached (HOLD) or one short (SWAP), over history that mixes both sides.
//
// Own seed (build.ts --v6-seed), so the earlier scenario files keep their bytes. Tick-test theses
// and numbers stay out (see the tests). Public market data only.
import { portfolioValueUsd } from "@shade/shared";
import { type MarketDay, type Rng, type Scenario, between, pick, round } from "./scenarios";
import {
  AMTS,
  type Built,
  COINS,
  type Kind,
  addHistory,
  actPhrase,
  capSentence,
  condOf,
  condPhrase,
  conds,
  frame,
  input,
  setup,
  type Setup,
  usdBranchFamily,
  wants,
} from "./scenarios-v4";
import { rebook, setHolding, withFrequency } from "./scenarios-v5";
import { type Branch, type Cond, type Op, type Side, compare, shown, traceSpec } from "./trace";

export const V6_FAMILIES = ["sellback", "edge", "alloc_near", "cap_edge", "downday"] as const;
export type V6Family = (typeof V6_FAMILIES)[number];
/** One round of the families: sell-backs and thresholds get the most rows. */
export const V6_CYCLE: readonly V6Family[] = ["sellback", "edge", "alloc_near", "sellback", "edge", "cap_edge", "sellback", "downday"];
/** Thesis frames per family. The last never appears in training. */
export const V6_FRAMES = 4;
export const V6_HELD_OUT_FRAME = V6_FRAMES - 1;

const cap = (t: string) => t[0]!.toUpperCase() + t.slice(1);
const opposite = (s: Side): Side => (s === "buy" ? "sell" : "buy");
const shuffle = <T>(r: Rng, xs: T[]): T[] => {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

/**
 * Day start away from the current value, always inside the drawdown limit (a breach never reaches
 * the model). down: the portfolio is below where the day started.
 */
export function shiftDayStart(r: Rng, st: Setup, down: boolean) {
  const v = portfolioValueUsd(st.balances, st.prices);
  const lim = st.levers.maxDailyDrawdownPct;
  const dd = down || r() < 0.6 ? between(r, 0.3, lim * 0.85) : -between(r, 0.3, 12);
  st.state.dayStartValueUsd = round(v / (1 - dd / 100));
}

// ---- sell-backs -----------------------------------------------------------------------------------

/** Sell-back sizes. Never the tick test's ($40 every 2 hours, $65 of SOL). */
export const SELLBACK_AMTS = [25, 30, 35, 45, 50, 60, 75, 80, 100, 120];
export const FEE_BPS = [5, 10, 15, 20, 25, 30, 40, 50];

/** What the asset is worth now, given the next trade is a sell-back of `amt` and the outcome wanted. */
export function sellHolding(r: Rng, amt: number, short: boolean): number {
  if (short) return round(amt * between(r, 0.4, 0.94));
  const x = r();
  // Mostly fee-shaved (within 5%: sell all), some exactly the size, some more.
  if (x < 0.8) return round(amt * (1 - pick(r, FEE_BPS) / 10_000) * (r() < 0.3 ? between(r, 0.962, 1) : 1));
  if (x < 0.9) return amt;
  return round(amt * between(r, 1.02, 5));
}

function sellback(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, SELLBACK_AMTS);
  const roundTrip = r() < 0.4;
  // HOLD: too soon / condition not met (most), or a sell-back that is too far short, or no USDC.
  const tight = !wantSwap && r() < 0.3;
  const st = setup(r, day, a, { holding: "none" });
  const floor = st.levers.reserveFloorUsdc;
  st.balances.USDC = Math.max(st.balances.USDC, round(floor + amt * between(r, 1.2, 25)));
  st.levers.maxTradeUsd = Math.max(st.levers.maxTradeUsd, amt);

  if (!roundTrip) {
    const h = pick(r, [3, 4, 5, 6, 8, 12]);
    const first: Side = r() < 0.75 ? "buy" : "sell";
    const other = opposite(first);
    // The next trade is mostly a sell-back. The last trade decides it: the next one reverses it.
    const next: Side = r() < 0.7 ? "sell" : "buy";
    const n = next === first && r() < 0.15 ? 0 : 1 + Math.floor(r() * 6);
    const sides: Side[] = [];
    for (let i = 0; i < n; i++) {
      const alt: Side = i % 2 === 0 ? first : other;
      sides.push(i === n - 1 ? opposite(next) : r() < 0.9 ? alt : opposite(alt));
    }
    if (next === "sell") setHolding(st, sellHolding(r, amt, tight));
    else {
      setHolding(st, n === 0 ? 0 : round(amt * between(r, 0, 3)));
      if (tight) st.balances.USDC = round(floor + between(r, 0, amt * 0.9));
    }
    rebook(r, st);
    if (n) addHistory(r, st, sides, amt, wantSwap || tight ? between(r, h, h * 4) : between(r, 0.1, h - 0.1));
    const br = (side: Side, is: (Side | "none")[]): Branch => ({ when: [{ k: "last", a, is }], side, a, size: { k: "usd", usd: amt }, ...(side === "sell" ? { allIfShort: true } : {}) });
    const verb = (s: Side) => (s === "buy" ? `buying $${amt} of ${a} with USDC` : `selling $${amt} of ${a} back to USDC`);
    const t =
      f === 0 ? `Alternate between ${verb(first)} and ${verb(other)}, starting with a ${first}. Wait at least ${h} hours between trades.`
      : f === 1 ? `Flip between ${a} buys and sells of $${amt} each, ${first} first, with ${h}+ hours between trades.`
      : f === 2 ? `Trade ${a} back and forth in $${amt} steps: a ${first}, then a ${other}, then a ${first} again, and so on. Never trade within ${h} hours of the last trade.`
      : `Keep switching sides on ${a}: each $${amt} trade undoes the one before it, the first one a ${first}, and at least ${h} hours pass between any two trades.`;
    return { thesis: t, spec: { branches: [br(first, [other, "none"]), br(other, [first])], also: [{ k: "gap", hours: h }], showAlloc: true }, st };
  }

  // Round trip: buy on one condition, sell the same amount back on another, gated on the last trade.
  const next: Side = r() < 0.7 ? "sell" : "buy";
  const n = next === "sell" ? 1 + 2 * Math.floor(r() * 3) : r() < 0.3 ? 0 : 2 + 2 * Math.floor(r() * 2);
  const sides: Side[] = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? "buy" : "sell"));
  if (next === "sell") setHolding(st, sellHolding(r, amt, tight));
  else {
    setHolding(st, 0);
    if (tight) st.balances.USDC = round(floor + between(r, 0, amt * 0.9));
  }
  rebook(r, st);
  if (n) addHistory(r, st, sides, amt, between(r, 1, 96));
  const buyKind = pick(r, ["fg", "px", "label"] as Kind[]);
  const sellKind = pick(r, ["fg", "px", "label", "pnl"] as Kind[]);
  // The next side's condition decides (met for a SWAP and a too-short hold). The other side's is
  // often met too: the last trade, not the market, says which side applies.
  const nextMet = wantSwap || tight;
  const otherMet = r() < 0.5;
  const cBuy = condOf(r, st, buyKind, "buy", next === "buy" ? nextMet : otherMet);
  const cSell = condOf(r, st, sellKind, "sell", next === "sell" ? nextMet : otherMet);
  if (!cBuy || !cSell) return null;
  const buyB: Branch = { when: [{ k: "last", a, is: ["sell", "none"] }, cBuy], side: "buy", a, size: { k: "usd", usd: amt } };
  const sellB: Branch = { when: [{ k: "last", a, is: ["buy"] }, cSell], side: "sell", a, size: { k: "usd", usd: amt }, allIfShort: true };
  const C1 = condPhrase(r, cBuy);
  const C2 = condPhrase(r, cSell);
  const t =
    f === 0 ? `Buy $${amt} of ${a} when ${C1}. After each buy, sell that $${amt} of ${a} back to USDC once ${C2}. Otherwise hold.`
    : f === 1 ? `Round trips on ${a}: if ${C1}, put $${amt} into it; once I have bought, give the $${amt} back to USDC when ${C2}.`
    : f === 2 ? `${cap(C1)}? Buy $${amt} of ${a}. Then wait for ${C2} to sell the $${amt} of ${a} back. One buy, one sell, repeat. Otherwise hold.`
    : `Enter ${a} with $${amt} when ${C1}, and exit that same $${amt} back to USDC when ${C2}; never two buys or two sells in a row.`;
  return { thesis: t, spec: { branches: [buyB, sellB], also: [], showAlloc: true }, st };
}

// ---- thresholds next to the index ----------------------------------------------------------------

/** Where alternative.me's classification changes: Extreme Fear < 25 ≤ Fear < 45 ≤ Neutral < 55 ≤ Greed < 75 ≤ Extreme Greed. */
const BOUNDS = [25, 45, 55, 75];
const nicePrice = (x: number) => (x >= 100 ? Math.round(x / 5) * 5 : x >= 10 ? Math.round(x) : round(x, 2));

function edge(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const side: Side = r() < 0.5 ? "buy" : "sell";
  const onPrice = r() < 0.25;
  const { w, tight } = wants(r, 1, wantSwap);
  const amt = pick(r, AMTS);
  const st = setup(r, day, a, { holding: side === "sell" ? "some" : "any", ...(tight ? (side === "buy" ? { tightBuy: amt } : { tightSell: amt }) : {}) });
  const ops: Op[] = side === "buy" ? ["<", "<", "<="] : [">", ">", ">="];
  const op = pick(r, ops);
  let c: Cond;
  if (!onPrice) {
    const x = day.fg;
    const near = [-3, -2, -1, 0, 1, 2, 3].map((d) => x + d);
    const bounds = BOUNDS.filter((b) => Math.abs(b - x) <= 5);
    // Keep thresholds on the side of 50 the mood words imply ("fearful", "greedy").
    const ok = (v: number) => v >= 5 && v <= 95 && (side === "buy" ? v <= 55 : v >= 45) && compare(x, op, v) === w[0];
    const nb = bounds.filter(ok);
    const all = [...new Set([...near, ...bounds])].filter(ok);
    if (!all.length) return null;
    c = { k: "cmp", m: { k: "fg" }, op, v: nb.length && r() < 0.4 ? pick(r, nb) : pick(r, all) };
  } else {
    const x = shown(input(st, "")).px(a);
    const cands = [0, 0, 0.003, -0.003, 0.006, -0.006, 0.01, -0.01, 0.015, -0.015].map((d) => (d === 0 ? x : nicePrice(x * (1 + d))));
    const okc = cands.filter((v) => v > 0 && compare(x, op, v) === w[0]);
    if (!okc.length) return null;
    c = { k: "cmp", m: { k: "px", a }, op, v: pick(r, okc) };
  }
  const b: Branch = { when: [c], side, a, size: { k: "usd", usd: amt } };
  const phrase = condPhrase(r, c);
  const act = actPhrase(r, b);
  // A mood word next to the number (eval-163: "gets greedy (index greater than 75)" read as the
  // classification "Greed"): the number is the rule, the word is colour.
  const mood = side === "buy" ? "fear" : "greed";
  const who = pick(r, ["the market", "sentiment", "everyone", "the mood"]);
  const feel = side === "buy" ? pick(r, ["turns fearful", "gets fearful", "is fearful", "panics"]) : pick(r, ["turns greedy", "gets greedy", "is greedy", "runs hot"]);
  const t = onPrice
    ? frame(r, f, [phrase], act)
    : f === 0 ? `When ${who} ${feel} (${phrase}), ${act}. Otherwise hold.`
    : f === 1 ? `${cap(act)} once ${who} ${feel}, meaning ${phrase}.`
    : f === 2 ? `${cap(mood)} rule: ${phrase}? Then ${act}. If not, hold.`
    : `${side === "buy" ? "Buy the panic" : "Sell the euphoria"}, but only past my line: ${act} once ${phrase}; anything short of that is a hold.`;
  return { thesis: t, spec: { branches: [b], also: [], showAlloc: true }, st };
}

// ---- just under or over the allocation cap -------------------------------------------------------

function allocNear(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, AMTS);
  const kind = pick(r, ["fg", "px", "label"] as Kind[]);
  // HOLD: mostly the cap (the thesis is met), else the condition.
  const capBlocks = !wantSwap && r() < 0.6;
  const st = setup(r, day, a, { holding: "any" });
  const L = st.levers;
  L.maxTradeUsd = Math.max(L.maxTradeUsd, amt);
  st.balances.USDC = Math.max(st.balances.USDC, round(L.reserveFloorUsdc + amt * between(r, 1.5, 20)));
  const capPct = pick(r, [10, 15, 20, 25, 30, 35, 40, 50, 60]);
  L.maxAllocationPct = { ...L.maxAllocationPct, [a]: capPct };
  const others = COINS.filter((c) => c !== a).reduce((t, c) => t + st.balances[c] * st.prices[c], 0);
  const U = st.balances.USDC + others;
  const frac = capPct / 100;
  // room = frac × (U + H) − H, so H = (frac × U − room) / (1 − frac). Room within a third of the trade.
  const room = capBlocks ? amt - between(r, 0.5, amt * 0.35) : amt + between(r, 0.5, amt * 0.35);
  const H = (frac * U - room) / (1 - frac);
  if (H < 0) return null;
  setHolding(st, round(H));
  rebook(r, st);
  const c = condOf(r, st, kind, "buy", wantSwap || capBlocks);
  if (!c) return null;
  const b: Branch = { when: [c], side: "buy", a, size: { k: "usd", usd: amt } };
  return { thesis: frame(r, f, [condPhrase(r, c)], actPhrase(r, b)), spec: { branches: [b], also: [], showAlloc: true }, st };
}

// ---- per-side caps at the edge -------------------------------------------------------------------

function capEdge(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const side: Side = r() < 0.5 ? "buy" : "sell";
  const kind = pick(r, ["fg", "px", "chg"] as Kind[]);
  const amt = pick(r, AMTS);
  const k = 1 + Math.floor(r() * 6);
  // Never the tick test's sell cap (Fear & Greed over 70, at most 2 sells).
  if (side === "sell" && k === 2 && kind === "fg") return null;
  // HOLD: mostly the cap exactly reached with the condition met.
  const capHit = !wantSwap && r() < 0.7;
  const st = setup(r, day, a, { holding: side === "sell" ? "some" : "any" });
  const done = capHit ? k : k - 1;
  const sides = shuffle(r, [...Array<Side>(done).fill(side), ...Array<Side>(Math.floor(r() * 4)).fill(opposite(side))]);
  addHistory(r, st, sides, amt, between(r, 1, 72));
  const c = condOf(r, st, kind, side, wantSwap || capHit);
  if (!c) return null;
  const b: Branch = { when: [c], side, a, size: { k: "usd", usd: amt } };
  return {
    thesis: frame(r, f, [condPhrase(r, c)], actPhrase(r, b), [capSentence(r, side, k)]),
    spec: { branches: [b], also: [{ k: "count", side, a, max: k }], showAlloc: true },
    st,
  };
}

// ---- generation ---------------------------------------------------------------------------------

function build(r: Rng, family: V6Family, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  switch (family) {
    case "sellback":
      return sellback(r, day, f, wantSwap);
    case "edge":
      return edge(r, day, f, wantSwap);
    case "alloc_near":
      return allocNear(r, day, f, wantSwap);
    case "cap_edge":
      return capEdge(r, day, f, wantSwap);
    case "downday": {
      const b = usdBranchFamily(r, day, f, wantSwap, r() < 0.75 ? 1 : 2, () => ["fg", "px", "chg", "label"], false);
      if (b) b.spec.showAlloc = true;
      return b;
    }
  }
}

/**
 * v7's fix, opted into for v6's training rows only: a sell-back writes "(all of it if ...)" only when
 * the holding is under the size. It changes no rng call and no gold, so the same rows come out with
 * that text alone changed, and eval-v4 (written without it) keeps its bytes.
 */
export interface V6Opts {
  allIfShortWhenShort?: boolean;
}

/** One v6 scenario, or null when this day and draw can't give the wanted outcome. */
export function makeV6(r: Rng, family: V6Family, day: MarketDay, f: number, wantSwap: boolean, freqShare: number, opts: V6Opts = {}): Omit<Scenario, "id" | "split"> | null {
  const freq = r() < (family === "alloc_near" ? 0.5 : freqShare);
  const block = freq && !wantSwap && r() < 0.15;
  const b = build(r, family, day, f, wantSwap || block);
  if (!b) return null;
  if (freq && !withFrequency(r, b.st, b.spec, block)) return null;
  if (family === "downday" || r() < 0.6) shiftDayStart(r, b.st, family === "downday");
  if (opts.allIfShortWhenShort) b.spec.allIfShortWhenShort = true;
  const p = input(b.st, b.thesis);
  const t = traceSpec(b.spec, p);
  if (t.bad || (t.gold.action === "SWAP") !== wantSwap) return null;
  return {
    family, phrasing: f, date: day.date, asset: b.st.a, input: p, gold: t.gold, acceptAlt: t.acceptAlt,
    ...(t.pair ? { pair: t.pair } : {}), ...(b.tol ? { tol: b.tol } : {}), trace: t.trace,
  };
}

/** `count` v6 scenarios over V6_CYCLE, about `swapShare` SWAP and `freqShare` with the frequency fields. Frames in `frames` only. */
export function generateV6(r: Rng, days: MarketDay[], count: number, frames: readonly number[], swapShare = 0.45, freqShare = 0.78, opts: V6Opts = {}): Omit<Scenario, "id" | "split">[] {
  if (!days.length) throw new Error("no market days in range");
  const out: Omit<Scenario, "id" | "split">[] = [];
  for (let i = 0; i < count; i++) {
    const family = V6_CYCLE[i % V6_CYCLE.length]!;
    const wantSwap = r() < swapShare;
    for (let attempt = 0; attempt < 400; attempt++) {
      const s = makeV6(r, family, pick(r, days), pick(r, frames), attempt < 300 ? wantSwap : !wantSwap, freqShare, opts);
      if (s) {
        out.push(s);
        break;
      }
    }
  }
  return out;
}
