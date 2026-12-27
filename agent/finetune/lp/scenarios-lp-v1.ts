// LP v1 scenarios: one family per decision the 2026-12-26 backtests showed matters. The model learns
// to FOLLOW the LP thesis it is given (the gate, the range, the wait, the caps, the exits), never to
// judge it: thesis settings are drawn around the findings, losing settings included. What the
// research says about which settings pay lives in the docs and the form's defaults, not the weights.
//
// Each scenario: a market state from public candles (lpStates.ts), a position and wallet built
// around it, a thesis spec, the agent's exact LP prompt input, and the gold decision from the
// tracer (lpTrace.ts), which runs the agent's own planFromDecision and validateLpAction.
import { LpConfig, type LpDecision, type LpPool, amountsForLiquidity, decisionRange, liquidityForValue } from "@shade/shared";
import type { LpBalances, LpPositionState } from "../../src/adapters/lpVenue";
import { LP_LOOKBACKS_H, type LpPromptInput } from "../../src/llm/lpPrompt";
import { planFromDecision, rebalancesToday } from "../../src/lp/policy";
import { freshLpState, utcDay, type LpState } from "../../src/state";
import { type LpSpec, round, traceLp, validateForTraining } from "./lpTrace";
import type { Lookback, MarketState, StatePool } from "./lpStates";

export const LP_FAMILIES = ["gate_enter", "gate_leave", "recentre", "sigma_width", "rebalance_cap", "il_exit", "exit_mode", "pending", "no_stats", "tight"] as const;
export type LpFamily = (typeof LP_FAMILIES)[number];
/** Share of rows per family (out of 100). */
const WEIGHTS: Record<LpFamily, number> = { gate_enter: 14, gate_leave: 13, recentre: 14, sigma_width: 10, rebalance_cap: 9, il_exit: 10, exit_mode: 6, pending: 5, no_stats: 5, tight: 14 };

export const LP_PHRASINGS = 4;
/** Eval-only phrasing. */
export const LP_HELD_OUT_PHRASING = LP_PHRASINGS - 1;

export interface LpScenario {
  id: string;
  split: "train" | "valid" | "eval";
  family: LpFamily;
  phrasing: number;
  pool: string;
  ts: number;
  spec: LpSpec;
  input: LpPromptInput;
  /** reasoning is the trace. */
  gold: LpDecision;
}

// ---- seeded randomness (mulberry32, as the swap track) ------------------------------------------

export type Rng = () => number;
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
const int = (r: Rng, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));

// ---- thesis grids (around the findings, losing settings included) -------------------------------

export const ENTER_GRID = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.4, 1.5, 1.75, 2] as const;
export const LEAVE_GRID = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2] as const;
export const WIDTH_GRID = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5, 8, 10] as const;
export const WAIT_GRID = [0, 15, 30, 60, 120, 240, 720, 1440] as const;
export const K_GRID = [1, 1.5, 2, 2.5, 3, 4] as const;
export const MIN_GRID = [1, 2, 3, 5] as const;
export const CAP_GRID = [1, 2, 3, 4, 6] as const;

// ---- thesis text ---------------------------------------------------------------------------------

const waitWords = (t: number) => (t < 60 ? `${t} minutes` : t === 60 ? "1 hour" : `${t / 60} hours`);

