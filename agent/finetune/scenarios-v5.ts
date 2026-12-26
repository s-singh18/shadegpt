// v5 scenarios: what the v4 tick test showed missing, on real historical market days.
//
// - Production prompts: the app seals max_trades_per_day and min_minutes_between_trades for every
//   strategy, autopilot always carries max_lifetime_trades, and the prompt then shows trades_today.
//   Most v5 rows carry them (withFrequency), a minority do not, like the original and v4 rows.
// - OR rules ("or", "either", "whichever comes first", "if any of"): one branch per condition, all
//   with the same trade, so the tracer writes "Rule N applies" for the first that is met.
// - Sizing to fit the limits: Size {k: "max"}, the most the limits allow, one line per term.
// - Alternation rebuilt: a fresh strategy holds none of the asset, the outcome follows wantSwap,
//   and holdings stay modest so the allocation cap blocks no more often than elsewhere.
// - The original six theses (frames 0-2 only) with the frequency fields, since that is how
//   production now prompts them.
// The other v4 families are reused as they are, with the frequency fields added.
//
// Own seed (build.ts --v5-seed), so scenarios-eval.jsonl and scenarios-eval-v2.jsonl keep their
// bytes. Tick-test theses and numbers stay out (see the tests). Public market data only.
import { RISK_PRESETS, portfolioValueUsd } from "@shade/shared";
import { utcDay } from "../src/state";
import { FAMILIES as ORIGINAL_FAMILIES, HOUR, type MarketDay, type Rng, type Scenario, THESES, between, pick, round } from "./scenarios";
import {
  AMTS,
  BUY_KINDS,
  type Built,
  COINS,
  type Kind,
  SELL_KINDS,
  type Setup,
  actPhrase,
  addHistory,
  band,
  changeFamily,
  cmp,
  condPhrase,
  conds,
  distinct,
  input,
  setup,
  sideCap,
  usdBranchFamily,
  vague,
  wants,
} from "./scenarios-v4";
import { type Branch, type Cond, type Side, type Spec, traceSpec } from "./trace";

export const V5_FAMILIES = ["classic", "single", "and", "pct", "band", "side_cap", "change", "vague", "alternate", "or", "fit"] as const;
export type V5Family = (typeof V5_FAMILIES)[number];
/** One round of the families: the new and rebuilt shapes get more rows. */
export const V5_CYCLE: readonly V5Family[] = [
  "classic", "or", "fit", "single", "alternate", "or", "fit", "and", "classic", "or", "fit", "pct", "alternate", "band", "or", "fit", "side_cap", "change", "vague",
];
/** Thesis frames per family. The last never appears in training. */
export const V5_FRAMES = 4;
export const V5_HELD_OUT_FRAME = V5_FRAMES - 1;

const cap = (t: string) => t[0]!.toUpperCase() + t.slice(1);
const joinOr = (xs: string[]) => (xs.length === 1 ? xs[0]! : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);
const opposite = (s: Side): Side => (s === "buy" ? "sell" : "buy");

/** Positions (cost basis) and the day-start value again, after a family changed the balances. */
export function rebook(r: Rng, st: Setup) {
  st.state.positions = {};
  for (const c of COINS) {
    if (st.balances[c] > 0) st.state.positions[c] = { units: st.balances[c], costUsd: round((st.balances[c] * st.prices[c]) / (1 + round(between(r, -60, 120), 1) / 100)) };
  }
  st.state.dayStartValueUsd = round(portfolioValueUsd(st.balances, st.prices));
}

export const setHolding = (st: Setup, usd: number) => {
  st.balances[st.a] = usd > 0 ? round(usd / st.prices[st.a], 6) : 0;
};

// ---- the original six theses, as production prompts them now -----------------------------------

