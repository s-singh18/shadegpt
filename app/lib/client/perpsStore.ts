"use client";
// Live prices plus the sample account (lib/perps/sample.ts), in this tab's memory only: nothing is
// signed or sent, and a reload starts over. Kept at module level so it survives page changes.
import { useCallback, useSyncExternalStore } from "react";
import type { Candle, MarketTicker, PerpSymbol, Timeframe } from "../perps/markets";
import { type OrderInput, type Refusal, type SampleState, addSample, closeSample, midsOf, onPrices, openSample, seedSample } from "../perps/sample";
import { usePolling } from "./hooks";

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error("Market data isn't available right now.");
  return (await res.json()) as T;
}

let state: SampleState | null = null;
let mids: bigint[] | null = null;
let pricedAt = 0;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
function set(next: SampleState) {
  if (next === state) return;
  state = next;
  listeners.forEach((l) => l());
}

/** A trade needs a price this recent, as the program will. */
export const PRICE_MAX_AGE_MS = 15_000;

async function loadTickers(): Promise<MarketTicker[]> {
  const { markets } = await getJson<{ markets: MarketTicker[] }>("/api/market/perps");
  mids = midsOf(markets.map((m) => m.price));
  pricedAt = Date.now();
  set(onPrices(state ?? seedSample(mids, pricedAt), mids, pricedAt));
  return markets;
}

export const useTickers = () => usePolling<MarketTicker[]>("perps:tickers", loadTickers, 4_000);

export function useCandles(symbol: PerpSymbol, tf: Timeframe) {
  const load = useCallback(async () => (await getJson<{ candles: Candle[] }>(`/api/market/candles?symbol=${symbol}&tf=${tf}`)).candles, [symbol, tf]);
  return usePolling<Candle[]>(`perps:candles:${symbol}:${tf}`, load, 15_000);
}

export const useSample = () => useSyncExternalStore(subscribe, () => state, () => null);

export const STALE = "Prices are out of date. Wait for the next update.";

function act(fn: (s: SampleState, mids: bigint[], now: number) => { state: SampleState; refusal?: Refusal }): Refusal | "stale" | null {
  const now = Date.now();
  if (!state || !mids || now - pricedAt > PRICE_MAX_AGE_MS) return "stale";
  const r = fn(state, mids, now);
  set(r.state);
  return r.refusal ?? null;
}
export const openPerp = (o: OrderInput) => act((s, m, now) => openSample(s, o, m, now));
export const closePerp = (id: number) => act((s, m, now) => closeSample(s, id, m, now));
export const addToPerp = (id: number, amount: bigint) => act((s, _m, now) => addSample(s, id, amount, now));
