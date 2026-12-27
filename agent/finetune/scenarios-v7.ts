// v7 scenarios: what v6-1000 still got wrong, on real historical market days.
//
// - The first trade. Alternation and sell-backs with no trades yet (the first trade, a buy or a
//   sell), or one trade (its reverse is next). v6-1000 wrote "no position, so no trade rule applies"
//   and held instead of making the first buy.
// - Sell-backs from a holding well above the size: sell exactly the size. v6's rule text carried
//   "(all of it if the holding is under $N but within 5%)" on every sell-back, and the model sold
//   whole holdings that covered the size. From v7 that clause is written only when it applies
//   (Spec.allIfShortWhenShort, set on every v7 row and on v6's training rows).
// - Spacing under an hour: the last trade minutes ago, so "N seconds ago = 0 hours" is read right,
//   next to rows an hour or two past the gap.
// - Ranges on one value (Fear & Greed, a price, an allocation), both ends included: inside, on each
//   end, and just outside each side, each bound checked on its own. Never worded "between N and
//   M": the tick test's fg_range says that, and it stays held out.
// - Buys under a tight allocation cap (5-20%) after earlier buys, in the tick loop's prompt form
//   (autopilot, two allowed assets, often a down day), the room always written out.
//
// Own seed (build.ts --v7-seed), so the earlier scenario files keep their bytes. Tick-test theses
// and numbers stay out (tickClash and the tests). Public market data only.
import { type Coin, type Branch, type Cond, type Metric, type Side, compare, metricValue, shown, traceSpec } from "./trace";
import { type MarketDay, type Rng, type Scenario, between, pick, round } from "./scenarios";
import { AMTS, type Built, COINS, type Kind, actPhrase, addHistory, condOf, condPhrase, frame, input, setup, wants } from "./scenarios-v4";
import { rebook, setHolding, withFrequency } from "./scenarios-v5";
import { FEE_BPS, shiftDayStart } from "./scenarios-v6";

export const V7_FAMILIES = ["first_trade", "sellback_big", "spacing_min", "range", "cap_tight"] as const;
export type V7Family = (typeof V7_FAMILIES)[number];
/** One round of the families: the first trade and ranges get the most rows (600 : 400 : 400 : 600 : 400). */
export const V7_CYCLE: readonly V7Family[] = [
  "first_trade", "range", "sellback_big", "spacing_min", "first_trade", "range", "cap_tight", "first_trade", "range", "sellback_big", "spacing_min", "cap_tight",
];
/** Thesis frames per family. The last never appears in training. */
export const V7_FRAMES = 4;
export const V7_HELD_OUT_FRAME = V7_FRAMES - 1;

export const cap = (t: string) => t[0]!.toUpperCase() + t.slice(1);
export const opposite = (s: Side): Side => (s === "buy" ? "sell" : "buy");
const nicePrice = (x: number) => (x >= 100 ? Math.round(x / 5) * 5 : x >= 10 ? Math.round(x) : round(x, 2));

/** Alternation and sell-back sizes. The tick test's pairs are filtered out by tickClash. */
const ALT_AMTS = [25, 30, 45, 50, 60, 75, 100, 120];

/**
 * The tick test's theses and numbers, kept out of v7: every scenario's amount on its asset, the
 * alternate tick's $40 every 2 hours, and the held-out wordings (fg_range's "between", the v7
 * shapes' "window", "take turns", "opening trade", "have passed since").
 */
export const TICK_PAIRS: [number, Coin][] = [[65, "SOL"], [70, "SOL"], [35, "ETH"], [55, "ETH"], [45, "SOL"], [50, "NEAR"], [80, "ETH"]];
export function tickClash(t: string, a: string): boolean {
  if (TICK_PAIRS.some(([n, c]) => c === a && new RegExp(`\\$${n}\\b`).test(t))) return true;
  if (/\$40\b/.test(t) && /\b2 hours/.test(t)) return true;
  return /between|window|take turns|opening|have passed since|\bunless\b|per day|a day\b|today|\b(hold|own) (no|none|any)\b|when I hold|if I hold/i.test(t);
}

