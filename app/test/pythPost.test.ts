// POST /api/pyth/post and its service: it skips when the push account is fresh, shares one post in
// flight, caps posts so the fee payer can't be drained, needs a session, is off by default, and
// never logs the Hermes key or an account.
import { MockPythPoster } from "@shade/shared/pythPost";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set() {}, delete() {} }) }));

const { FRESH_SECS, MAX_POSTS_PER_MIN, MAX_REQUESTS_PER_ACCOUNT_PER_MIN, PricePostService, setPricePostForTests } = await import("@/lib/server/pythPost");
const { HttpError } = await import("@/lib/server/http");
const { parseSecretKey, resetConfigForTests, getConfig } = await import("@/lib/server/config");

const req = (body: unknown = { prices: "sol" }) => new Request("http://localhost/api/pyth/post", { method: "POST", body: JSON.stringify(body) });
const KEY = "hermes-secret-key-xyz";

function setup(start: number | null = null) {
  let nowMs = 1_766_600_000_000;
  let publishTime = start;
  const poster = new MockPythPoster(
    () => Math.floor(nowMs / 1000),
    (t) => (publishTime = t),
  );
  const svc = new PricePostService({ posters: { sol: poster, perps: poster }, payerSecret: new Uint8Array(64), readPublishTime: async () => publishTime, now: () => nowMs });
  return {
    svc,
    poster,
    advance: (ms: number) => (nowMs += ms),
    nowSecs: () => Math.floor(nowMs / 1000),
  };
}

afterEach(() => {
  setPricePostForTests(undefined);
  for (const k of ["PYTH_POSTER", "PYTH_POSTER_SECRET", "PYTH_API_KEY", "NEXT_PUBLIC_SOLANA_CLUSTER", "PYTH_HERMES_URL"]) delete process.env[k];
  resetConfigForTests();
  vi.restoreAllMocks();
});

describe("PricePostService", () => {
  it("posts when the push account is stale, and skips while it is fresh", async () => {
    const t = setup();
    expect(await t.svc.request("a")).toMatchObject({ posted: true, publishTime: t.nowSecs() });
    t.advance((FRESH_SECS - 1) * 1000);
    expect(await t.svc.request("a")).toMatchObject({ posted: false });
    t.advance(2000);
    expect(await t.svc.request("a")).toMatchObject({ posted: true });
    expect(t.poster.calls).toHaveLength(2);
  });

  it("shares one post between concurrent requests", async () => {
    const t = setup();
    const rs = await Promise.all([t.svc.request("a"), t.svc.request("b"), t.svc.request("c")]);
    expect(t.poster.calls).toHaveLength(1);
    expect(rs.filter((r) => r.posted)).toHaveLength(1);
    expect(new Set(rs.map((r) => r.publishTime)).size).toBe(1);
  });

  it("posts all three markets for perps, and shares that post with a swap, but not the reverse", async () => {
    const [sol, perps] = [new MockPythPoster(), new MockPythPoster()];
    const read: number[] = [];
    const svc = () => new PricePostService({ posters: { sol, perps }, payerSecret: new Uint8Array(64), readPublishTime: async (ids) => (read.push(ids.length), null) });
    await svc().request("a", "perps");
    expect([sol.calls.length, perps.calls.length, read]).toEqual([0, 1, [3]]);
    const both = svc();
    await Promise.all([both.request("a", "perps"), both.request("b", "sol")]);
    expect([sol.calls.length, perps.calls.length]).toEqual([0, 2]);
    const other = svc();
    await Promise.all([other.request("a", "sol"), other.request("b", "perps")]);
    expect([sol.calls.length, perps.calls.length]).toEqual([1, 3]);
  });

  it("copies perps prices into the pool, and judges freshness by the pool's own", async () => {
    let now = 1_766_600_000_000;
    const secs = () => Math.floor(now / 1000);
    const at = { push: 0, pool: 0 as number | null };
    const perps = new MockPythPoster(secs, (t) => (at.push = t));
    let refreshes = 0;
    const pool = { publishTime: async () => at.pool, refresh: async () => void ((refreshes += 1), (at.pool = at.push)) };
    const svc = new PricePostService({ posters: { sol: perps, perps }, payerSecret: new Uint8Array(64), readPublishTime: async () => at.push, pool, now: () => now });
    expect(await svc.request("a", "perps")).toEqual({ publishTime: secs(), posted: true });
    expect([perps.calls.length, refreshes, at.pool]).toEqual([1, 1, secs()]);
    expect(await svc.request("a", "perps")).toMatchObject({ posted: false });
    expect([perps.calls.length, refreshes]).toEqual([1, 1]);
    now += 60_000;
    at.push = secs(); // someone else posted, but the pool hasn't got it
    await svc.request("a", "perps");
    expect([perps.calls.length, refreshes, at.pool]).toEqual([1, 2, secs()]);
    now += 60_000;
    await svc.request("a", "sol"); // a swap copies its own
    expect([perps.calls.length, refreshes]).toEqual([2, 2]);
  });

  it("fails when the pool refused the prices, rather than let an order go out on old ones", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const poster = new MockPythPoster();
    const pool = { publishTime: async () => null, refresh: async () => Promise.reject(new Error("StalePrice")) };
    const svc = new PricePostService({ posters: { sol: poster, perps: poster }, payerSecret: new Uint8Array(64), readPublishTime: async () => null, pool });
    await expect(svc.request("a", "perps")).rejects.toMatchObject({ status: 502 });
  });

  it("caps requests per account", async () => {
    const t = setup();
    for (let i = 0; i < MAX_REQUESTS_PER_ACCOUNT_PER_MIN; i++) await t.svc.request("a");
    await expect(t.svc.request("a")).rejects.toMatchObject({ status: 429, code: "rate_limited" });
    await t.svc.request("b"); // others are unaffected
    t.advance(61_000);
    await t.svc.request("a");
  });

  it("caps posts in total, so the fee payer can't be drained", async () => {
    // The freshness skip already holds posts to ~12 a minute; the cap covers an account that can't
    // be read (or a post that doesn't make it fresh), when every request would otherwise post.
    const poster = new MockPythPoster();
    const svc = new PricePostService({ posters: { sol: poster, perps: poster }, payerSecret: new Uint8Array(64), readPublishTime: async () => null });
    const t = { svc, poster };
    for (let i = 0; i < MAX_POSTS_PER_MIN; i++) await t.svc.request(`acct-${i}`);
    expect(t.poster.calls).toHaveLength(MAX_POSTS_PER_MIN);
    await expect(t.svc.request("one-more")).rejects.toMatchObject({ status: 429 });
    expect(t.poster.calls).toHaveLength(MAX_POSTS_PER_MIN);
  });

  it("turns a failed post into a 502 and logs no account", async () => {
    const t = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.poster.failWith = "Hermes answered 503";
    const err = await t.svc.request("SomeAccount111").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 502, message: "Hermes answered 503" });
    expect(warn.mock.calls.flat().join(" ")).not.toContain("SomeAccount111");
  });
});