const T = {
  enter: [
    (L: number, e: number) => `Provide liquidity while the ${L}-hour fees/LVR ratio is at least ${e}.`,
    (L: number, e: number) => `Open a position once fees have out-earned the estimated arbitrage loss ${e}× or more over the last ${L} hours.`,
    (L: number, e: number) => `Only be in the pool when trailing ${L} h fees over LVR is ${e} or higher.`,
    (L: number, e: number) => `Enter whenever fees divided by the arbitrage loss across ${L} hours reaches ${e}.`,
  ],
  leave: [
    (l: number) => `Close the position if that ratio drops below ${l}.`,
    (l: number) => `Withdraw when it falls under ${l}.`,
    (l: number) => `Exit the pool below ${l}.`,
    (l: number) => `Pull the liquidity once it is beneath ${l}.`,
  ],
  noLeave: ["Once in, stay in.", "Don't close on a low ratio.", "Keep the position open after entering.", "After entering, never exit on the ratio."],
  fixed: [
    (w: number) => `Use a range of ±${w}% around the price.`,
    (w: number) => `Set the range ${w}% either side of the current price.`,
    (w: number) => `Range: plus or minus ${w}%.`,
    (w: number) => `Make the band ${w}% wide on each side.`,
  ],
  sigma: [
    (k: number, m: number) => `Size the range at ${k}× the daily volatility, never narrower than ±${m}%.`,
    (k: number, m: number) => `Range half-width = ${k} times daily σ, with a floor of ${m}%.`,
    (k: number, m: number) => `Set each side of the range to ${k} daily sigmas (at least ${m}%).`,
    (k: number, m: number) => `Each side should span ${k} × the day's volatility, minimum ${m}%.`,
  ],
  wait: [
    (t: string) => `If the price leaves the range, recentre after ${t} out of range.`,
    (t: string) => `Rebalance around the new price once it has been out of range for ${t}.`,
    (t: string) => `When out of range for ${t} or longer, move the range.`,
    (t: string) => `Re-centre only after the price has stayed outside the range for ${t}.`,
  ],
  waitNow: [
    "If the price leaves the range, recentre right away.",
    "Rebalance around the new price as soon as it is out of range.",
    "Move the range the moment the price exits it.",
    "Re-centre immediately whenever the price is outside the range.",
  ],
  noWait: ["Don't move the range when the price leaves it.", "Never rebalance.", "Leave the range where it is if the price exits.", "No re-centring."],
  cap: [
    (n: number) => `At most ${n} opens or rebalances a day.`,
    (n: number) => `No more than ${n} position changes per day.`,
    (n: number) => `Limit: ${n} opens/rebalances per UTC day.`,
    (n: number) => `Don't open or recentre more than ${n} times in one day.`,
  ],
  il: [
    "Close if the estimated arbitrage loss exceeds the fees earned.",
    "Withdraw when estimated LVR is bigger than fees collected plus uncollected.",
    "Get out if the arbitrage loss has outrun the fees.",
    "If fees no longer cover the estimated arbitrage loss, exit.",
  ],
};

/** The thesis a training or eval spec is written as. Held-out tick shapes write their own. */
export function thesisText(spec: LpSpec, p: number): string {
  if (spec.width.k === "skew" || spec.volMaxPct !== undefined || spec.leaveLookbackH !== undefined) throw new Error("tick shapes write their own thesis");
  const out = [T.enter[p]!(spec.lookbackH, spec.enter)];
  out.push(spec.width.k === "fixed" ? T.fixed[p]!(spec.width.pct) : T.sigma[p]!(spec.width.mult, spec.width.minPct));
  out.push(spec.leave === null ? T.noLeave[p]! : T.leave[p]!(spec.leave));
  if (spec.ilExit) out.push(T.il[p]!);
  out.push(spec.waitMin === null ? T.noWait[p]! : spec.waitMin === 0 ? T.waitNow[p]! : T.wait[p]!(waitWords(spec.waitMin)));
  if (spec.maxPerDay !== undefined) out.push(T.cap[p]!(spec.maxPerDay));
  return out.join(" ");
}

/** Every sentence template of one phrasing, as fixed text fragments (the test keeps phrasing 3 out of training). */
export function phrasingFragments(p: number): string[] {
  const frag = (s: string) => s.split(/\$|\d+(\.\d+)?/)[0]!.trim();
  return [
    frag(T.enter[p]!(24, 1)),
    frag(T.leave[p]!(1)),
    T.noLeave[p]!,
    frag(T.fixed[p]!(5)),
    frag(T.sigma[p]!(2, 3)),
    frag(T.wait[p]!("1 hour")),
    T.waitNow[p]!,
    T.noWait[p]!,
    frag(T.cap[p]!(2)),
    T.il[p]!,
  ].filter((f) => f.length >= 8);
}

// ---- building a prompt input around a market state --------------------------------------------

const SOL_RESERVE_MIN = 0.02; // LP_FEE_RESERVE_SOL + the policy's sizing margin