/** Alternation in the v5/v6 training wording (frames 0-2) and a v7 wording held out of training (3). */
export function altThesis(f: number, a: Coin, amt: number, h: number, first: Side): string {
  const other = opposite(first);
  const verb = (s: Side) => (s === "buy" ? `buying $${amt} of ${a} with USDC` : `selling $${amt} of ${a} back to USDC`);
  return f === 0 ? `Alternate between ${verb(first)} and ${verb(other)}, starting with a ${first}. Wait at least ${h} hours between trades.`
    : f === 1 ? `Flip between ${a} buys and sells of $${amt} each, ${first} first, with ${h}+ hours between trades.`
    : f === 2 ? `Trade ${a} back and forth in $${amt} steps: a ${first}, then a ${other}, then a ${first} again, and so on. Never trade within ${h} hours of the last trade.`
    : `Swap sides on every ${a} trade, $${amt} at a time, beginning with a ${first}; ${h} hours minimum between trades.`;
}

/** Round trips: v6's training wording (frames 0-2) and a v7 wording held out of training (3). */
export function roundTripThesis(r: Rng, f: number, a: Coin, amt: number, cBuy: Cond, cSell: Cond): string {
  const C1 = condPhrase(r, cBuy);
  const C2 = condPhrase(r, cSell);
  return f === 0 ? `Buy $${amt} of ${a} when ${C1}. After each buy, sell that $${amt} of ${a} back to USDC once ${C2}. Otherwise hold.`
    : f === 1 ? `Round trips on ${a}: if ${C1}, put $${amt} into it; once I have bought, give the $${amt} back to USDC when ${C2}.`
    : f === 2 ? `${cap(C1)}? Buy $${amt} of ${a}. Then wait for ${C2} to sell the $${amt} of ${a} back. One buy, one sell, repeat. Otherwise hold.`
    : `Go into ${a} for $${amt} once ${C1}; after that buy, come back out with the same $${amt} once ${C2}. Buys and sells always follow each other.`;
}

export const altBranches = (a: Coin, amt: number, first: Side): Branch[] => {
  const other = opposite(first);
  const br = (side: Side, is: (Side | "none")[]): Branch => ({ when: [{ k: "last", a, is }], side, a, size: { k: "usd", usd: amt }, ...(side === "sell" ? { allIfShort: true } : {}) });
  return [br(first, [other, "none"]), br(other, [first])];
};

/** A fee-shaved holding after a buy of `amt`: within 5% (sold whole). */
export const feeShaved = (r: Rng, amt: number) => round(amt * (1 - pick(r, FEE_BPS) / 10_000) * (r() < 0.3 ? between(r, 0.962, 1) : 1));

// ---- the first trade --------------------------------------------------------------------------

function firstTrade(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, ALT_AMTS);
  const st = setup(r, day, a, { holding: "none" });
  const floor = st.levers.reserveFloorUsdc;
  st.balances.USDC = Math.max(st.balances.USDC, round(floor + amt * between(r, 1.2, 25)));
  st.levers.maxTradeUsd = Math.max(st.levers.maxTradeUsd, amt);
  // n = 0: nothing traded yet, the first trade applies. n = 1: the first trade is done, its reverse is next.
  const n = r() < 0.6 ? 0 : 1;

  if (r() < 0.75) {
    const h = pick(r, [3, 4, 5, 6, 8, 12]);
    const first: Side = r() < 0.7 ? "buy" : "sell";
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
    return { thesis: altThesis(f, a, amt, h, first), spec: { branches: altBranches(a, amt, first), also: [{ k: "gap", hours: h }], showAlloc: true }, st };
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
  return { thesis: roundTripThesis(r, f, a, amt, cBuy, cSell), spec: { branches: [buyB, sellB], also: [], showAlloc: true }, st };
}

// ---- sell-backs from a holding well above the size ---------------------------------------------

