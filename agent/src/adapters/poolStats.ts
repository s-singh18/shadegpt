// Trailing pool statistics for the LP gate: volume and realized variance from the pool's own
// 5-minute candles (GeckoTerminal, public market data), with the active liquidity and price read
// from the venue. The gate ratio is fees/LVR (packages/shared/src/clmm.ts), computed the same way
// as the backtests (findings/research/lp-backtest/harness.py).
//
// No user data leaves: the request names only a public pool address.
import { type LpPool, dailySigma, feesOverLvr } from "@shade/shared";
import { fetchJson } from "./http";
import type { LpPoolState } from "./lpVenue";

type Http = <T>(url: string, init?: Parameters<typeof fetchJson>[1]) => Promise<T>;

export interface PoolStats {
  price: number;
  /** Volume over the lookback, token B. */
  volumeB: number;
  /** Sum of squared 5-minute log returns over the lookback. */
  varianceSum: number;
  /** Bars the sums cover (5-minute). */
  bars: number;
  /** Trailing fees/LVR over the lookback. */
  gateRatio: number;
  /** Realized daily volatility (a fraction) over the lookback. */
  dailySigma: number;
  /** Volume over the last 24 h, token B. */
  volume24hB: number;
}

export interface PoolStatsSource {
  /** null when the stats cannot be read: the policy then holds (never opens or closes on a missing signal). */
  stats(pool: LpPool, state: LpPoolState, lookbackH: number): Promise<PoolStats | null>;
}

export const BARS_PER_DAY = 288;

/** Sums over candles [ts, o, h, l, c, v], oldest first, filling missing 5-minute bars flat. */
export function statsFromCandles(candles: number[][], state: LpPoolState, lookbackH: number): PoolStats | null {
  const rows = candles.filter((r) => r.length >= 6 && r[4]! > 0).sort((a, b) => a[0]! - b[0]!);
  if (rows.length < 2) return null;
  const want = lookbackH * 12;
  const last = rows.at(-1)![0]!;
  const from = last - want * 300;
  let varianceSum = 0;
  let volumeB = 0;
  let volume24hB = 0;
  let prev: number | null = null;
  for (const r of rows) {
    const t = r[0]!;
    if (t <= from) {
      prev = r[4]!;
      continue;
    }
    if (prev !== null) varianceSum += Math.log(r[4]! / prev) ** 2;
    volumeB += r[5]!;
    if (t > last - BARS_PER_DAY * 300) volume24hB += r[5]!;
    prev = r[4]!;
  }
  const bars = want;
  // A window with under half its bars present is not a reading.
  const present = rows.filter((r) => r[0]! > from).length;
  if (present < want / 2) return null;
  const gateRatio = feesOverLvr({
    feeRate: state.feeRate,
    protocolFeeRate: state.protocolFeeRate,
    volumeB,
    varianceSum,
    activeLiquidity: state.activeLiquidity,
    price: state.price,
  });
  return { price: state.price, volumeB, varianceSum, bars, gateRatio, dailySigma: dailySigma(varianceSum, bars, BARS_PER_DAY), volume24hB };
}

export class GeckoPoolStats implements PoolStatsSource {
  private cache = new Map<string, { at: number; candles: number[][] }>();

  constructor(
    private readonly http: Http = fetchJson,
    private readonly now: () => number = Date.now,
    private readonly baseUrl = "https://api.geckoterminal.com/api/v2/networks/solana/pools",
  ) {}

  async stats(pool: LpPool, state: LpPoolState, lookbackH: number): Promise<PoolStats | null> {
    try {
      const candles = await this.candles(pool);
      return statsFromCandles(candles, state, lookbackH);
    } catch {
      return null;
    }
  }

  /** 72 h of 5-minute candles (864 bars, one call), cached for 4 minutes: public API, 30 calls a minute. */
  private async candles(pool: LpPool): Promise<number[][]> {
    const hit = this.cache.get(pool.address);
    if (hit && this.now() - hit.at < 4 * 60_000) return hit.candles;
    const url = `${this.baseUrl}/${pool.address}/ohlcv/minute?aggregate=5&limit=900&currency=token&token=${pool.mintA}`;
    const j = await this.http<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(url, { headers: { Accept: "application/json" }, timeoutMs: 10_000 });
    const candles = j.data?.attributes?.ohlcv_list ?? [];
    this.cache.set(pool.address, { at: this.now(), candles });
    return candles;
  }
}

/**
 * Stats for tests and LP_VENUE=mock: set the ratio and σ directly, or null to fail. A
 * `gateRatioPath` makes the ratio move with time (dev runs), so the gate opens and closes.
 */
export class MockPoolStats implements PoolStatsSource {
  constructor(
    public reading: { gateRatio: number; dailySigma: number } | null = { gateRatio: 1.5, dailySigma: 0.03 },
    private readonly opts: { gateRatioPath?: (now: number) => number; now?: () => number } = {},
  ) {}

  async stats(_pool: LpPool, state: LpPoolState, lookbackH: number): Promise<PoolStats | null> {
    if (!this.reading) return null;
    const bars = lookbackH * 12;
    const varianceSum = this.reading.dailySigma ** 2 * (bars / BARS_PER_DAY);
    const gateRatio = this.opts.gateRatioPath ? this.opts.gateRatioPath((this.opts.now ?? Date.now)()) : this.reading.gateRatio;
    return { price: state.price, volumeB: 0, varianceSum, bars, gateRatio, dailySigma: this.reading.dailySigma, volume24hB: 0 };
  }
}
