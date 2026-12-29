// A rate-limited or unreachable RPC must not make a transaction that landed look like a failure.
import { type Transaction, getBase58Decoder } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const OWNER = "2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4";
const SIG = getBase58Decoder().decode(new Uint8Array(64).fill(7));
const BLOCKHASH = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

type Reply = { result: unknown } | { status: number } | "drop";
const calls: string[] = [];
let answer: (method: string, nth: number) => Reply;
vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
  const { method, id } = JSON.parse(init.body) as { method: string; id: string };
  calls.push(method);
  const r = answer(method, calls.filter((c) => c === method).length);
  if (r === "drop") throw new TypeError("fetch failed");
  if ("status" in r) return new Response("", { status: r.status });
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: r.result }), { status: 200, headers: { "content-type": "application/json" } });
});

const { UnconfirmedError, readWalletHoldings, sendInstructions, sendSigned } = await import("@/lib/client/solana");

const ctx = { slot: 1 };
const landed = { result: { context: ctx, value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }] } };
const unseen = { result: { context: ctx, value: [null] } };
const blockhash = { result: { context: ctx, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100 } } };
const wallet = { accountId: OWNER, name: "Test", sendTransaction: async () => SIG } as unknown as Parameters<typeof sendInstructions>[0];
const count = (m: string) => calls.filter((c) => c === m).length;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  calls.length = 0;
});

/** Settle `p` while the fake clock runs. */
async function settle<T>(p: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const out = p.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.advanceTimersByTimeAsync(400_000);
  return out;
}

describe("sendInstructions", () => {
  it("confirms through rate limits longer than the retries cover", async () => {
    answer = (m, n) => (m === "getLatestBlockhash" ? blockhash : n <= 9 ? { status: 429 } : landed);
    const sent = vi.fn();
    expect(await settle(sendInstructions(wallet, [], sent))).toEqual({ value: SIG });
    expect(sent).toHaveBeenCalledWith(SIG);
  });

  it("confirms through a dropped connection", async () => {
    answer = (m, n) => (m === "getLatestBlockhash" ? blockhash : n === 1 ? "drop" : landed);
    expect(await settle(sendInstructions(wallet, []))).toEqual({ value: SIG });
  });

  it("says it can't tell when the RPC never answers", async () => {
    answer = (m) => (m === "getLatestBlockhash" ? blockhash : { status: 429 });
    const { error } = await settle(sendInstructions(wallet, []));
    expect(error).toBeInstanceOf(UnconfirmedError);
    expect((error as Error).message).toContain(SIG);
  });

  it("still reports a failure on chain, and an expiry", async () => {
    answer = (m) => (m === "getLatestBlockhash" ? blockhash : { result: { context: ctx, value: [{ slot: 1, confirmations: 1, err: "AccountNotFound", confirmationStatus: "confirmed" }] } });
    expect(String((await settle(sendInstructions(wallet, []))).error)).toContain("failed on chain");
    answer = (m) => (m === "getLatestBlockhash" ? blockhash : m === "getBlockHeight" ? { result: 101 } : unseen);
    expect(String((await settle(sendInstructions(wallet, []))).error)).toContain("expired before it landed");
  });
});

describe("sendSigned", () => {
  const tx = { messageBytes: new Uint8Array([1]), signatures: { [OWNER]: new Uint8Array(64).fill(7) } } as unknown as Transaction;

  it("retries a rate limit, which never ran", async () => {
    answer = (_m, n) => (n === 1 ? { status: 429 } : { result: SIG });
    expect(await settle(sendSigned(tx))).toEqual({ value: SIG });
    expect(count("sendTransaction")).toBe(2);
  });

  it("gives up in plain words when the limit doesn't lift", async () => {
    answer = () => ({ status: 429 });
    expect(String((await settle(sendSigned(tx))).error)).toContain("busy (too many requests)");
    expect(count("sendTransaction")).toBe(4);
  });

  it("returns the signature when the answer was lost, without sending again", async () => {
    answer = () => "drop";
    expect(await settle(sendSigned(tx))).toEqual({ value: SIG });
    expect(count("sendTransaction")).toBe(1);
  });
});

describe("readWalletHoldings", () => {
  it("reports wrapped SOL apart from SOL, in one request", async () => {
    const token = (n: bigint) => {
      const d = new Uint8Array(165);
      new DataView(d.buffer).setBigUint64(64, n, true);
      return { data: [Buffer.from(d).toString("base64"), "base64"], lamports: 2039280, owner: OWNER, executable: false, space: 165 };
    };
    // Both hold 20,000,000 base units, so the result doesn't depend on the order they're asked in.
    answer = () => ({ result: { context: ctx, value: [{ data: ["", "base64"], lamports: 1_500_000_000, owner: OWNER, executable: false, space: 0 }, token(20_000_000n), token(20_000_000n)] } });
    const { value } = await settle(readWalletHoldings(OWNER));
    expect(value).toMatchObject({ lamports: 1_500_000_000n, wrappedSol: 0.02, amounts: { SOL: 1.5, USDC: 20 } });
    expect(calls).toEqual(["getMultipleAccounts"]);
  });
});