function sellbackBig(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, ALT_AMTS);
  const st = setup(r, day, a, { holding: "none" });
  st.balances.USDC = Math.max(st.balances.USDC, round(st.levers.reserveFloorUsdc + amt * between(r, 1.2, 25)));
  st.levers.maxTradeUsd = Math.max(st.levers.maxTradeUsd, amt);
  // Mostly well above the size (sell exactly the size), some just above it.
  setHolding(st, round(amt * (r() < 0.85 ? between(r, 1.25, 5) : between(r, 1, 1.25))));
  rebook(r, st);

  if (r() < 0.6) {
    // Alternation whose last trade was a buy: the sell is next.
    const h = pick(r, [3, 4, 5, 6, 8, 12]);
    const first: Side = r() < 0.75 ? "buy" : "sell";
    const n = 1 + Math.floor(r() * 6);
    const sides: Side[] = Array.from({ length: n }, (_, i) => (i % 2 === (n - 1) % 2 ? "buy" : "sell"));
    addHistory(r, st, sides, amt, wantSwap ? between(r, h, h * 4) : between(r, 0.1, h - 0.1));
    return { thesis: altThesis(f, a, amt, h, first), spec: { branches: altBranches(a, amt, first), also: [{ k: "gap", hours: h }], showAlloc: true }, st };
  }

  // Round trip whose last trade was a buy: the sell condition decides.
  const n = 1 + 2 * Math.floor(r() * 3);
  addHistory(r, st, Array.from({ length: n }, (_, i) => (i % 2 === 0 ? "buy" : "sell")), amt, between(r, 1, 96));
  const cBuy = condOf(r, st, pick(r, ["fg", "px", "label"] as Kind[]), "buy", r() < 0.5);
  const cSell = condOf(r, st, pick(r, ["fg", "px", "label", "pnl"] as Kind[]), "sell", wantSwap);
  if (!cBuy || !cSell) return null;
  const buyB: Branch = { when: [{ k: "last", a, is: ["sell", "none"] }, cBuy], side: "buy", a, size: { k: "usd", usd: amt } };
  const sellB: Branch = { when: [{ k: "last", a, is: ["buy"] }, cSell], side: "sell", a, size: { k: "usd", usd: amt }, allIfShort: true };
  return { thesis: roundTripThesis(r, f, a, amt, cBuy, cSell), spec: { branches: [buyB, sellB], also: [], showAlloc: true }, st };
}

// ---- spacing under an hour ---------------------------------------------------------------------

function spacingMin(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, ALT_AMTS);
  const h = pick(r, [2, 3, 4, 6, 8]);
  // When the last trade was: a SWAP is past the gap (mostly just past it); a HOLD is mostly minutes
  // ago (under an hour), else an hour or more but still short of the gap.
  const condFails = !wantSwap && r() < 0.12;
  const agoH = wantSwap || condFails ? (r() < 0.7 ? between(r, h, h + 2) : between(r, h, h * 4)) : r() < 0.65 ? between(r, 0.03, 0.98) : between(r, 1, h - 0.02);
  const st = setup(r, day, a, { holding: "none" });
  st.balances.USDC = Math.max(st.balances.USDC, round(st.levers.reserveFloorUsdc + amt * between(r, 1.2, 25)));
  st.levers.maxTradeUsd = Math.max(st.levers.maxTradeUsd, amt);

  if (!condFails && r() < 0.5) {
    // Alternation: the last trade says which side is next.
    const first: Side = r() < 0.7 ? "buy" : "sell";
    const n = 1 + Math.floor(r() * 5);
    const sides: Side[] = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? first : opposite(first)));
    const next = opposite(sides.at(-1)!);
    setHolding(st, next === "sell" ? (r() < 0.5 ? feeShaved(r, amt) : round(amt * between(r, 1, 4))) : round(amt * between(r, 0, 3)));
    rebook(r, st);
    addHistory(r, st, sides, amt, agoH);
    return { thesis: altThesis(f, a, amt, h, first), spec: { branches: altBranches(a, amt, first), also: [{ k: "gap", hours: h }], showAlloc: true }, st };
  }

  // One condition and a gap.
  const side: Side = r() < 0.6 ? "buy" : "sell";
  setHolding(st, side === "sell" ? round(amt * between(r, 1.2, 6)) : round(amt * between(r, 0, 3)));
  rebook(r, st);
  addHistory(r, st, Array.from({ length: 1 + Math.floor(r() * 4) }, () => side), amt, agoH);
  const c = condOf(r, st, pick(r, ["fg", "px", "label"] as Kind[]), side, !condFails);
  if (!c) return null;
  const b: Branch = { when: [c], side, a, size: { k: "usd", usd: amt } };
  const gap = pick(r, [`Wait at least ${h} hours between trades.`, `Leave ${h}+ hours between trades.`, `No more than one trade every ${h} hours.`, `Keep trades ${h} hours or more apart.`]);
  return { thesis: frame(r, f, [condPhrase(r, c)], actPhrase(r, b), [gap]), spec: { branches: [b], also: [{ k: "gap", hours: h }], showAlloc: true }, st };
}