export function baseConfig(spec: LpSpec, pool: LpPool, r: Rng): LpConfig {
  return {
    venue: "orca",
    pool: pool.address,
    mode: "run",
    maxPositionUsd: pick(r, [20, 30, 40, 50]),
    rangeWidthPct: 5,
    minRangeWidthPct: 1,
    gateEnter: spec.enter,
    gateLeave: Math.min(spec.leave ?? 0, spec.enter),
    gateLookbackH: spec.lookbackH,
    recentreWaitMin: spec.waitMin ?? 0,
    maxRebalancesPerDay: Math.min(48, (spec.maxPerDay ?? 4) + 2),
    maxSwapSlippageBps: 50,
  };
}

const solSide = (pool: LpPool): "a" | "b" => (pool.symbolA === "SOL" ? "a" : "b");

/** A wallet worth about `usd`, split between the tokens, always with SOL for fees. */
function wallet(r: Rng, pool: LpPool, m: MarketState, usd: number): LpBalances {
  const shareA = pick(r, [0, 0.5, 1, r()]);
  let a = (usd * shareA) / m.usd.a;
  let b = (usd * (1 - shareA)) / m.usd.b;
  const sol = solSide(pool);
  const minSol = SOL_RESERVE_MIN + between(r, 0.005, 0.03);
  if (sol === "a") a = Math.max(a, minSol);
  else b = Math.max(b, minSol);
  const fix = (x: number) => round(x, 6);
  return { a: fix(a), b: fix(b), sol: fix(sol === "a" ? a : b) };
}

interface PosOpts {
  inRange: boolean;
  widthPct: number;
}

/** An open position (entered at an earlier price), and the little the wallet kept beside it. */
function openPosition(r: Rng, pool: LpPool, m: MarketState, o: PosOpts): { position: LpPositionState; balances: LpBalances } {
  const P = m.price;
  const w = o.widthPct / 100;
  // In range: the entry price within the range of P. Out: P beyond an edge by 0.2–6%.
  let entry: number;
  if (o.inRange) entry = P * Math.exp(between(r, -0.8, 0.8) * Math.log(1 + w));
  else {
    const above = r() < 0.5;
    const past = 1 + w + between(r, 0.002, 0.06);
    entry = above ? P / past : P * past; // price above the range when the range was set lower
  }
  const lower = entry / (1 + w);
  const upper = entry * (1 + w);
  const valueUsd = between(r, 12, 46);
  const L = liquidityForValue(valueUsd / m.usd.b, entry, lower, upper);
  const { a, b } = amountsForLiquidity(L, P, lower, upper);
  const feesUsd = round(between(r, 0, 1.6), 2);
  const position: LpPositionState = { mint: "train-position", lowerPrice: lower, upperPrice: upper, liquidity: L, amountA: a, amountB: b, feesA: 0, feesB: feesUsd / m.usd.b };
  const sol = solSide(pool);
  const solBal = round(SOL_RESERVE_MIN + between(r, 0.005, 0.04), 6);
  const other = round(between(r, 0, 3) / (sol === "a" ? m.usd.b : m.usd.a), 6);
  const balances: LpBalances = sol === "a" ? { a: solBal, b: other, sol: solBal } : { a: other, b: solBal, sol: solBal };
  return { position, balances };
}

function inputFor(m: MarketState, pool: LpPool, cfg: LpConfig, thesis: string, position: LpPositionState | null, balances: LpBalances, state: LpState, statsOk = true): LpPromptInput {
  const config = LpConfig.parse(cfg); // what the app would seal: a config it would refuse never trains
  const stats = statsOk ? m.stats[config.gateLookbackH as Lookback] : null;
  const ratios = Object.fromEntries(LP_LOOKBACKS_H.map((h) => [h, statsOk ? (m.stats[h]?.gateRatio ?? null) : null])) as LpPromptInput["ratios"];
  const sigma24 = statsOk ? (m.stats[24]?.dailySigma ?? null) : null;
  return { config, pool, price: m.price, stats, position, balances, usd: m.usd, state, localWallet: true, now: m.ts * 1000, thesis, ratios, sigma24 };
}

