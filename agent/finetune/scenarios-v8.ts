// v8 scenarios: what v7 got wrong, on real historical market days. v8 resumes v6-1000, so these
// teach only what is still missing:
//
// - Sell-backs of a fee-shaved holding in the plain alternation wording (v7's first_buy looped on
//   "$54.92 against a $55 sell"). The sell-all clause is written on every sell-back rule, as v6
//   wrote it, and its check line whenever the holding is under the size. Sizes are spread wide
//   (never $55), so "N × 0.95" is a multiplication, not a memorised number.
// - Exceptions that block a trade ("except when", "but not if", "skip it if", "as long as X is not
//   above"), each checked as its negation: "3100 > 3000 is true → blocked → not met". Never worded
//   "unless": the tick test's `unless` shape stays held out.
// - Alternation read by side, not by rule position: buy-first and sell-first 50/50, and the rule
//   order often reversed, so "rule (1)" is as often the sell as the buy.
// - The first trade (no trades yet, or one done) rebuilt at 50/50 buy-first and sell-first.
//
// Own seed (build.ts --v8-seed), so the earlier scenario files keep their bytes. Tick-test theses
// and numbers stay out (tickClashV8 and the tests). Public market data only.
import type { Coin, Branch, Cond, Metric, Op, Side } from "./trace";
import { traceSpec } from "./trace";
import { type MarketDay, type Rng, type Scenario, between, pick, round } from "./scenarios";
import { AMTS, type Built, COINS, type Kind, actPhrase, addHistory, cmp, condOf, condPhrase, input, setup } from "./scenarios-v4";
import { rebook, setHolding, withFrequency } from "./scenarios-v5";
import { shiftDayStart } from "./scenarios-v6";
import { altBranches, altThesis, cap, feeShaved, opposite, roundTripThesis } from "./scenarios-v7";

export const V8_FAMILIES = ["sellback_short", "except", "alt_side", "first_trade"] as const;
export type V8Family = (typeof V8_FAMILIES)[number];
export const V8_CYCLE: readonly V8Family[] = V8_FAMILIES;
/** Thesis frames per family. The last never appears in training. */
export const V8_FRAMES = 4;
export const V8_HELD_OUT_FRAME = V8_FRAMES - 1;

/** Sell-back and alternation sizes, spread wide. Never 55 (the first_buy tick's). */
export const SELL_AMTS = [15, 20, 22, 28, 32, 38, 42, 48, 52, 58, 62, 68, 72, 78, 85, 90, 95, 110, 130, 150];

/** Every tick-test thesis's amount on its asset, v8's new shapes included. */
const V8_TICK_PAIRS: [number, Coin][] = [
  [50, "SOL"], [100, "ETH"], [40, "NEAR"], [50, "ETH"], [30, "SOL"], [60, "ETH"], [70, "NEAR"], [45, "ETH"], [55, "SOL"], [25, "NEAR"],
  [65, "SOL"], [35, "ETH"], [70, "SOL"], [55, "ETH"], [45, "SOL"], [50, "NEAR"], [80, "ETH"], [85, "SOL"], [60, "NEAR"], [75, "ETH"],
];

/**
 * The tick test kept out: every tick thesis's amount on its asset, the alternate tick's $40 every
 * 2 hours, the exception thresholds of the `unless` and `hold_off` ticks, and the held-out
 * wordings: v7's (a range "between N and M", "window", "take turns", "opening", "have passed
 * since", "unless", a cap per day, holding-gated rules), v8's shapes' ("rotate", "see-saw", "hold
 * off") and eval-163's. Unlike v7's filter, "Alternate between buying ..." passes: it is v3's
 * alternation wording (v7's filter dropped every such row), and only a range says "between N and M".
 */
export function tickClashV8(t: string, a: string): boolean {
  if (V8_TICK_PAIRS.some(([n, c]) => c === a && new RegExp(`\\$${n}\\b`).test(t))) return true;
  if (/\$40\b/.test(t) && /\b2 hours/.test(t)) return true;
  if (/\$3,?000\b/.test(t) || /\$2\.20?\b/.test(t)) return true;
  if (/between \$?\d/i.test(t)) return true;
  return /window|take turns|opening|have passed since|\bunless\b|per day|a day\b|today|\b(hold|own) (no|none|any)\b|when I hold|if I hold|rotate|see-saw|hold off|crowd gets greedy|index greater than|Never make two/i.test(t);
}

