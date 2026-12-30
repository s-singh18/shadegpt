// The Hermes half of price posting, with fetch stubbed: the request it makes, what it accepts, and
// that the API key never shows up in an error. The on-chain half is the receiver SDK's, exercised
// on devnet by solana/pool/tests/shade_pool.ts.
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { ed25519 } from "@noble/curves/ed25519.js";
import { MockPythPoster, PythPostError, fetchHermesUpdate, payerKeypair } from "../src/pythPost";
import { PYTH_SOL_USD_FEED_ID, PYTH_SOL_USD_PUSH_ACCOUNT } from "../src/shadePool";

const KEY = "secret-pyth-key-123";
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const update = { binary: { encoding: "base64", data: ["AAAA"] }, parsed: [{ id: PYTH_SOL_USD_FEED_ID, price: { publish_time: 1_766_000_000 } }] };

describe("fetchHermesUpdate", () => {
  it("asks for the feed's latest base64 update with the key as a Bearer token", async () => {
    let seen: { url: string; auth: string | undefined } | null = null;
    const f = (async (url: string, init?: RequestInit) => {
      seen = { url, auth: (init?.headers as Record<string, string>).Authorization };
      return ok(update);
    }) as typeof fetch;
    const u = await fetchHermesUpdate("https://hermes.example/", KEY, PYTH_SOL_USD_FEED_ID, f);
    expect(u).toEqual({ data: ["AAAA"], publishTime: 1_766_000_000 });
    expect(seen!.url).toBe(`https://hermes.example/v2/updates/price/latest?ids[]=0x${PYTH_SOL_USD_FEED_ID}&encoding=base64&parsed=true`);
    expect(seen!.auth).toBe(`Bearer ${KEY}`);
  });

  it("fetches several feeds in one update, dated by the oldest", async () => {
    let url = "";
    const [a, b] = ["aa".repeat(32), "bb".repeat(32)];
    const f = (async (u: string) => {
      url = u;
      return ok({ ...update, parsed: [{ id: b, price: { publish_time: 7 } }, { id: a, price: { publish_time: 9 } }] });
    }) as typeof fetch;
    expect((await fetchHermesUpdate("https://h", KEY, [`0x${a}`, b], f)).publishTime).toBe(7);
    expect(url).toContain(`ids[]=0x${a}&ids[]=0x${b}&encoding`);
    await expect(fetchHermesUpdate("https://h", KEY, [a, "cc".repeat(32)], f)).rejects.toThrow("no publish time");
  });

  it("sends no Authorization header without a key", async () => {
    let headers: Record<string, string> = { x: "y" };
    const f = (async (_: string, init?: RequestInit) => {
      headers = init?.headers as Record<string, string>;
      return ok(update);
    }) as typeof fetch;
    await fetchHermesUpdate("https://hermes.example", null, PYTH_SOL_USD_FEED_ID, f);
    expect(headers).toEqual({});
  });

  it("refuses a 401 without echoing the key", async () => {
    const f = (async () => new Response(`bad token ${KEY}`, { status: 401 })) as typeof fetch;
    const err = await fetchHermesUpdate("https://hermes.example", KEY, PYTH_SOL_USD_FEED_ID, f).catch((e: Error) => e);
    expect(err).toBeInstanceOf(PythPostError);
    expect((err as Error).message).toContain("PYTH_API_KEY");
    expect((err as Error).message).not.toContain(KEY);
  });

  it("does not echo the key when the network fails", async () => {
    const f = (async () => {
      throw new Error(`connect failed Bearer ${KEY}`);
    }) as typeof fetch;
    const err = (await fetchHermesUpdate("https://hermes.example", KEY, PYTH_SOL_USD_FEED_ID, f).catch((e: Error) => e)) as Error;
    expect(err.message).not.toContain(KEY);
  });

  it("refuses a response with no update data or no publish time for the feed", async () => {
    const noData = (async () => ok({ ...update, binary: { data: [] } })) as typeof fetch;
    await expect(fetchHermesUpdate("https://h", KEY, PYTH_SOL_USD_FEED_ID, noData)).rejects.toThrow("no update data");
    const otherFeed = (async () => ok({ ...update, parsed: [{ id: "ab".repeat(32), price: { publish_time: 1 } }] })) as typeof fetch;
    await expect(fetchHermesUpdate("https://h", KEY, PYTH_SOL_USD_FEED_ID, otherFeed)).rejects.toThrow("no publish time");
  });
});

describe("MockPythPoster", () => {
  it("records the payer and reports the push account", async () => {
    const m = new MockPythPoster(() => 42);
    const r = await m.post(new Uint8Array([1]));
    expect(r).toEqual({ account: PYTH_SOL_USD_PUSH_ACCOUNT, accounts: [PYTH_SOL_USD_PUSH_ACCOUNT], publishTime: 42, signatures: [] });
    expect(m.calls).toHaveLength(1);
    m.failWith = "down";
    await expect(m.post(new Uint8Array([1]))).rejects.toThrow("down");
  });
});

describe("payerKeypair", () => {
  const web3 = createRequire(import.meta.url)("@solana/web3.js") as typeof import("@solana/web3.js");
  it("takes the enclave's 32-byte seeds (the agent's delegate key) and 64-byte secret keys alike", () => {
    const seed = ed25519.utils.randomSecretKey();
    const pub = new web3.PublicKey(ed25519.getPublicKey(seed)).toBase58();
    expect(payerKeypair(web3, seed).publicKey.toBase58()).toBe(pub);
    const full = new Uint8Array([...seed, ...ed25519.getPublicKey(seed)]);
    expect(payerKeypair(web3, full).publicKey.toBase58()).toBe(pub);
  });
  it("refuses other sizes without echoing the bytes", () => {
    expect(() => payerKeypair(web3, new Uint8Array(31).fill(9))).toThrow(PythPostError);
    expect(() => payerKeypair(web3, new Uint8Array(31).fill(9))).toThrow("must be 32 or 64 bytes (got 31)");
  });
});