// ---- ranges on one value -----------------------------------------------------------------------

type Where = "inside" | "lo" | "hi" | "below" | "above";

/** A range on `m` with the value where wanted against the prompt's numbers, or null. */
function rangeCond(r: Rng, st: ReturnType<typeof setup>, m: Metric, want: boolean): Cond | null {
  const x = metricValue(m, shown(input(st, "")));
  if (x === null) return null;
  const where: Where = want ? pick(r, ["inside", "inside", "lo", "hi"] as Where[]) : pick(r, ["below", "above"] as Where[]);
  let lo: number, hi: number;
  if (m.k === "fg") {
    const w = pick(r, [5, 8, 10, 10, 15, 20]);
    const d = r() < 0.6 ? 1 : 2 + Math.floor(r() * 4);
    if (where === "inside") lo = x - (1 + Math.floor(r() * (w - 1)));
    else if (where === "lo") lo = x;
    else if (where === "hi") lo = x - w;
    else if (where === "below") lo = x + d;
    else lo = x - d - w;
    hi = lo + w;
    if (lo < 1 || hi > 99) return null;
  } else if (m.k === "px") {
    const w = x * pick(r, [0.04, 0.06, 0.08, 0.1]);
    const d = x * pick(r, [0.003, 0.006, 0.01, 0.02, 0.03]);
    if (where === "inside") lo = nicePrice(x - w * between(r, 0.2, 0.8));
    else if (where === "lo") lo = x;
    else if (where === "hi") lo = nicePrice(x - w);
    else if (where === "below") lo = nicePrice(x + d);
    else lo = nicePrice(x - d - w);
    hi = where === "hi" ? x : where === "lo" ? nicePrice(x + w) : nicePrice(lo + w);
    // Never the px_range tick (NEAR from $2.40 to $2.60).
    if (m.a === "NEAR" && lo === 2.4 && hi === 2.6) return null;
  } else {
    // Allocation: whole percentages, so an end lands on the value only when it is whole.
    const w = pick(r, [5, 10, 10, 15, 20]);
    const d = 1 + Math.floor(r() * 4);
    if (where === "inside") lo = Math.floor(x) - Math.floor(r() * (w - 1));
    else if (where === "lo") lo = Math.floor(x);
    else if (where === "hi") lo = Math.ceil(x) - w;
    else if (where === "below") lo = Math.ceil(x) + d;
    else lo = Math.floor(x) - d - w;
    hi = lo + w;
    if (lo < 0 || hi > 95) return null;
  }
  if (!(lo > 0 && hi > lo)) return null;
  const c: Cond = { k: "range", m, lo, hi };
  return (compare(x, ">=", lo) && compare(x, "<=", hi)) === want ? c : null;
}

