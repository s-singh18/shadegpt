// Hourly candles for the perp signal (SOL) and its short filter (BTC): the same public source the
// backtest used (Binance's market-data mirror, data-api.binance.vision), and a mock. The request is
// the same for every user and carries nothing about them, so it leaks nothing about any strategy.
import { fetchJson } from "./http";

export interface Candle {
  /** Open time, ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** SOL for the signal; BTC for the short filter (PerpConfig.shortNeedsBtcDownH). */
export type CandleSymbol = "SOLUSDT" | "BTCUSDT";

export interface CandleSource {
  readonly kind: "binance" | "mock";
  /** The last `bars` closed hourly candles of `symbol` (SOL by default), oldest first (the bar still forming is dropped). */
  hourly(bars: number, now: number, symbol?: CandleSymbol): Promise<Candle[]>;
}

const HOUR = 3_600_000;
/** Bars the default rule needs: 720 for the 30-day reading, plus a margin. */
export const PERP_CANDLES_NEEDED = 1000;

/** SOLUSDT or BTCUSDT hourly klines from Binance's public mirror (no key, max 1000 a request). */
export class BinanceCandles implements CandleSource {
  readonly kind = "binance" as const;
  constructor(private readonly base = "https://data-api.binance.vision") {}

  async hourly(bars: number, now: number, symbol: CandleSymbol = "SOLUSDT"): Promise<Candle[]> {
    const limit = Math.min(1000, bars + 1);
    const rows = await fetchJson<unknown[][]>(`${this.base}/api/v3/klines?symbol=${symbol}&interval=1h&limit=${limit}`, { timeoutMs: 10_000 });
    const out: Candle[] = [];
    for (const r of rows) {
      const t = Number(r[0]);
      const closeTime = Number(r[6]);
      if (!(closeTime < now)) continue; // still forming
      out.push({ t, o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]) });
    }
    return out.slice(-bars);
  }
}

/**
 * Deterministic candles for tests and mock runs: closes from a path at each hour, or a list set
 * directly (setCloses). BTC follows SOL's closes unless it is given its own (a path, or setCloses
 * with "BTCUSDT"). Sample data only.
 */
export class MockCandles implements CandleSource {
  readonly kind = "mock" as const;
  private readonly set = new Map<CandleSymbol, { closes: number[]; lastOpen: number }>();

  constructor(
    private readonly path: (t: number) => number = (t) => 60 + 5 * Math.sin(t / (7 * 24 * HOUR)),
    private readonly btcPath: ((t: number) => number) | null = null,
  ) {}

  /** Use these closes for the most recent bars, the last one being the bar that opened at `lastOpen`. */
  setCloses(closes: number[], lastOpen: number, symbol: CandleSymbol = "SOLUSDT"): void {
    this.set.set(symbol, { closes, lastOpen });
  }

  async hourly(bars: number, now: number, symbol: CandleSymbol = "SOLUSDT"): Promise<Candle[]> {
    const own = this.set.get(symbol);
    const listed = own ?? (symbol === "BTCUSDT" && !this.btcPath ? this.set.get("SOLUSDT") : undefined);
    if (listed) {
      const end = listed.lastOpen;
      return listed.closes.slice(-bars).map((c, k, arr) => ({ t: end - (arr.length - 1 - k) * HOUR, o: c, h: c, l: c, c }));
    }
    const path = symbol === "BTCUSDT" && this.btcPath ? this.btcPath : this.path;
    const lastOpen = Math.floor(now / HOUR) * HOUR - HOUR; // the newest closed bar
    const out: Candle[] = [];
    for (let k = bars - 1; k >= 0; k--) {
      const t = lastOpen - k * HOUR;
      const c = path(t + HOUR);
      out.push({ t, o: c, h: c, l: c, c });
    }
    return out;
  }
}
