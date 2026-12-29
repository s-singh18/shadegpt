// The keeper's price source against fake RPC reads built from the golden Pyth account.
import { PRICE_UPDATE_V2, PYTH_RECEIVER_ID } from "@shade/shared";
import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import { FallbackPriceSource, HermesPriceSource, MockPriceSource, PriceSourceError, PythPullPriceSource, type ReadOwnedAccounts } from "../src/adapters/priceSource";
import { PYTH_FEEDS } from "../src/adapters/solanaVault";

/** Same bytes as packages/shared/test/pythPull.test.ts and the Rust golden test. */
const GOLDEN =
  "22f123639d7ef4cdf054f20d5add5750614564ec2b060a7d7bbf56ab8c7a2a8f" +
  "cb141960108c11ee01ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" +
  "a72fa36201000000112e200000000000f8ffffffdbae2c6b00000000daae2c6b00000000d6c68860010000" +
  "00c261210000000000100efa1f0000000000";
const T = 1_798_090_459; // its publish_time

function update(publishTime: number, edit?: (d: Uint8Array) => void): Uint8Array {
  const d = hexToBytes(GOLDEN);
  new DataView(d.buffer).setBigInt64(PRICE_UPDATE_V2.PUBLISH_TIME, BigInt(publishTime), true);
  edit?.(d);
  return d;
}

function reader(byAddress: Record<string, { owner: string; data: Uint8Array } | null>): ReadOwnedAccounts {
  return async (addrs) => addrs.map((a) => byAddress[a] ?? null);
}

const pyth = (data: Uint8Array) => ({ owner: PYTH_RECEIVER_ID, data });

function source(accounts: Record<string, { owner: string; data: Uint8Array } | null>, now = T + 10) {
  return new PythPullPriceSource({
    feedId: PYTH_FEEDS.SOL,
    quoteDecimals: 6,
    accounts: Object.keys(accounts),
    maxAgeSecs: 60,
    read: reader(accounts),
    now: () => now,
  });
}

describe("PythPullPriceSource", () => {
  it("picks the freshest acceptable update and names its account", async () => {
    const p = await source({ A: pyth(update(T - 20)), B: pyth(update(T)), C: pyth(update(T - 5)) }).latest();
    expect(p.account).toBe("B");
    expect(p.price).toBe(59_498_290n);
    expect(p.confBps).toBe(4);
    expect(p.publishTime).toBe(T);
  });

  it("skips accounts refresh_price would refuse, however fresh", async () => {
    const p = await source({
      notPyth: { owner: "11111111111111111111111111111111", data: update(T + 5) },
      partial: pyth(update(T + 5, (d) => (d[PRICE_UPDATE_V2.VERIFICATION_LEVEL] = 0))),
      otherFeed: pyth(update(T + 5, (d) => (d[PRICE_UPDATE_V2.FEED_ID] = d[PRICE_UPDATE_V2.FEED_ID]! ^ 0xff))),
      missing: null,
      good: pyth(update(T)),
    }).latest();
    expect(p.account).toBe("good");
  });

  it("refuses an old price however recently it was posted, keeping a safety margin", async () => {
    // 60 s limit, 5 s margin: 55 s old is the oldest it will hand out.
    await expect(source({ A: pyth(update(T)) }, T + 55).latest()).resolves.toMatchObject({ account: "A" });
    await expect(source({ A: pyth(update(T, (d) => new DataView(d.buffer).setBigUint64(PRICE_UPDATE_V2.POSTED_SLOT, 2n ** 60n, true))) }, T + 56).latest()).rejects.toThrow(
      /StalePrice×1/,
    );
  });

  it("throws with counts, not data, when nothing is usable", async () => {
    const err = await source({ A: pyth(update(T - 3600)), B: null, C: { owner: "x", data: update(T) } })
      .latest()
      .catch((e) => e);
    expect(err).toBeInstanceOf(PriceSourceError);
    expect(err.message).toBe("no fresh Pyth update among 3 account(s): StalePrice×1, missing×1, BadFeed×1");
  });

  it("needs at least one account", () => {
    expect(() => source({})).toThrow(PriceSourceError);
  });
});