/** The state of an LP strategy at `now`: what it did today, when it last acted. */
function lpState(r: Rng, now: number, o: { outMin?: number | null; rebalances?: number; feesCollected?: number; lvr?: number; position: boolean }): LpState {
  const s = freshLpState();
  if (o.position) {
    s.positionMint = "train-position";
    s.openedAt = now - int(r, 60, 6 * 1440) * 60_000;
  }
  s.outOfRangeSince = o.outMin === undefined || o.outMin === null ? null : now - o.outMin * 60_000 - int(r, 0, 59) * 1000;
  const reb = o.rebalances ?? (r() < 0.5 ? 0 : int(r, 0, 2));
  if (reb > 0) {
    s.rebalancesToday = reb;
    s.rebalancesDay = utcDay(now);
  }
  s.lastActionAt = r() < 0.15 ? null : now - int(r, 5, 3 * 1440) * 60_000;
  s.feesCollectedUsd = o.feesCollected ?? round(between(r, 0, 2.5), 2);
  s.lvrEstimateUsd = o.lvr ?? round(between(r, 0, 3), 2);
  s.wallet = "train-wallet";
  return s;
}

const shownRatio = (m: MarketState, h: Lookback) => (m.stats[h] ? round(m.stats[h]!.gateRatio) : null);

/** A value from the grid on the wanted side of x (strictly, by `gap`), or null. */
function gridPick(r: Rng, grid: readonly number[], x: number, side: "below" | "atOrBelow" | "above", gap = 0.01): number | null {
  const xs = grid.filter((v) => (side === "above" ? v > x + gap : side === "below" ? v < x - gap : v <= x));
  return xs.length ? pick(r, xs) : null;
}

function randomSpec(r: Rng, o: Partial<LpSpec> = {}): LpSpec {
  const enter = pick(r, ENTER_GRID);
  const leaves = LEAVE_GRID.filter((l) => l <= enter);
  return {
    enter,
    lookbackH: pick(r, LP_LOOKBACKS_H),
    leave: r() < 0.8 && leaves.length ? pick(r, leaves) : null,
    width: { k: "fixed", pct: pick(r, WIDTH_GRID) },
    waitMin: r() < 0.85 ? pick(r, WAIT_GRID) : null,
    ...o,
  };
}

const posWidth = (spec: LpSpec, r: Rng) => (spec.width.k === "fixed" ? spec.width.pct : pick(r, [2, 3, 5, 8]));

