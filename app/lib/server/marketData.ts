// Prices and candles for the Perps page, from Binance's public market-data mirror (no key), the same
// source the perp agent and its backtest use. Fetched by this server because the page's CSP allows
// no third party. A request names a market and a timeframe and nothing else, and one cached answer
// serves everyone, so it says nothing about any user's orders. Display only: perps will fill at Pyth.
import { type Candle, type MarketTicker, PERP_SYMBOLS, type PerpSymbol, type Timeframe } from "../perps/markets";
import { HttpError } from "./http";

const BASE = "https://data-api.binance.vision/api/v3";
export const TICKER_TTL_MS = 3_000;
export const CANDLE_TTL_MS = 15_000;
export const CANDLE_BARS = 160;

interface Entry {
  at: number;
  value: Promise<unknown>;
}

export class MarketData {
  private readonly cache = new Map<string, Entry>();

  constructor(
    private readonly fetchJson: (url: string) => Promise<unknown> = async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000), cache: "no-store" });
      if (!res.ok) throw new Error(`market data → ${res.status}`);
      return res.json();
    },
    private readonly now: () => number = Date.now,
  ) {}

  /** One upstream request per key per TTL, shared by everyone waiting. Failures aren't kept. */
  private cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ttl) return hit.value as Promise<T>;
    const value = load().catch((e: Error) => {
      if (this.cache.get(key)?.value === value) this.cache.delete(key);
      console.error(`[market] ${e.message}`);
      throw new HttpError(503, "unavailable", "Market data isn't available right now.");
    });
    this.cache.set(key, { at: this.now(), value });
    return value;
  }

  tickers(): Promise<MarketTicker[]> {
    return this.cached("tickers", TICKER_TTL_MS, async () => {
      const symbols = encodeURIComponent(JSON.stringify(PERP_SYMBOLS.map((s) => `${s}USDT`)));
      const rows = (await this.fetchJson(`${BASE}/ticker/24hr?type=MINI&symbols=${symbols}`)) as Record<string, string>[];
      return PERP_SYMBOLS.map((symbol) => {
        const r = rows.find((x) => x.symbol === `${symbol}USDT`);
        const [price, open, high24h, low24h] = [Number(r?.lastPrice), Number(r?.openPrice), Number(r?.highPrice), Number(r?.lowPrice)];
        if (![price, open, high24h, low24h].every((n) => Number.isFinite(n) && n > 0)) throw new Error(`no usable ${symbol} ticker`);
        return { symbol, price, change24h: (price / open - 1) * 100, high24h, low24h };
      });
    });
  }

  candles(symbol: PerpSymbol, tf: Timeframe): Promise<Candle[]> {
    return this.cached(`${symbol}:${tf}`, CANDLE_TTL_MS, async () => {
      const rows = (await this.fetchJson(`${BASE}/klines?symbol=${symbol}USDT&interval=${tf}&limit=${CANDLE_BARS}`)) as unknown[][];
      const out = rows.map((r) => ({ t: Math.floor(Number(r[0]) / 1000), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]) }));
      if (out.length === 0 || out.some((c) => ![c.t, c.o, c.h, c.l, c.c].every((n) => Number.isFinite(n) && n > 0))) throw new Error(`no usable ${symbol} candles`);
      return out;
    });
  }
}

let shared: MarketData | null = null;
export const marketData = () => (shared ??= new MarketData());