// ---- theses ---------------------------------------------------------------------------------------

/** Alternation: v7's training wordings (frames 0-2), and a v8 wording held out of training (3). */
function altThesisV8(f: number, a: Coin, amt: number, h: number, first: Side): string {
  if (f < 3) return altThesis(f, a, amt, h, first);
  return `Go back and forth on ${a}, $${amt} per trade: first a ${first}, then the opposite side, over and over, at least ${h} hours apart.`;
}

/** Round trips: v6's training wordings (frames 0-2), and a v8 wording held out of training (3). */
function roundTripThesisV8(r: Rng, f: number, a: Coin, amt: number, cBuy: Cond, cSell: Cond): string {
  if (f < 3) return roundTripThesis(r, f, a, amt, cBuy, cSell);
  return `Each time ${condPhrase(r, cBuy)}, buy $${amt} of ${a}; later, when ${condPhrase(r, cSell)}, sell those $${amt} again. Hold the rest of the time.`;
}

/** Alternation branches, the rule order reversed on request (the branch after a buy first). */
const altSpecBranches = (a: Coin, amt: number, first: Side, reversed: boolean): Branch[] => {
  const bs = altBranches(a, amt, first);
  return reversed ? [bs[1]!, bs[0]!] : bs;
};

/** n trades alternating from `first`. */
const alternating = (first: Side, n: number): Side[] => Array.from({ length: n }, (_, i) => (i % 2 === 0 ? first : opposite(first)));

/** Enough spendable USDC and a max trade that fits the size, so only the thesis and the holding decide. */
function roomy(r: Rng, st: ReturnType<typeof setup>, amt: number) {
  st.balances.USDC = Math.max(st.balances.USDC, round(st.levers.reserveFloorUsdc + amt * between(r, 1.2, 25)));
  st.levers.maxTradeUsd = Math.max(st.levers.maxTradeUsd, amt);
}

// ---- sell-backs of a fee-shaved holding -----------------------------------------------------------

function sellbackShort(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, SELL_AMTS);
  const st = setup(r, day, a, { holding: "none" });
  roomy(r, st, amt);
  // SWAP: mostly fee-shaved (sold whole), else the size or more (sold exactly). HOLD: under 95% of
  // the size, or too soon / the sell condition unmet.
  const why = wantSwap ? "swap" : r() < 0.7 ? "short" : "wait";
  const held = why === "short"
    ? round(amt * (r() < 0.5 ? between(r, 0.9, 0.948) : between(r, 0.6, 0.9)))
    : r() < 0.75 ? feeShaved(r, amt) : round(amt * between(r, 1, 3));
  setHolding(st, held);
  rebook(r, st);

  if (r() < 0.65) {
    // Alternation whose last trade was a buy. Buy-first: an odd count (often just the first buy);
    // sell-first: an even count.
    const h = pick(r, [2, 3, 4, 5, 6, 8, 12]);
    const first: Side = r() < 0.6 ? "buy" : "sell";
    const n = first === "buy" ? (r() < 0.45 ? 1 : pick(r, [3, 5])) : pick(r, [2, 4, 6]);
    addHistory(r, st, alternating(first, n), amt, why === "wait" ? between(r, 0.05, h - 0.05) : between(r, h, h * 4));
    return { thesis: altThesisV8(f, a, amt, h, first), spec: { branches: altSpecBranches(a, amt, first, r() < 0.4), also: [{ k: "gap", hours: h }], showAlloc: true }, st };
  }

  // Round trip whose last trade was a buy: the sell condition decides.
  addHistory(r, st, alternating("buy", pick(r, [1, 1, 3, 5])), amt, between(r, 1, 96));
  const cBuy = condOf(r, st, pick(r, ["fg", "px", "label"] as Kind[]), "buy", r() < 0.5);
  const cSell = condOf(r, st, pick(r, ["fg", "px", "label", "pnl"] as Kind[]), "sell", why !== "wait");
  if (!cBuy || !cSell) return null;
  const buyB: Branch = { when: [{ k: "last", a, is: ["sell", "none"] }, cBuy], side: "buy", a, size: { k: "usd", usd: amt } };
  const sellB: Branch = { when: [{ k: "last", a, is: ["buy"] }, cSell], side: "sell", a, size: { k: "usd", usd: amt }, allIfShort: true };
  return { thesis: roundTripThesisV8(r, f, a, amt, cBuy, cSell), spec: { branches: [buyB, sellB], also: [], showAlloc: true }, st };
}