/** One scenario of a family on state m, or null when the state can't give it (the caller redraws). */
export function makeLpScenario(r: Rng, family: LpFamily, m: MarketState, pool: LpPool, phrasing: number, want: boolean): Omit<LpScenario, "id" | "split"> | null {
  let spec: LpSpec;
  let config: LpConfig;
  let position: LpPositionState | null = null;
  let balances: LpBalances;
  let state: LpState;
  let statsOk = true;
  const now = m.ts * 1000;
  const funded = () => wallet(r, pool, m, between(r, 20, 90));
  // σ is read from the gate's lookback stats, which the prompt labels as 24 h: σ theses gate on 24 h.
  const lb: Lookback = family === "sigma_width" ? 24 : pick(r, LP_LOOKBACKS_H);
  const R = shownRatio(m, lb);
  if (R === null && family !== "no_stats") return null;

  switch (family) {
    case "gate_enter": {
      const enter = gridPick(r, ENTER_GRID, R!, want ? "atOrBelow" : "above");
      if (enter === null) return null;
      spec = randomSpec(r, { enter, lookbackH: lb });
      if (spec.leave !== null && spec.leave > enter) spec.leave = null;
      config = baseConfig(spec, pool, r);
      balances = funded();
      state = lpState(r, now, { position: false });
      break;
    }
    case "gate_leave": {
      const band = pick(r, ["close", "band", "above"] as const);
      let leave: number | null;
      let enter: number | null;
      if (band === "close") {
        leave = gridPick(r, LEAVE_GRID, R!, "above");
        enter = leave === null ? null : pick(r, ENTER_GRID.filter((e) => e >= leave!));
      } else if (band === "band") {
        leave = gridPick(r, LEAVE_GRID, R!, "atOrBelow");
        enter = gridPick(r, ENTER_GRID, R!, "above");
      } else {
        enter = gridPick(r, ENTER_GRID, R!, "atOrBelow");
        leave = enter === null ? null : pick(r, LEAVE_GRID.filter((l) => l <= enter!));
      }
      if (leave === null || enter === null || leave > enter) return null;
      spec = randomSpec(r, { enter, leave, lookbackH: lb });
      config = baseConfig(spec, pool, r);
      ({ position, balances } = openPosition(r, pool, m, { inRange: true, widthPct: posWidth(spec, r) }));
      state = lpState(r, now, { position: true });
      break;
    }
    case "recentre":
    case "rebalance_cap":
    case "sigma_width": {
      const opening = family === "sigma_width" ? r() < 0.7 : family === "rebalance_cap" ? r() < 0.4 : false;
      const enter = gridPick(r, ENTER_GRID, R!, family === "recentre" || r() < 0.85 ? "atOrBelow" : "above");
      if (enter === null) return null;
      const leaves = LEAVE_GRID.filter((l) => l <= enter && l < R! - 0.01);
      const leave = r() < 0.8 && leaves.length ? pick(r, leaves) : null;
      const waitMin = family === "recentre" ? pick(r, WAIT_GRID.filter((w) => w > 0 || want)) : pick(r, WAIT_GRID);
      spec = randomSpec(r, { enter, leave, lookbackH: lb, waitMin });
      if (family === "sigma_width") spec.width = { k: "sigma", mult: pick(r, K_GRID), minPct: pick(r, MIN_GRID) };
      let reb: number | undefined;
      if (family === "rebalance_cap") {
        spec.maxPerDay = pick(r, CAP_GRID);
        reb = Math.max(0, spec.maxPerDay - (want ? 1 + int(r, 0, 1) : 0));
        if (reb === spec.maxPerDay && r() < 0.3) reb = spec.maxPerDay + 1;
      }
      config = baseConfig(spec, pool, r);
      if (reb !== undefined) config.maxRebalancesPerDay = Math.min(48, Math.max(config.maxRebalancesPerDay, reb + 2));
      if (opening) {
        balances = funded();
        state = lpState(r, now, { position: false, rebalances: reb });
      } else {
        const wait = spec.waitMin ?? pick(r, [30, 60, 240]);
        const outMin = want || wait === 0 ? wait + int(r, 0, Math.max(5, wait)) * (r() < 0.15 ? 0 : 1) : int(r, 0, wait - 1);
        ({ position, balances } = openPosition(r, pool, m, { inRange: false, widthPct: posWidth(spec, r) }));
        state = lpState(r, now, { position: true, outMin, rebalances: reb });
      }
      break;
    }
    case "il_exit": {
      const enter = gridPick(r, ENTER_GRID, R!, "atOrBelow") ?? pick(r, ENTER_GRID);
      const leaves = LEAVE_GRID.filter((l) => l <= enter && l < R! - 0.01);
      spec = randomSpec(r, { enter, lookbackH: lb, leave: leaves.length && r() < 0.7 ? pick(r, leaves) : null, ilExit: true });
      config = baseConfig(spec, pool, r);
      const inRange = r() < 0.75;
      ({ position, balances } = openPosition(r, pool, m, { inRange, widthPct: posWidth(spec, r) }));
      const uncollected = round(position.feesB * m.usd.b, 2);
      const collected = round(between(r, 0, 2.5), 2);
      const fees = round(collected + uncollected);
      const lvr = r() < 0.12 ? fees : want ? round(fees + between(r, 0.01, 2)) : round(Math.max(0, fees - between(r, 0.01, Math.max(0.02, fees))));
      const wait = spec.waitMin ?? 60;
      state = lpState(r, now, { position: true, feesCollected: collected, lvr, outMin: inRange ? null : int(r, 0, Math.max(0, wait - 1)) });
      break;
    }
    case "exit_mode": {
      spec = randomSpec(r, { lookbackH: lb });
      config = { ...baseConfig(spec, pool, r), mode: "exit" };
      if (want) {
        ({ position, balances } = openPosition(r, pool, m, { inRange: r() < 0.6, widthPct: posWidth(spec, r) }));
        state = lpState(r, now, { position: true, outMin: null });
        if (position.lowerPrice > m.price || position.upperPrice < m.price) state.outOfRangeSince = now - int(r, 1, 300) * 60_000;
      } else {
        balances = funded();
        state = lpState(r, now, { position: false });
      }
      break;
    }
    case "pending": {
      const enter = gridPick(r, ENTER_GRID, R!, "atOrBelow") ?? pick(r, ENTER_GRID);
      spec = randomSpec(r, { enter, lookbackH: lb });
      if (spec.leave !== null && spec.leave > enter) spec.leave = null;
      config = baseConfig(spec, pool, r);
      if (r() < 0.5) {
        balances = funded();
        state = lpState(r, now, { position: false });
      } else {
        ({ position, balances } = openPosition(r, pool, m, { inRange: false, widthPct: posWidth(spec, r) }));
        state = lpState(r, now, { position: true, outMin: (spec.waitMin ?? 0) + int(r, 1, 120) });
      }
      state.pendingSignature = "5xTrainPendingSig";
      state.pendingSince = now - int(r, 10, 170) * 1000;
      break;
    }
    case "no_stats": {
      spec = randomSpec(r, { lookbackH: lb });
      config = baseConfig(spec, pool, r);
      statsOk = false;
      if (r() < 0.5) {
        balances = funded();
        state = lpState(r, now, { position: false });
      } else {
        const inRange = r() < 0.5;
        ({ position, balances } = openPosition(r, pool, m, { inRange, widthPct: posWidth(spec, r) }));
        state = lpState(r, now, { position: true, outMin: inRange ? null : (spec.waitMin ?? 0) + int(r, 1, 300) });
      }
      break;
    }
    case "tight": {
      const kind = pick(r, ["gate", "range", "daily", "wait", "regate"] as const);
      const enter = gridPick(r, ENTER_GRID, R!, "atOrBelow");
      if (enter === null) return null;
      const leaves = LEAVE_GRID.filter((l) => l <= enter && l < R! - 0.01);
      spec = randomSpec(r, { enter, lookbackH: lb, leave: leaves.length ? pick(r, leaves) : null, waitMin: pick(r, WAIT_GRID) });
      config = baseConfig(spec, pool, r);
      let opening = true;
      let outMin: number | null = null;
      let reb: number | undefined;
      if (kind === "gate") {
        const e2 = gridPick(r, ENTER_GRID, R!, "above");
        if (e2 === null) return null;
        config.gateEnter = e2;
      } else if (kind === "range") {
        const w = pick(r, [1, 1.5, 2, 2.5]);
        spec.width = { k: "fixed", pct: w };
        config.minRangeWidthPct = pick(r, [2, 3, 5].filter((x) => x > w));
        config.rangeWidthPct = Math.max(config.rangeWidthPct, config.minRangeWidthPct);
      } else if (kind === "daily") {
        reb = pick(r, [1, 2, 3, 4]);
        config.maxRebalancesPerDay = reb;
      } else if (kind === "wait") {
        opening = false;
        const t = pick(r, [0, 15, 30, 60]);
        spec.waitMin = t;
        config.recentreWaitMin = pick(r, [120, 240, 720]);
        outMin = t + int(r, 0, config.recentreWaitMin - t - 1);
      } else {
        opening = false;
        const l2 = gridPick(r, LEAVE_GRID.filter((l) => l <= enter), R!, "above");
        if (l2 === null) return null;
        config.gateLeave = l2;
        config.gateEnter = Math.max(config.gateEnter, l2);
        spec.waitMin = pick(r, [0, 15, 30, 60]);
        config.recentreWaitMin = spec.waitMin;
        outMin = spec.waitMin + int(r, 0, 90);
      }
      if (opening) {
        balances = funded();
        state = lpState(r, now, { position: false, rebalances: reb });
      } else {
        ({ position, balances } = openPosition(r, pool, m, { inRange: false, widthPct: posWidth(spec, r) }));
        state = lpState(r, now, { position: true, outMin });
      }
      break;
    }
  }

  const thesis = thesisText(spec, phrasing);
  const input = inputFor(m, pool, config, thesis, position, balances, state, statsOk);
  const t = traceLp(spec, input);
  if (t.ambiguous) return null;
  if (family === "tight" && t.blockedBy.length === 0) return null;
  return { family, phrasing, pool: m.pool, ts: m.ts, spec, input, gold: t.gold };
}