describe("config", () => {
  it("is off by default, and on devnet only with a poster key and a Hermes key", () => {
    expect(getConfig().pyth.mode).toBe("off");
    process.env.PYTH_POSTER_SECRET = JSON.stringify(Array.from({ length: 64 }, (_, i) => i));
    resetConfigForTests();
    expect(getConfig().pyth.mode).toBe("off"); // pyth.network needs a key
    process.env.PYTH_API_KEY = KEY;
    resetConfigForTests();
    expect(getConfig().pyth).toMatchObject({ mode: "live", apiKey: KEY });
    process.env.NEXT_PUBLIC_SOLANA_CLUSTER = "localnet";
    resetConfigForTests();
    expect(getConfig().pyth.mode).toBe("off");
    process.env.PYTH_POSTER = "live"; // only a localnet that has Pyth's programs
    resetConfigForTests();
    expect(getConfig().pyth.mode).toBe("live");
    process.env.NEXT_PUBLIC_SOLANA_CLUSTER = "mainnet-beta";
    resetConfigForTests();
    expect(getConfig().pyth.mode).toBe("off");
  });

  it("parses a secret key as base58 or a byte array, and refuses anything else without echoing it", () => {
    expect(parseSecretKey(JSON.stringify(new Array(64).fill(7)))?.length).toBe(64);
    expect(parseSecretKey("")).toBeNull();
    expect(() => parseSecretKey("[1,2,3]")).toThrow("64-byte");
    let msg = "";
    try {
      parseSecretKey("not!base58!secret0OIl");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/PYTH_POSTER_SECRET/);
    expect(msg).not.toContain("not!base58");
  });
});

describe("POST /api/pyth/post", () => {
  it("needs a session", async () => {
    const { POST } = await import("@/app/api/pyth/post/route");
    expect((await POST(req())).status).toBe(401);
  });

  it("answers 503 when posting is off", async () => {
    vi.doMock("@/lib/server/session", () => ({ requireAccount: async () => "acct" }));
    vi.resetModules();
    const { POST } = await import("@/app/api/pyth/post/route");
    const { setPricePostForTests: set } = await import("@/lib/server/pythPost");
    set(null);
    const res = await POST(req());
    expect(res.status).toBe(503);
    vi.doUnmock("@/lib/server/session");
  });
});
