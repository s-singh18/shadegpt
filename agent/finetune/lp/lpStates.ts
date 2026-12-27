// Market states for the LP fine-tune track, from the pools' own 5-minute candles (public market
// data, cached by findings/research/lp-backtest/fetch_all.py). Each state is one pool at one bar: the
// price, USD prices for both tokens, the active liquidity, and PoolStats over 6, 24 and 72 h,
// computed by the agent's own statsFromCandles (so feesOverLvr and dailySigma from clmm.ts, the
// same numbers the live agent reads). Liquidity follows harness.py: today's snapshot scaled by
// DefiLlama's daily TVL history when there is one.
//
// The split is fixed in time, so a refetched cache can't move it: states before HOLDOUT_FROM are
// training states (after a 3-day warmup for the 72 h lookback), states from it on are eval states.
// One pool (HELD_OUT_POOL) is eval-only: none of its bars train.
//
// Only public market data. Never users' strategies, memory or receipts.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { LP_POOLS, type LpPool } from "@shade/shared";
import type { LpPoolState } from "../../src/adapters/lpVenue";
import { type PoolStats, statsFromCandles } from "../../src/adapters/poolStats";
import { LP_LOOKBACKS_H } from "../../src/llm/lpPrompt";

export const LP_DATA_DIR = path.join(import.meta.dirname, "../../../findings/research/lp-backtest/data");
/** The backtests' held-out 30 days start here (SOL/USDC's last cached bar was 2026-12-26T23:30Z). */
export const HOLDOUT_FROM = Date.parse("2026-11-27T00:00:00Z") / 1000;
export const WARMUP_S = 3 * 86_400;
/** Training pools (5-minute bars, a SOL side so USD prices are known). Missing ones are skipped. */
export const TRAIN_POOLS = ["SOL-USDC", "SOL-ZEC", "SOL-JLP"] as const;
/** Eval-only: never a training state. */
export const HELD_OUT_POOL = "SOL-whETH";
/** Where eval states come from: the training pools' last 30 days, and all of the held-out pool. */
export const EVAL_POOLS = ["SOL-USDC", "SOL-ZEC", HELD_OUT_POOL] as const;

export type Lookback = (typeof LP_LOOKBACKS_H)[number];

export interface PoolSeries {
  name: string;
  pool: LpPool;
  protocolFeeRate: number;
  /** [ts (s), open, high, low, close, volume in token B], oldest first, closes > 0. */
  bars: number[][];
  /** Active liquidity per bar, human units. */
  L: number[];
  liqSource: "defillama-tvl" | "snapshot" | "synthetic";
  /** USD per SOL at a bar's ts, or null (from SOL/USDC's closes). */
  solUsd: (ts: number) => number | null;
}

export interface MarketState {
  pool: string;
  ts: number;
  window: "train" | "eval";
  price: number;
  usd: { a: number; b: number };
  poolState: LpPoolState;
  stats: Record<Lookback, PoolStats | null>;
}

interface Meta {
  address: string;
  tickSpacing: number;
  feeRate: number;
  protocolFeeRate: number;
  liquidity: string;
  price: string;
  tokenMintA: string;
  tokenMintB: string;
  tokenA: { symbol: string; decimals: number };
  tokenB: { symbol: string; decimals: number };
}

/** The pool as the prompt names it: the allow-listed entry for SOL/USDC, otherwise built from the meta. */
function poolFromMeta(m: Meta): LpPool {
  const listed = LP_POOLS.find((p) => p.address === m.address);
  if (listed) return listed;
  const fee = m.feeRate / 1e6;
  return {
    venue: "orca",
    address: m.address,
    name: `${m.tokenA.symbol}/${m.tokenB.symbol} ${Number((fee * 100).toFixed(4))}%`,
    mintA: m.tokenMintA,
    mintB: m.tokenMintB,
    symbolA: m.tokenA.symbol,
    symbolB: m.tokenB.symbol,
    decimalsA: m.tokenA.decimals,
    decimalsB: m.tokenB.decimals,
    tickSpacing: m.tickSpacing,
    feeRate: fee,
  };
}