/** `count` scenarios, families by weight, phrasings from `phrasings`, states from `states`. */
export function generateLp(r: Rng, states: StatePool, poolOf: (name: string) => LpPool, count: number, phrasings: readonly number[]): Omit<LpScenario, "id" | "split">[] {
  if (!states.size) throw new Error(`no ${states.split} states`);
  const plan: LpFamily[] = [];
  for (const f of LP_FAMILIES) for (let i = 0; i < WEIGHTS[f]; i++) plan.push(f);
  const out: Omit<LpScenario, "id" | "split">[] = [];
  for (let i = 0; i < count; i++) {
    const family = plan[Math.floor((i * plan.length) / count) % plan.length]!;
    // The outcome is drawn once per row, so redrawing a state doesn't drift toward the easy side.
    const want = r() < 0.5;
    for (let attempt = 0; attempt < 400; attempt++) {
      const m = states.at(Math.floor(r() * states.size));
      if (!m) continue;
      const s = makeLpScenario(r, family, m, poolOf(m.pool), pick(r, phrasings), attempt < 300 ? want : !want);
      if (s) {
        out.push(s);
        break;
      }
    }
  }
  return out;
}

// ---- scoring -------------------------------------------------------------------------------------

export interface LpScore {
  valid: boolean;
  correct: boolean;
  /** OPEN or REBALANCE where the gold is not that action: the costly mistake. */
  falseAction: boolean;
  /** HOLD where the gold acts. */
  missedAction: boolean;
  /** An OPEN or REBALANCE the agent would refuse (the guardrails, or a mismatch with the chain). */
  guardrailReject: boolean;
}