// ---- exceptions -----------------------------------------------------------------------------------

const DIR: Partial<Record<Op, string>> = { "<": "below", ">": "above" };

/** "ETH is not above $3100": the negation of a strict comparison, for "as long as ...". */
function notPhrase(c: Extract<Cond, { k: "cmp" }>): string | null {
  const d = DIR[c.op];
  if (!d) return null;
  const m = c.m;
  if (m.k === "fg") return `Fear & Greed is not ${d} ${c.v}`;
  if (m.k === "px") return `${m.a} is not ${d} $${c.v}`;
  if (m.k === "alloc") return `${m.a} is not ${d} ${c.v}% of my portfolio`;
  return null;
}

function exceptFamily(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const side: Side = r() < 0.6 ? "buy" : "sell";
  const amt = pick(r, AMTS);
  // SWAP: the condition holds and the exception doesn't. HOLD: mostly the exception fires (the
  // condition holds), else the condition fails, or the limits stop a trade the thesis allows.
  const mode = wantSwap ? "swap" : pick(r, ["fires", "fires", "fires", "base", "both", "tight"] as const);
  const baseWant = mode === "swap" || mode === "fires" || mode === "tight";
  const excWant = mode === "fires" || mode === "both";
  const tight = mode === "tight";
  const st = setup(r, day, a, {
    holding: side === "sell" ? "some" : "any",
    ...(tight ? (side === "buy" ? { tightBuy: amt } : { tightSell: amt }) : {}),
  });
  const baseKind = pick(r, ["fg", "fg", "px", "label", "chg"] as Kind[]);
  const base = condOf(r, st, baseKind, side, baseWant);
  if (!base) return null;
  // The exception: the asset's own price most, then the index, the allocation, another asset's price.
  const other = pick(r, COINS.filter((c) => c !== a));
  const u = r();
  let m: Metric = u < 0.4 ? { k: "px", a } : u < 0.62 ? { k: "fg" } : u < 0.8 ? { k: "alloc", a } : { k: "px", a: other };
  if (m.k === "fg" && (baseKind === "fg" || baseKind === "label")) m = { k: "px", a };
  if (m.k === "alloc" && st.balances[a] <= 0) m = { k: "px", a };
  const ops: Op[] = m.k === "fg" ? [">", "<"]
    : m.k === "alloc" ? (side === "buy" ? [">", ">="] : ["<", "<="])
    : side === "buy" ? [">", ">", ">=", "<"] : ["<", "<", "<=", ">"];
  const exc = cmp(r, st, m, ops, excWant);
  if (!exc || exc.k !== "cmp") return null;
  if (m.k === "px" && m.a !== a && !st.levers.allowedAssets.includes(m.a)) st.levers.allowedAssets = [...st.levers.allowedAssets, m.a];

  const b: Branch = { when: [base, { k: "except", c: exc }], side, a, size: { k: "usd", usd: amt } };
  const C = condPhrase(r, base);
  const P = condPhrase(r, exc);
  const act = actPhrase(r, b);
  let thesis: string;
  if (f === 3) thesis = `${cap(act)} each time ${C}. The one exception: when ${P}, hold instead.`;
  else {
    const np = notPhrase(exc);
    const forms = [`, except when ${P}`, `, but not if ${P}`, `, except if ${P}`, "skip", ...(np ? [`, as long as ${np}`, `, as long as ${np}`] : [])];
    const form = pick(r, forms);
    const inl = form === "skip" ? "" : form;
    const skip = form === "skip" ? ` ${pick(r, ["Skip it if", "Skip the trade if", "Don't trade if"])} ${P}.` : "";
    thesis = f === 0 ? `${cap(act)} when ${C}${inl}.${skip} Otherwise hold.`
      : f === 1 ? `If ${C}, ${act}${inl}.${skip}${pick(r, ["", " Hold otherwise."])}`
      : `Whenever ${C}, ${act}${inl}.${skip} Otherwise hold.`;
  }
  return { thesis, spec: { branches: [b], also: [], showAlloc: true }, st };
}