describe("MockPriceSource", () => {
  it("hands out a settable price with no account behind it", async () => {
    let now = T;
    const m = new MockPriceSource(60_000_000n, 3, () => now);
    expect(await m.latest()).toEqual({ price: 60_000_000n, confBps: 3, postedSlot: 0n, publishTime: T, account: null });
    now = T + 30;
    m.set(61_000_000n);
    expect(await m.latest()).toMatchObject({ price: 61_000_000n, confBps: 3, publishTime: T + 30 });
    m.set(62_000_000n, 3, T - 999);
    expect((await m.latest()).publishTime).toBe(T - 999);
  });

  it("refuses a non-positive price", () => {
    expect(() => new MockPriceSource(0n)).toThrow(PriceSourceError);
    expect(() => new MockPriceSource(1n).set(-1n)).toThrow(PriceSourceError);
  });
});

describe("HermesPriceSource", () => {
  // The golden update's raw fields, so the off-chain conversion is checked against the on-chain one.
  const g = new DataView(hexToBytes(GOLDEN).buffer);
  const raw = { price: g.getBigInt64(PRICE_UPDATE_V2.PRICE, true), conf: g.getBigUint64(PRICE_UPDATE_V2.CONF, true), expo: g.getInt32(PRICE_UPDATE_V2.EXPONENT, true) };
  const feed = PYTH_FEEDS.SOL.replace(/^0x/, "");
  const hermes = (body: unknown, status = 200) => {
    const calls: { url: string; auth: string | null }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization ?? null });
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    return { fetchFn, calls };
  };
  const body = (publishTime: number) => ({ parsed: [{ id: feed, price: { price: raw.price.toString(), conf: raw.conf.toString(), expo: raw.expo, publish_time: publishTime } }] });
  const src = (fetchFn: typeof fetch, now = T + 10, apiKey: string | null = "k") =>
    new HermesPriceSource({ hermesUrl: "https://hermes.test/", apiKey, feedId: PYTH_FEEDS.SOL, quoteDecimals: 6, maxAgeSecs: 120, fetchFn, now: () => now });

  it("converts exactly as the on-chain decoder does, with no account to refresh from", async () => {
    const onChain = await source({ A: pyth(update(T)) }).latest();
    const { fetchFn, calls } = hermes(body(T));
    const p = await src(fetchFn).latest();
    expect(p.price).toBe(onChain.price);
    expect(p.confBps).toBe(onChain.confBps);
    expect(p.publishTime).toBe(T);
    expect(p.account).toBeNull();
    expect(calls[0]!.url).toBe(`https://hermes.test/v2/updates/price/latest?ids[]=0x${feed}&parsed=true`);
    expect(calls[0]!.auth).toBe("Bearer k");
  });

  it("refuses a stale price, a missing feed and an HTTP error, never guessing", async () => {
    await expect(src(hermes(body(T)).fetchFn, T + 116).latest()).rejects.toThrow(/stale/);
    await expect(src(hermes({ parsed: [] }).fetchFn).latest()).rejects.toBeInstanceOf(PriceSourceError);
    await expect(src(hermes({}, 401).fetchFn).latest()).rejects.toThrow(/401/);
  });

  it("sends no Authorization header without a key", async () => {
    const { fetchFn, calls } = hermes(body(T));
    await src(fetchFn, T + 10, null).latest();
    expect(calls[0]!.auth).toBeNull();
  });
});

describe("FallbackPriceSource", () => {
  it("uses the first fresh source, and the next only when it fails", async () => {
    const fresh = new MockPriceSource(150_000_000n);
    const onChain = source({ A: pyth(update(T)) });
    expect((await new FallbackPriceSource(onChain, fresh).latest()).account).toBe("A");
    const stale = source({ A: pyth(update(T - 1000)) });
    expect((await new FallbackPriceSource(stale, fresh).latest()).price).toBe(150_000_000n);
  });

  it("names every refusal when none has a price", async () => {
    const stale = source({ A: pyth(update(T - 1000)) });
    const err = await new FallbackPriceSource(stale, stale).latest().catch((e) => e);
    expect(err).toBeInstanceOf(PriceSourceError);
    expect(err.message).toMatch(/^no fresh price \(pyth-pull: .*StalePrice.*; pyth-pull: .*\)$/);
  });
});