/** Right action; for OPEN and REBALANCE each side of the range within 10% of the gold's. */
export function scoreLp(s: Pick<LpScenario, "gold" | "input">, d: LpDecision | null): LpScore {
  const g = s.gold;
  if (!d) return { valid: false, correct: false, falseAction: false, missedAction: g.action !== "HOLD", guardrailReject: false };
  const opens = d.action === "OPEN" || d.action === "REBALANCE";
  let guardrailReject = false;
  if (opens) {
    const plan = planFromDecision(s.input, d);
    guardrailReject =
      plan.action.kind === "HOLD" ||
      !validateForTraining(plan.action, {
        config: s.input.config,
        paused: false,
        localWallet: s.input.localWallet,
        now: s.input.now,
        gateRatio: s.input.stats?.gateRatio ?? null,
        rebalancesToday: rebalancesToday(s.input.state, s.input.now),
        outOfRangeSince: s.input.state.outOfRangeSince,
        pendingTx: s.input.state.pendingSignature !== null,
        oracleDeviationPct: 0, // replays have no oracle reading: it agrees
        solUsd: null, // replays quote no rent, so it is never weighed
      }).ok;
  }
  const near = (a: number | null, b: number | null) => a !== null && b !== null && Math.abs(a - b) <= 0.1 * b;
  const correct = d.action === g.action && (!opens || (near(d.rangeLowerPct, g.rangeLowerPct) && near(d.rangeUpperPct, g.rangeUpperPct)));
  return { valid: true, correct, falseAction: opens && d.action !== g.action, missedAction: g.action !== "HOLD" && d.action === "HOLD", guardrailReject };
}

/** The range an OPEN/REBALANCE gold names, in prices (for the tests). */
export const goldRange = (s: LpScenario) =>
  s.gold.rangeLowerPct === null || s.gold.rangeUpperPct === null ? null : decisionRange(s.input.price, s.gold.rangeLowerPct, s.gold.rangeUpperPct);