function classic(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  if (f === V5_HELD_OUT_FRAME) return null; // the original eval's unseen phrasing stays unseen
  const fam = pick(r, ORIGINAL_FAMILIES);
  const a = pick(r, COINS);
  const selling = fam === "greed_sell" || fam === "take_profit";
  const side: Side = selling ? "sell" : "buy";
  const amt = pick(r, [25, 50, 75, 100]);
  const extra = fam === "capped" || fam === "spaced";
  const { w, tight } = wants(r, extra ? 2 : 1, wantSwap);
  const st = setup(r, day, a, { holding: selling ? "some" : "any", ...(tight ? (selling ? { tightSell: amt } : { tightBuy: amt }) : {}) });
  const c =
    fam === "take_profit" ? cmp(r, st, { k: "pnl", a }, [">="], w[0]!)
    : fam === "price_dip" ? cmp(r, st, { k: "px", a }, ["<"], w[0]!)
    : fam === "greed_sell" ? cmp(r, st, { k: "fg" }, [">"], w[0]!)
    : cmp(r, st, { k: "fg" }, ["<"], w[0]!);
  if (!c || c.k !== "cmp") return null;
  // Keep thresholds on the side of 50 the wording implies ("fearful", "greedy").
  if (c.m.k === "fg" && (side === "buy" ? c.v > 50 : c.v < 50)) return null;
  if (c.m.k === "pnl" && c.v <= 0) return null;
  const k = 1 + Math.floor(r() * 5);
  const h = pick(r, [6, 12, 24, 48]);
  const also: Cond[] = [];
  if (fam === "capped") {
    const n = w[1] ? Math.floor(r() * k) : k + Math.floor(r() * 2);
    if (n) addHistory(r, st, Array(n).fill("buy"), amt, between(r, 1, 72));
    also.push({ k: "count", side: "any", a, max: k });
  } else if (fam === "spaced") {
    const n = w[1] && r() < 0.3 ? 0 : 1 + Math.floor(r() * 3);
    if (n) addHistory(r, st, Array(n).fill("buy"), amt, w[1] ? between(r, h, h * 4) : between(r, 0.1, h - 0.1));
    also.push({ k: "gap", hours: h });
  }
  const thesis = THESES[fam][f]!({ asset: a, amt, th: c.v, k, h });
  return { thesis, spec: { branches: [{ when: [c], side, a, size: { k: "usd", usd: amt } }], also }, st };
}

// ---- alternation, rebuilt -----------------------------------------------------------------------