/** harness.py's _liquidity: L(t) = L_now × TVL(day)/TVL_now × √(P_now/P(t)), clamped to 0.2–5×. */
export function liquiditySeries(bars: number[][], L_now: number, P_now: number, tvl: [number, number][]): { L: number[]; source: "defillama-tvl" | "snapshot" } {
  const rows = tvl.filter((r) => r[1] > 0);
  const lastTs = bars.at(-1)?.[0] ?? 0;
  if (rows.length < 30 || rows.at(-1)![0] < lastTs - 3 * 86_400) return { L: bars.map(() => L_now), source: "snapshot" };
  const tvlNow = rows.at(-1)![1];
  const days = new Map(rows.map(([t, v]) => [Math.floor(t / 86_400), v]));
  const first = Math.min(...days.keys());
  let last: number | null = null;
  const L = bars.map((b) => {
    let v = days.get(Math.floor(b[0]! / 86_400));
    if (v === undefined) v = last ?? days.get(first)!;
    last = v;
    const scale = (v / tvlNow) * Math.sqrt(P_now / b[4]!);
    return L_now * Math.min(5, Math.max(0.2, scale));
  });
  return { L, source: "defillama-tvl" };
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** The SOL/USDC closes by ts, for USD prices on other SOL pools. */
function solUsdLookup(dir: string): (ts: number) => number | null {
  const file = path.join(dir, "SOL-USDC", "bars5m.json");
  if (!existsSync(file)) return () => null;
  const m = new Map(readJson<number[][]>(file).filter((b) => b[4]! > 0).map((b) => [b[0]!, b[4]!]));
  return (ts) => m.get(ts) ?? m.get(ts - 300) ?? m.get(ts + 300) ?? null;
}

/** Load one cached pool, or null when it is not (yet) downloaded or has no SOL side. */
export function loadPool(name: string, dir = LP_DATA_DIR, solUsd = solUsdLookup(dir)): PoolSeries | null {
  const d = path.join(dir, name);
  if (!existsSync(path.join(d, "bars5m.json")) || !existsSync(path.join(d, "meta.json"))) return null;
  const meta = readJson<Meta>(path.join(d, "meta.json"));
  if (meta.tokenA.symbol !== "SOL" && meta.tokenB.symbol !== "SOL") return null;
  const bars = readJson<number[][]>(path.join(d, "bars5m.json")).filter((b) => b.length >= 6 && b[4]! > 0);
  const L_now = Number(meta.liquidity) * 10 ** (-(meta.tokenA.decimals + meta.tokenB.decimals) / 2);
  const tvl = existsSync(path.join(d, "tvl.json")) ? readJson<[number, number][]>(path.join(d, "tvl.json")) : [];
  const { L, source } = liquiditySeries(bars, L_now, Number(meta.price), tvl);
  return { name, pool: poolFromMeta(meta), protocolFeeRate: meta.protocolFeeRate / 1e4, bars, L, liqSource: source, solUsd };
}

/** USD per whole token A and B: SOL from SOL/USDC, USDC at 1, the other side through the pool price. */
export function usdAt(s: PoolSeries, ts: number, price: number): { a: number; b: number } | null {
  const { symbolA: A, symbolB: B } = s.pool;
  if (B === "USDC") return { a: price, b: 1 };
  const sol = A === "SOL" && B === "USDC" ? price : s.solUsd(ts);
  if (sol === null) return null;
  if (A === "SOL") return { a: sol, b: sol / price };
  if (B === "SOL") return { a: price * sol, b: sol };
  return null;
}

/** The state at bar i: stats over each lookback from the candles up to and including bar i. */
export function stateAt(s: PoolSeries, i: number): MarketState | null {
  const bar = s.bars[i]!;
  const ts = bar[0]!;
  const price = bar[4]!;
  const usd = usdAt(s, ts, price);
  if (!usd) return null;
  const poolState: LpPoolState = { address: s.pool.address, price, activeLiquidity: s.L[i]!, feeRate: s.pool.feeRate, protocolFeeRate: s.protocolFeeRate };
  // 72 h of 5-minute bars plus the one before the window, as GeckoPoolStats would have fetched.
  let a = i;
  while (a > 0 && s.bars[a - 1]![0]! > ts - 72 * 3600 - 300) a--;
  const window = s.bars.slice(a, i + 1);
  const stats = Object.fromEntries(LP_LOOKBACKS_H.map((h) => [h, statsFromCandles(window, poolState, h)])) as Record<Lookback, PoolStats | null>;
  return { pool: s.name, ts, window: ts >= HOLDOUT_FROM ? "eval" : "train", price, usd, poolState, stats };
}

/** Bar indices a split may draw from, every `every` bars. */
export function splitIndices(s: PoolSeries, split: "train" | "eval", every = 6): number[] {
  const first = s.bars[0]![0]!;
  const out: number[] = [];
  for (let i = 0; i < s.bars.length; i += every) {
    const ts = s.bars[i]![0]!;
    if (split === "train" ? ts >= first + WARMUP_S && ts < HOLDOUT_FROM : ts >= HOLDOUT_FROM && ts >= first + WARMUP_S) out.push(i);
  }
  return out;
}

/** A lazy source of states for one split, across pools (the held-out pool never trains). */
export class StatePool {
  private cache = new Map<string, MarketState | null>();
  readonly entries: { series: PoolSeries; i: number }[] = [];

  constructor(series: PoolSeries[], readonly split: "train" | "eval") {
    for (const s of series) {
      if (split === "train" && s.name === HELD_OUT_POOL) continue;
      for (const i of splitIndices(s, split)) this.entries.push({ series: s, i });
    }
  }

  get size(): number {
    return this.entries.length;
  }

  at(k: number): MarketState | null {
    const e = this.entries[k]!;
    const key = `${e.series.name}:${e.i}`;
    if (!this.cache.has(key)) this.cache.set(key, stateAt(e.series, e.i));
    return this.cache.get(key)!;
  }
}

/**
 * A synthetic SOL/USDC series (tests, and builds without the cache): a seeded random walk with
 * volatility and volume regimes, so the fees/LVR ratio crosses 1 both ways. Not market data.
 */
export function syntheticSeries(seed: number, days = 40, endTs = HOLDOUT_FROM + 20 * 86_400): PoolSeries {
  let x = seed >>> 0;
  const r = () => {
    x = (x + 0x6d2b79f5) >>> 0;
    let t = x;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const n = days * 288;
  const bars: number[][] = [];
  let p = 80;
  for (let i = 0; i < n; i++) {
    const regime = Math.floor(i / 288 / 3) % 3; // calm, busy, wild, three days each
    const sig = [0.0012, 0.0025, 0.005][regime]!;
    const vol = [40_000_000, 120_000_000, 200_000_000][regime]! / 288; // fees/LVR about 1.9, 1.1 and 0.5
    const z = (r() + r() + r() - 1.5) * 2;
    const o = p;
    p = p * Math.exp(sig * z);
    bars.push([endTs - (n - 1 - i) * 300, o, Math.max(o, p) * 1.0005, Math.min(o, p) * 0.9995, p, vol * (0.5 + r())]);
  }
  const pool = LP_POOLS[0]!;
  return { name: "SYNTH-SOL-USDC", pool, protocolFeeRate: 0.13, bars, L: bars.map(() => 9_000_000), liqSource: "synthetic", solUsd: () => null };
}