// ---- alternation by side -------------------------------------------------------------------------

function altSide(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, SELL_AMTS);
  const h = pick(r, [2, 3, 4, 5, 6, 8, 12]);
  const st = setup(r, day, a, { holding: "none" });
  roomy(r, st, amt);
  const first: Side = r() < 0.5 ? "buy" : "sell";
  const sides = alternating(first, 1 + Math.floor(r() * 6));
  const next = opposite(sides.at(-1)!);
  // HOLD: mostly too soon, else the holding or the USDC can't cover the trade.
  const why = wantSwap ? "swap" : r() < 0.8 ? "wait" : "tight";
  if (next === "sell") setHolding(st, why === "tight" ? round(amt * between(r, 0.3, 0.9)) : r() < 0.4 ? feeShaved(r, amt) : round(amt * between(r, 1, 5)));
  else {
    setHolding(st, round(amt * between(r, 0, 3)));
    if (why === "tight") st.balances.USDC = round(st.levers.reserveFloorUsdc + between(r, 0, amt * 0.9));
  }
  rebook(r, st);
  addHistory(r, st, sides, amt, why === "wait" ? between(r, 0.05, h - 0.05) : between(r, h, h * 4));
  return { thesis: altThesisV8(f, a, amt, h, first), spec: { branches: altSpecBranches(a, amt, first, r() < 0.5), also: [{ k: "gap", hours: h }], showAlloc: true }, st };
}

// ---- the first trade ------------------------------------------------------------------------------

function firstTrade(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, SELL_AMTS);
  const st = setup(r, day, a, { holding: "none" });
  roomy(r, st, amt);
  const floor = st.levers.reserveFloorUsdc;
  // n = 0: nothing traded yet, the first trade applies. n = 1: the first trade is done, its reverse is next.
  const n = r() < 0.6 ? 0 : 1;

  if (r() < 0.75) {
    const h = pick(r, [3, 4, 5, 6, 8, 12]);
    const first: Side = r() < 0.5 ? "buy" : "sell";
    const next = n === 0 ? first : opposite(first);
    // HOLD with no trades yet can only be the limits; after one trade, mostly too soon.
    const tight = !wantSwap && (n === 0 || r() < 0.3);
    if (next === "sell") {
      // A sell-first strategy sells from what it already holds; a sell-back sells its own buy.
      const sellBack = first === "buy";
      setHolding(st, tight ? round(amt * between(r, 0.3, 0.93)) : sellBack && r() < 0.6 ? feeShaved(r, amt) : round(amt * between(r, 1, 5)));
    } else {
      // A fresh strategy that starts with a buy holds none of the asset; one that sold first holds the rest.
      setHolding(st, n === 0 ? 0 : round(amt * between(r, 0.5, 4)));
      if (tight) st.balances.USDC = round(floor + between(r, 0, amt * 0.9));
    }
    rebook(r, st);
    if (n) addHistory(r, st, [first], amt, wantSwap || tight ? between(r, h, h * 4) : between(r, 0.1, h - 0.1));
    return { thesis: altThesisV8(f, a, amt, h, first), spec: { branches: altSpecBranches(a, amt, first, r() < 0.4), also: [{ k: "gap", hours: h }], showAlloc: true }, st };
  }

  // Round trip: no trades yet, so the buy side applies; after one buy, the sell-back.
  const next: Side = n === 0 ? "buy" : "sell";
  const tight = !wantSwap && r() < 0.3;
  if (next === "sell") setHolding(st, tight ? round(amt * between(r, 0.3, 0.93)) : r() < 0.6 ? feeShaved(r, amt) : round(amt * between(r, 1, 4)));
  else {
    setHolding(st, 0);
    if (tight) st.balances.USDC = round(floor + between(r, 0, amt * 0.9));
  }
  rebook(r, st);
  if (n) addHistory(r, st, ["buy"], amt, between(r, 1, 96));
  const nextMet = wantSwap || tight;
  const cBuy = condOf(r, st, pick(r, ["fg", "px", "label"] as Kind[]), "buy", next === "buy" ? nextMet : r() < 0.5);
  const cSell = condOf(r, st, pick(r, ["fg", "px", "label", "pnl"] as Kind[]), "sell", next === "sell" ? nextMet : r() < 0.5);
  if (!cBuy || !cSell) return null;
  const buyB: Branch = { when: [{ k: "last", a, is: ["sell", "none"] }, cBuy], side: "buy", a, size: { k: "usd", usd: amt } };
  const sellB: Branch = { when: [{ k: "last", a, is: ["buy"] }, cSell], side: "sell", a, size: { k: "usd", usd: amt }, allIfShort: true };
  return { thesis: roundTripThesisV8(r, f, a, amt, cBuy, cSell), spec: { branches: [buyB, sellB], also: [], showAlloc: true }, st };
}