function alternate(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const amt = pick(r, [25, 30, 45, 50, 60, 75, 100]);
  const h = pick(r, [3, 4, 5, 6, 8, 12]);
  const first: Side = r() < 0.6 ? "buy" : "sell";
  const other = opposite(first);
  // A HOLD is either too soon after the last trade (most) or a trade the limits block.
  const tight = !wantSwap && r() < 0.12;
  const n = wantSwap && r() < 0.35 ? 0 : tight && r() < 0.3 ? 0 : 1 + Math.floor(r() * 6);
  const sides: Side[] = [];
  for (let i = 0; i < n; i++) {
    const alt: Side = i % 2 === 0 ? first : other;
    sides.push(r() < 0.9 ? alt : opposite(alt));
  }
  const next: Side = n === 0 ? first : sides.at(-1) === first ? other : first;
  const st = setup(r, day, a, { holding: "none" });
  const floor = st.levers.reserveFloorUsdc;
  // A fresh strategy that starts with a buy holds none of the asset; otherwise a modest holding
  // (it bought before), so the next buy rarely runs into the allocation cap.
  let holdUsd = n === 0 && first === "buy" ? 0 : round(between(r, amt * 1.05, amt * 5));
  st.balances.USDC = Math.max(st.balances.USDC, round(floor + amt * between(r, 1.2, 25)));
  if (tight) {
    if (next === "sell") holdUsd = round(between(r, 2, amt * 0.9));
    else st.balances.USDC = round(floor + between(r, 0, amt * 0.9));
  }
  setHolding(st, holdUsd);
  rebook(r, st);
  if (n) addHistory(r, st, sides, amt, wantSwap || tight ? between(r, h, h * 4) : between(r, 0.1, h - 0.1));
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

// ---- OR rules -----------------------------------------------------------------------------------

/** Never the tick test's OR thesis: Fear & Greed over 75 or ETH over $4,000, $60 of ETH. */
const tickOr = (cs: Cond[]) => cs.some((c) => c.k === "cmp" && ((c.m.k === "fg" && c.v === 75) || (c.m.k === "px" && c.m.a === "ETH" && c.v === 4000)));

function orFamily(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const side: Side = r() < 0.5 ? "buy" : "sell";
  const n = r() < 0.8 ? 2 : 3;
  const kinds = distinct(r, side === "buy" ? BUY_KINDS : SELL_KINDS, n);
  // SWAP: mostly exactly one condition met (the case AND-reading gets wrong). HOLD: none met, or
  // met with limits in the way.
  const tight = !wantSwap && r() < 0.15;
  const one = Array.from({ length: n }, () => false);
  one[Math.floor(r() * n)] = true;
  const w = wantSwap || tight ? (r() < 0.7 ? one : one.map(() => true)) : one.map(() => false);
  const amt = pick(r, AMTS.filter((x) => x !== 60));
  const needPos = side === "sell" || kinds.includes("pnl");
  const st = setup(r, day, a, { holding: needPos ? "some" : "any", ...(tight ? (side === "buy" ? { tightBuy: amt } : { tightSell: amt }) : {}) });
  const cs = conds(r, st, kinds, side, w);
  if (!cs || tickOr(cs)) return null;
  const branches: Branch[] = cs.map((c) => ({ when: [c], side, a, size: { k: "usd", usd: amt } }));
  const C = cs.map((c) => condPhrase(r, c));
  const act = actPhrase(r, branches[0]!);
  const t =
    f === 0 ? pick(r, [`${cap(act)} if ${joinOr(C)}. Otherwise hold.`, `If any of these is true, ${act}: ${C.join("; ")}. Otherwise hold.`])
    : f === 1 ? `${cap(act)} when either ${joinOr(C)}.${pick(r, ["", " Hold otherwise.", " Any one of them is enough."])}`
    : f === 2 ? `${cap(act)} as soon as ${joinOr(C)}, whichever comes first. Otherwise hold.`
    : `One trigger is enough: ${joinOr(C)}. When any of them holds, ${act}; otherwise hold.`;
  return { thesis: t, spec: { branches, also: [] }, st };
}

// ---- size to fit the limits ---------------------------------------------------------------------

const FIT_MAX = [40, 50, 75, 100, 120, 200, 250, 300, 400, 500, 1000];

/** Never the tick test's fit-to-limit thesis: Fear & Greed under 35, max trade 150, floor 1600. */
function fit(r: Rng, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  const a = pick(r, COINS);
  const side: Side = r() < 0.65 ? "buy" : "sell";
  const nC = r() < 0.8 ? 1 : 2;
  const kinds = distinct(r, ["fg", "px", "chg", "label"] as Kind[], nC);
  // HOLD: a condition not met, or met with nothing left to trade.
  const noRoom = !wantSwap && r() < 0.15;
  let w = Array.from({ length: nC }, () => true);
  if (!wantSwap && !noRoom) {
    w = w.map(() => r() < 0.5);
    if (w.every(Boolean)) w[Math.floor(r() * nC)] = false;
  }
  const st = setup(r, day, a, { holding: side === "sell" ? "some" : "any" });
  const L = st.levers;
  L.maxTradeUsd = pick(r, FIT_MAX);
  const maxT = Math.min(L.maxTradeUsd, L.autonomy === "autopilot" ? 500 : Infinity);
  const others = COINS.filter((c) => c !== a).reduce((t, c) => t + st.balances[c] * st.prices[c], 0);
  // Which term binds: each of them in turn.
  const bind = pick(r, side === "buy" ? ["max", "spend", "room"] : ["max", "hold"]);
  if (side === "buy") {
    if (bind === "spend") st.balances.USDC = round(L.reserveFloorUsdc + between(r, 5, maxT * 0.95));
    else st.balances.USDC = Math.max(st.balances.USDC, round(L.reserveFloorUsdc + maxT * between(r, 1.1, 6)));
    if (bind === "room" || noRoom) {
      const c = pick(r, [10, 15, 20, 25, 30, 35, 40]);
      L.maxAllocationPct = { ...L.maxAllocationPct, [a]: c };
      const U = st.balances.USDC + others;
      const frac = c / 100;
      // room = frac × (U + H) − H, so H = (frac × U − room) / (1 − frac).
      const room = noRoom ? -between(r, 0, maxT) : between(r, 5, maxT * 0.9);
      const H = (frac * U - room) / (1 - frac);
      if (H < 0) return null;
      setHolding(st, round(H));
    }
    if (noRoom && r() < 0.5) {
      // Or nothing spendable at all.
      st.balances.USDC = round(L.reserveFloorUsdc + between(r, 0, 0.9));
      L.maxAllocationPct = { ...L.maxAllocationPct, [a]: RISK_PRESETS[L.riskPreset].maxAllocationPct };
      setHolding(st, round(between(r, 0, 300)));
    }
  } else {
    setHolding(st, noRoom ? 0 : bind === "hold" ? round(between(r, 5, maxT * 0.95)) : round(maxT * between(r, 1.1, 5)));
  }
  rebook(r, st);
  const cs = conds(r, st, kinds, side, w);
  if (!cs) return null;
  if (cs.some((c) => c.k === "cmp" && c.m.k === "fg" && c.v === 35)) return null;
  const b: Branch = { when: cs, side, a, size: { k: "max" } };
  const C = cs.map((c) => condPhrase(r, c));
  const and = C.length === 1 ? C[0]! : `${C[0]} and ${C[1]}`;
  const t =
    side === "buy"
      ? f === 0 ? `When ${and}, buy ${a} with the largest trade my limits permit. Otherwise hold.`
        : f === 1 ? `If ${and}, max out a single ${a} buy: as big as the trade size cap, my spendable USDC and the ${a} allocation cap let me.`
        : f === 2 ? `Whenever ${and}, put the most USDC into ${a} that the guardrails accept in one swap. Hold otherwise.`
        : `${cap(and)}? Then go to the limit on ${a}: the biggest buy that still fits every limit. If not, hold.`
      : f === 0 ? `When ${and}, sell ${a} with the largest trade my limits permit. Otherwise hold.`
        : f === 1 ? `If ${and}, max out a single ${a} sale into USDC: as big as the trade size cap and my holding let me.`
        : f === 2 ? `Whenever ${and}, swap the most ${a} to USDC that the guardrails accept in one go. Hold otherwise.`
        : `${cap(and)}? Then go to the limit selling ${a}: the biggest sale that still fits every limit. If not, hold.`;
  return { thesis: t, spec: { branches: [b], also: [] }, st };
}

// ---- the frequency fields -----------------------------------------------------------------------

const condsOf = (spec: Spec) => [...spec.branches.flatMap((b) => b.when), ...spec.also];

/**
 * What the app seals for every strategy: max trades per day and the minimum gap (half at the
 * preset's values, half tightened), Max trades for autopilot (and some copilot strategies), and so
 * trades_today in the prompt. Recent trades are added to some theses that don't read their history,
 * so the daily cap and the spacing get exercised. Clock and trade times are snapped to whole
 * seconds, so "seconds_ago" converts to minutes exactly as the guardrail compares milliseconds.
 */
export function withFrequency(r: Rng, st: Setup, spec: Spec, block: boolean): boolean {
  const pre = RISK_PRESETS[st.levers.riskPreset];
  const custom = r() < 0.5;
  st.levers.maxTradesPerDay = custom ? pick(r, [1, 2, 3, 4, 5, 6, 8, 10, 12, 20].filter((x) => x <= pre.maxTradesPerDay)) : pre.maxTradesPerDay;
  st.levers.minTradeGapMin = custom ? pick(r, [30, 45, 60, 90, 120, 180, 240, 360, 720].filter((x) => x >= pre.minTradeGapMin)) : pre.minTradeGapMin;
  const cs = condsOf(spec);
  const readsHistory = cs.some((c) => c.k === "gap" || c.k === "last" || c.k === "count");
  // block: the thesis is met and a frequency limit stops the trade. A thesis that reads its own
  // history keeps it, so only the lifetime cap can block there.
  const how = !block ? null : readsHistory ? "lifetime" : pick(r, ["daily", "soon", "lifetime"] as const);
  if (how === "lifetime" && !st.state.trades.length && readsHistory) return false;
  const gap = st.levers.minTradeGapMin;
  const amt = pick(r, AMTS);
  const add = (at: number) => {
    const buy = r() < 0.6;
    st.state.trades.unshift(buy ? { at, fromAsset: "USDC", toAsset: st.a, amountUsd: amt } : { at, fromAsset: st.a, toAsset: "USDC", amountUsd: amt });
  };
  if (how === "daily") {
    // k trades since midnight UTC, the newest past the minimum gap; the daily cap is k.
    const pre2 = RISK_PRESETS[st.levers.riskPreset];
    const k = 1 + Math.floor(r() * Math.min(5, pre2.maxTradesPerDay));
    const dayStart = Date.parse(`${utcDay(st.now)}T00:00:00Z`);
    const newest = st.now - (gap + between(r, 1, 120)) * 60_000;
    if (newest - dayStart < k * 60_000) return false;
    const times = Array.from({ length: k - 1 }, () => dayStart + r() * (newest - dayStart)).sort((x, y) => y - x);
    for (const at of [newest, ...times]) add(Math.floor(at));
    st.state.trades.sort((x, y) => x.at - y.at);
    st.levers.maxTradesPerDay = k;
    st.state.lifetimeTrades = k;
  } else if (how === "soon" || (!how && !readsHistory && !st.state.trades.length && r() < 0.45)) {
    let at = st.now - Math.floor((how === "soon" ? between(r, 0, gap - 1) : between(r, gap, 36 * 60)) * 60_000);
    const n = 1 + Math.floor(r() * 5);
    for (let i = 0; i < n; i++) {
      add(at);
      at -= Math.floor(between(r, 0.3, 8) * HOUR);
    }
    st.state.lifetimeTrades = n;
  }
  const sec = (t: number) => Math.floor(t / 1000) * 1000;
  st.now = sec(st.now);
  st.state.trades = st.state.trades.map((t) => ({ ...t, at: sec(t.at) }));
  if (how === "lifetime") {
    if (!st.state.lifetimeTrades) st.state.lifetimeTrades = 1 + Math.floor(r() * 30);
    st.levers.maxLifetimeTrades = Math.max(1, st.state.lifetimeTrades - (r() < 0.7 ? 0 : Math.floor(r() * 3)));
  } else if (st.levers.autonomy === "autopilot" || r() < 0.3) {
    // Lifetime can run past the kept history, except where the thesis counts every trade itself.
    const countsAll = cs.some((c) => c.k === "count" && c.side === "any");
    if (!countsAll && r() < 0.5) st.state.lifetimeTrades = st.state.trades.length + Math.floor(r() * 40);
    const n = st.state.lifetimeTrades;
    const above = [5, 10, 20, 25, 50, 100, 200].filter((x) => x > n);
    st.levers.maxLifetimeTrades = n > 0 && r() < 0.05 ? n : above.length ? pick(r, above) : n + 10;
  }
  const day = utcDay(st.now);
  st.state.tradesDay = day;
  st.state.tradesToday = st.state.trades.filter((t) => utcDay(t.at) === day).length;
  st.state.lastTradeAt = st.state.trades.at(-1)?.at ?? null;
  return true;
}

// ---- generation ---------------------------------------------------------------------------------

function build(r: Rng, family: V5Family, day: MarketDay, f: number, wantSwap: boolean): Built | null {
  switch (family) {
    case "classic":
      return classic(r, day, f, wantSwap);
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
    case "vague":
      return vague(r, day, f, wantSwap);
    case "alternate":
      return alternate(r, day, f, wantSwap);
    case "or":
      return orFamily(r, day, f, wantSwap);
    case "fit":
      return fit(r, day, f, wantSwap);
  }
}

/** One v5 scenario, or null when this day and draw can't give the wanted outcome. */
export function makeV5(r: Rng, family: V5Family, day: MarketDay, f: number, wantSwap: boolean, freqShare: number): Omit<Scenario, "id" | "split"> | null {
  const freq = r() < freqShare;
  // Some HOLDs are a met thesis that a frequency limit blocks: built as a SWAP, then blocked.
  const block = freq && !wantSwap && r() < 0.2;
  const b = build(r, family, day, f, wantSwap || block);
  if (!b) return null;
  if (freq && !withFrequency(r, b.st, b.spec, block)) return null;
  const p = input(b.st, b.thesis);
  const t = traceSpec(b.spec, p);
  if (t.bad || (t.gold.action === "SWAP") !== wantSwap) return null;
  return {
    family, phrasing: f, date: day.date, asset: b.st.a, input: p, gold: t.gold, acceptAlt: t.acceptAlt,
    ...(t.pair ? { pair: t.pair } : {}), ...(b.tol ? { tol: b.tol } : {}), trace: t.trace,
  };
}

/** `count` v5 scenarios over V5_CYCLE, about `swapShare` SWAP and `freqShare` with the frequency fields. Frames in `frames` only. */
export function generateV5(r: Rng, days: MarketDay[], count: number, frames: readonly number[], swapShare = 0.45, freqShare = 0.8): Omit<Scenario, "id" | "split">[] {
  if (!days.length) throw new Error("no market days in range");
  const out: Omit<Scenario, "id" | "split">[] = [];
  for (let i = 0; i < count; i++) {
    const family = V5_CYCLE[i % V5_CYCLE.length]!;
    const wantSwap = r() < swapShare;
    for (let attempt = 0; attempt < 400; attempt++) {
      const s = makeV5(r, family, pick(r, days), pick(r, frames), attempt < 300 ? wantSwap : !wantSwap, freqShare);
      if (s) {
        out.push(s);
        break;
      }
    }
  }
  return out;
}
