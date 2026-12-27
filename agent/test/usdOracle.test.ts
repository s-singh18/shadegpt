// Pyth USD prices for the LP path: push accounts first, Hermes for what they couldn't give fresh.
import { PRICE_UPDATE_V2, PYTH_RECEIVER_ID, PYTH_USD_FEEDS } from "@shade/shared";
import { describe, expect, it } from "vitest";
import type { ReadOwnedAccounts } from "../src/adapters/priceSource";
import { MockUsdOracle, PythUsdOracle, usdPrices } from "../src/adapters/usdOracle";

const NOW_S = 1_800_000_000;
const now = () => NOW_S * 1000;

/** A fully verified PriceUpdateV2 for a feed: price × 10^expo, published at publishTime. */
function update(feedId: string, price: bigint, expo: number, publishTime: number): Uint8Array {
  const L = PRICE_UPDATE_V2;
  const d = new Uint8Array(L.MIN_LEN);
  d.set(L.DISCRIMINATOR, 0);
  d[L.VERIFICATION_LEVEL] = L.FULL;
  d.set(Buffer.from(feedId, "hex"), L.FEED_ID);
  const v = new DataView(d.buffer);
  v.setBigInt64(L.PRICE, price, true);
  v.setBigUint64(L.CONF, price / 1000n, true);
  v.setInt32(L.EXPONENT, expo, true);
  v.setBigInt64(L.PUBLISH_TIME, BigInt(publishTime), true);
  return d;
}

const accounts = (byAccount: Record<string, Uint8Array | null>, calls: string[][] = []): ReadOwnedAccounts => async (addrs) => {
  calls.push(addrs);
  return addrs.map((a) => (byAccount[a] ? { owner: PYTH_RECEIVER_ID, data: byAccount[a]! } : null));
};

const SOL = PYTH_USD_FEEDS.SOL!;
const JLP = PYTH_USD_FEEDS.JLP!;

describe("PythUsdOracle", () => {
  it("reads SOL and JLP from the push accounts in one call, and shares it for the cache window", async () => {
    const calls: string[][] = [];
    const read = accounts({ [SOL.pushAccount]: update(SOL.feedId, 5_955_299_400n, -8, NOW_S - 18), [JLP.pushAccount]: update(JLP.feedId, 332_701_600n, -8, NOW_S - 18) }, calls);
    const o = new PythUsdOracle({ read, hermesUrl: "https://hermes.pyth.network", apiKey: null, now });
    const q = await o.usd(["SOL", "JLP", "USDC"]);
    expect(usdPrices(q)).toEqual({ SOL: 59.552994, JLP: 3.327016 });
    expect(q.SOL!.source).toBe("pyth-account");
    await o.usd(["SOL"]);
    expect(calls).toHaveLength(1);
  });

  it("leaves out a stale price, or one on the wrong feed or owner: never a guess", async () => {
    const read: ReadOwnedAccounts = async (addrs) =>
      addrs.map((a) =>
        a === SOL.pushAccount ? { owner: PYTH_RECEIVER_ID, data: update(SOL.feedId, 6_000_000_000n, -8, NOW_S - 120) } : { owner: "11111111111111111111111111111111", data: update(JLP.feedId, 1n, 0, NOW_S) },
      );
    const o = new PythUsdOracle({ read, hermesUrl: "https://hermes.pyth.network", apiKey: null, now });
    expect(await o.usd(["SOL", "JLP"])).toEqual({});
    const wrongFeed = new PythUsdOracle({ read: accounts({ [SOL.pushAccount]: update(JLP.feedId, 6_000_000_000n, -8, NOW_S) }), hermesUrl: "https://hermes.pyth.network", apiKey: null, now });
    expect(await wrongFeed.usd(["SOL"])).toEqual({});
  });

  it("falls back to Hermes, one feed per request, with the key; skips Pyth's hosts without one", async () => {
    const urls: string[] = [];
    const headers: unknown[] = [];
    const http = async <T,>(url: string, init?: { headers?: unknown }): Promise<T> => {
      urls.push(url);
      headers.push(init?.headers);
      const id = new URL(url).searchParams.get("ids[]")!;
      if (id === JLP.feedId) throw new Error("hermes.pyth.network → HTTP 403"); // a key not entitled to the feed
      return { parsed: [{ id, price: { price: "6012345678", expo: -8, publish_time: NOW_S - 2 } }] } as T;
    };
    const down: ReadOwnedAccounts = async () => {
      throw new Error("RPC down");
    };
    const o = new PythUsdOracle({ read: down, hermesUrl: "https://hermes.pyth.network", apiKey: "k", http, now });
    const q = await o.usd(["SOL", "JLP"]);
    expect(usdPrices(q)).toEqual({ SOL: 60.12345678 });
    expect(q.SOL!.source).toBe("hermes");
    expect(urls).toHaveLength(2);
    expect(headers[0]).toMatchObject({ Authorization: "Bearer k" });
    expect(urls[0]).toContain("ids%5B%5D="); // brackets percent-encoded: raw ones are refused
    const noKey = new PythUsdOracle({ read: down, hermesUrl: "https://hermes.pyth.network", apiKey: null, http, now });
    expect(await noKey.usd(["SOL"])).toEqual({});
    expect(urls).toHaveLength(2);
  });

  it("a stale Hermes price is left out too", async () => {
    const http = async <T,>(url: string): Promise<T> => ({ parsed: [{ id: new URL(url).searchParams.get("ids[]")!, price: { price: "6000000000", expo: -8, publish_time: NOW_S - 300 } }] }) as T;
    const o = new PythUsdOracle({ read: accounts({}), hermesUrl: "https://hermes.example", apiKey: null, http, now });
    expect(await o.usd(["SOL"])).toEqual({});
  });
});

describe("MockUsdOracle", () => {
  it("prices what its function returns, and nothing else", async () => {
    const o = new MockUsdOracle(() => ({ SOL: 60, JLP: 0 }), now);
    expect(await o.usd(["SOL", "JLP", "USDC"])).toEqual({ SOL: { price: 60, publishTime: NOW_S, source: "mock" } });
  });
});