// ---- generation ---------------------------------------------------------------------------------

function build(r: Rng, family: V8Family, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  switch (family) {
    case "sellback_short":
      return sellbackShort(r, day, f, wantSwap);
    case "except":
      return exceptFamily(r, day, f, wantSwap);
    case "alt_side":
      return altSide(r, day, f, wantSwap);
    case "first_trade":
      return firstTrade(r, day, f, wantSwap);
  }
}

/** One v8 scenario, or null when this day and draw can't give the wanted outcome. The sell-all clause is on every sell-back rule. */
export function makeV8(r: Rng, family: V8Family, day: MarketDay, f: number, wantSwap: boolean, freqShare: number): Omit<Scenario, "id" | "split"> | null {
  const freq = r() < freqShare;
  const block = freq && !wantSwap && r() < 0.15;
  const b = build(r, family, day, f, wantSwap || block);
  if (!b || tickClashV8(b.thesis, b.st.a)) return null;
  if (freq && !withFrequency(r, b.st, b.spec, block)) return null;
  if (r() < 0.4) shiftDayStart(r, b.st, true);
  else if (r() < 0.3) shiftDayStart(r, b.st, false);
  const p = input(b.st, b.thesis);
  const t = traceSpec(b.spec, p);
  if (t.bad || (t.gold.action === "SWAP") !== wantSwap) return null;
  // Never quote an allocation over 100% (a guardrail message the model copied in v6).
  if ([...t.trace.matchAll(/would be ([\d.]+)% of the portfolio/g)].some((m) => Number(m[1]) > 100)) return null;
  return {
    family, phrasing: f, date: day.date, asset: b.st.a, input: p, gold: t.gold, acceptAlt: t.acceptAlt,
    ...(t.pair ? { pair: t.pair } : {}), ...(b.tol ? { tol: b.tol } : {}), trace: t.trace,
  };
}

/** `count` v8 scenarios over V8_CYCLE, about `swapShare` SWAP and `freqShare` with the frequency fields. Frames in `frames` only. */
export function generateV8(r: Rng, days: MarketDay[], count: number, frames: readonly number[], swapShare = 0.5, freqShare = 0.78): Omit<Scenario, "id" | "split">[] {
  if (!days.length) throw new Error("no market days in range");
  const out: Omit<Scenario, "id" | "split">[] = [];
  for (let i = 0; i < count; i++) {
    const family = V8_CYCLE[i % V8_CYCLE.length]!;
    const wantSwap = r() < swapShare;
    for (let attempt = 0; attempt < 400; attempt++) {
      const s = makeV8(r, family, pick(r, days), pick(r, frames), attempt < 300 ? wantSwap : !wantSwap, freqShare);
      if (s) {
        out.push(s);
        break;
      }
    }
  }
  return out;
}