/** Both ends written out, never "between". */
function rangePhrase(r: Rng, c: Extract<Cond, { k: "range" }>): string {
  const { m, lo, hi } = c;
  if (m.k === "fg") {
    return pick(r, [
      `Fear & Greed is from ${lo} to ${hi}`,
      `the Fear & Greed index is at least ${lo} and at most ${hi}`,
      `Fear & Greed is no lower than ${lo} and no higher than ${hi}`,
      `fear and greed reads ${lo} or more but ${hi} or less`,
      `the Fear & Greed index is anywhere from ${lo} up to ${hi}, both included`,
    ]);
  }
  if (m.k === "px") {
    const a = m.a;
    return pick(r, [
      `${a} is from $${lo} to $${hi}`,
      `${a} trades at $${lo} or more but $${hi} or less`,
      `the ${a} price is at least $${lo} and at most $${hi}`,
      `${a} is no lower than $${lo} and no higher than $${hi}`,
    ]);
  }
  const a = (m as { a: Coin }).a;
  return pick(r, [
    `${a} is from ${lo}% to ${hi}% of my portfolio`,
    `${a}'s share of the portfolio is at least ${lo}% and at most ${hi}%`,
    `${a} makes up no less than ${lo}% and no more than ${hi}% of the portfolio`,
  ]);
}

function range(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const side: Side = r() < 0.6 ? "buy" : "sell";
  const mk = r() < 0.6 ? "fg" : r() < 0.65 ? "px" : "alloc";
  const two = r() < 0.2;
  const { w, tight } = wants(r, two ? 2 : 1, wantSwap);
  const amt = pick(r, AMTS);
  const st = setup(r, day, a, {
    holding: side === "sell" || mk === "alloc" ? "some" : "any",
    ...(tight ? (side === "buy" ? { tightBuy: amt } : { tightSell: amt }) : {}),
  });
  const m: Metric = mk === "fg" ? { k: "fg" } : mk === "px" ? { k: "px", a } : { k: "alloc", a };
  const rc = rangeCond(r, st, m, w[0]!);
  if (!rc || rc.k !== "range") return null;
  const cs: Cond[] = [rc];
  if (two) {
    const kinds = (["fg", "px", "label", "chg"] as Kind[]).filter((k) => k !== mk);
    const c2 = condOf(r, st, pick(r, kinds), side, w[1]!);
    if (!c2) return null;
    cs.push(c2);
  }
  const b: Branch = { when: cs, side, a, size: { k: "usd", usd: amt } };
  const phrases = cs.map((c) => (c.k === "range" ? rangePhrase(r, c) : condPhrase(r, c)));
  return { thesis: frame(r, f, phrases, actPhrase(r, b)), spec: { branches: [b], also: [], showAlloc: true }, st };
}

// ---- buys under a tight allocation cap -----------------------------------------------------------

/** Caps from 5% to 20%. Never the near_cap tick's 13% or the tight_cap tick's 9%. */
const TIGHT_CAPS = [5, 6, 7, 8, 10, 11, 12, 14, 15, 16, 18, 20];

