import { describe, expect, it, vi } from "vitest";
import { MarketData, TICKER_TTL_MS } from "../lib/server/marketData";

const rows = ["SOL", "BTC", "ETH"].map((s) => ({ symbol: `${s}USDT`, lastPrice: "110", openPrice: "100", highPrice: "120", lowPrice: "90" }));

describe("market data", () => {
  it("shares one upstream request per TTL, in market order", async () => {
    let now = 0;
    const fetchJson = vi.fn(async (): Promise<unknown> => [...rows].reverse());
    const m = new MarketData(fetchJson, () => now);
    const [a] = await Promise.all([m.tickers(), m.tickers()]);
    expect(a.map((t) => t.symbol)).toEqual(["SOL", "BTC", "ETH"]);
    expect(a[0]!.change24h).toBeCloseTo(10);
    expect(fetchJson).toHaveBeenCalledTimes(1);
    now = TICKER_TTL_MS;
    await m.tickers();
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });

  it("answers 503 on a failure or an unusable price, and tries again next time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchJson = vi.fn(async (): Promise<unknown> => rows);
    fetchJson.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce([{ ...rows[0], lastPrice: "0" }]);
    const m = new MarketData(fetchJson, () => 0);
    await expect(m.tickers()).rejects.toMatchObject({ status: 503 });
    await expect(m.tickers()).rejects.toMatchObject({ status: 503 });
    expect(await m.tickers()).toHaveLength(3);
  });
});