function capTight(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, AMTS.filter((x) => x <= 150));
  // HOLD: mostly the cap (the condition is met), else the condition.
  const capBlocks = !wantSwap && r() < 0.7;
  const st = setup(r, day, a, { holding: "none", aggressive: r() < 0.7 });
  const L = st.levers;
  // The tick loop's form: autopilot, the thesis asset and USDC only, a roomy max trade.
  if (r() < 0.7) L.autonomy = "autopilot";
  if (r() < 0.7) L.allowedAssets = ["USDC", a];
  L.maxTradeUsd = pick(r, [250, 500, 1000]);
  st.balances.USDC = Math.max(round(between(r, 1200, 4000)), round(L.reserveFloorUsdc + amt * 1.5));
  const capPct = pick(r, TIGHT_CAPS);
  L.maxAllocationPct = { ...L.maxAllocationPct, [a]: capPct };
  const others = COINS.filter((c) => c !== a).reduce((t, c) => t + st.balances[c] * st.prices[c], 0);
  const U = st.balances.USDC + others;
  const frac = capPct / 100;
  // room = frac × (U + H) − H, so H = (frac × U − room) / (1 − frac). Near the trade size, some far
  // above it, some already past the cap.
  const room = wantSwap || !capBlocks
    ? (r() < 0.75 ? amt + between(r, 0.5, amt * 0.6) : amt * between(r, 1.6, 4))
    : r() < 0.7 ? amt - between(r, 0.5, amt * 0.6) : -between(r, 1, amt);
  const H = (frac * U - room) / (1 - frac);
  if (H < 0) return null;
  setHolding(st, round(H));
  rebook(r, st);
  // The holding came from earlier buys of the same size.
  const k = Math.min(6, Math.round(H / amt));
  if (k > 0) addHistory(r, st, Array<Side>(k).fill("buy"), amt, between(r, 0.5, 8));
  const c = condOf(r, st, pick(r, ["fg", "label", "px"] as Kind[]), "buy", wantSwap || capBlocks);
  if (!c) return null;
  const b: Branch = { when: [c], side: "buy", a, size: { k: "usd", usd: amt } };
  return { thesis: frame(r, f, [condPhrase(r, c)], actPhrase(r, b)), spec: { branches: [b], also: [], showAlloc: true }, st };
}

// ---- generation ---------------------------------------------------------------------------------

function build(r: Rng, family: V7Family, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  switch (family) {
    case "first_trade":
      return firstTrade(r, day, f, wantSwap);
    case "sellback_big":
      return sellbackBig(r, day, f, wantSwap);
    case "spacing_min":
      return spacingMin(r, day, f, wantSwap);
    case "range":
      return range(r, day, f, wantSwap);
    case "cap_tight":
      return capTight(r, day, f, wantSwap);
  }
}

/**
 * allIfShortWhenShort (default true, as v7 trained and eval-v5 was written): write the sell-all
 * clause only where it applies. v8 turns it off for v7's training rows (the clause on every
 * sell-back, as v6 wrote it): no rng call changes, so the same rows come out with that text alone changed.
 */
export interface V7Opts {
  allIfShortWhenShort?: boolean;
}

/** One v7 scenario, or null when this day and draw can't give the wanted outcome. */
export function makeV7(r: Rng, family: V7Family, day: MarketDay, f: number, wantSwap: boolean, freqShare: number, opts: V7Opts = {}): Omit<Scenario, "id" | "split"> | null {
  const freq = r() < (family === "cap_tight" ? 0.5 : freqShare);
  const block = freq && !wantSwap && r() < 0.15;
  const b = build(r, family, day, f, wantSwap || block);
  if (!b || tickClash(b.thesis, b.st.a)) return null;
  if (freq && !withFrequency(r, b.st, b.spec, block)) return null;
  if (r() < (family === "cap_tight" ? 0.5 : 0.4)) shiftDayStart(r, b.st, true);
  else if (r() < 0.3) shiftDayStart(r, b.st, false);
  if (opts.allIfShortWhenShort ?? true) b.spec.allIfShortWhenShort = true;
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

/** `count` v7 scenarios over V7_CYCLE, about `swapShare` SWAP and `freqShare` with the frequency fields. Frames in `frames` only. */
export function generateV7(r: Rng, days: MarketDay[], count: number, frames: readonly number[], swapShare = 0.5, freqShare = 0.78, opts: V7Opts = {}): Omit<Scenario, "id" | "split">[] {
  if (!days.length) throw new Error("no market days in range");
  const out: Omit<Scenario, "id" | "split">[] = [];
  for (let i = 0; i < count; i++) {
    const family = V7_CYCLE[i % V7_CYCLE.length]!;
    const wantSwap = r() < swapShare;
    for (let attempt = 0; attempt < 400; attempt++) {
      const s = makeV7(r, family, pick(r, days), pick(r, frames), attempt < 300 ? wantSwap : !wantSwap, freqShare, opts);
      if (s) {
        out.push(s);
        break;
      }
    }
  }
  return out;
}
