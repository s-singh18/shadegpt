// The private swap's order of operations: with a wallet that can sign without sending, the price is
// posted after the approval and before the send; otherwise it's posted before the wallet prompt.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];
/** What confirming the next sends does: throw this, or land when empty. */
const outcomes: (Error | null)[] = [];
class UnconfirmedError extends Error {}
const finish = () => {
  const e = outcomes.shift();
  if (e) throw e;
  return "sig";
};
type OnSent = (signature: string) => void;
vi.mock("@/lib/client/solana", () => ({
  UnconfirmedError,
  SOLANA_CLUSTER: "devnet",
  SPL: { USDC: { mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" } },
  // Every computation account asked for exists.
  rpc: { getMultipleAccounts: (a: unknown[]) => ({ send: async () => ({ value: a.map(() => ({ data: ["", "base64"] })) }) }) },
  sendInstructions: async (_w: unknown, _ixs: unknown, onSent?: OnSent) => {
    order.push("sign+send");
    onSent?.("sig");
    return finish();
  },
  signThenSend: async (_w: unknown, _ixs: unknown, between: () => Promise<unknown>, onSent?: OnSent) => {
    order.push("sign");
    await between();
    order.push("send");
    onSent?.("sig");
    return finish();
  },
}));

const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });

const { LATE_LIMIT_MS, runStep, settleTaken, unclaimedCount } = await import("@/lib/client/shadePool");

const wallet = (signOnly: boolean) =>
  ({
    chain: "solana",
    kind: "standard",
    name: "Test",
    accountId: "11111111111111111111111111111111",
    signMessage: async () => ({ accountId: "", publicKey: "", signature: "" }),
    sendTransaction: async () => "sig",
    signOut: async () => {},
    ...(signOnly && { signTransaction: async (tx: never) => tx }),
  }) as Parameters<typeof runStep>[0];

const post = async () => {
  order.push("post");
};

afterEach(() => {
  order.length = 0;
  outcomes.length = 0;
  store.clear();
});

describe("runStep beforeSend", () => {
  it("signs, posts, then sends when the wallet can sign without sending", async () => {
    await runStep(wallet(true), async () => [], async () => true, { beforeSend: post });
    expect(order).toEqual(["sign", "post", "send"]);
  });

  it("posts before the wallet prompt when the wallet can only sign-and-send", async () => {
    await runStep(wallet(false), async () => [], async () => true, { beforeSend: post });
    expect(order).toEqual(["post", "sign+send"]);
  });

  it("is unchanged without beforeSend", async () => {
    await runStep(wallet(true), async () => [], async () => true);
    expect(order).toEqual(["sign+send"]);
  });
});

describe("runStep when the RPC misbehaves", () => {
  const w = wallet(true);
  const run = (done: () => Promise<boolean> = async () => true) => runStep(w, async () => [], done);

  it("keeps the deposit when the step was sent but couldn't be confirmed", async () => {
    outcomes.push(new UnconfirmedError("no answer"));
    await expect(run()).rejects.toThrow("no answer");
    expect(unclaimedCount(w.accountId)).toBe(1);
  });

  it("never sends an unconfirmed step again, even with claims attached", async () => {
    await run(); // leaves a deposit, so the next step carries a claim
    order.length = 0;
    outcomes.push(new UnconfirmedError("no answer"));
    await expect(run()).rejects.toThrow("no answer");
    expect(order).toEqual(["sign+send"]);
    expect(unclaimedCount(w.accountId)).toBe(2);
  });

  it("still retries without the claims when the transaction definitely failed", async () => {
    await run();
    order.length = 0;
    outcomes.push(new Error("Transaction failed on chain"));
    await run();
    expect(order).toEqual(["sign+send", "sign+send"]);
    expect(unclaimedCount(w.accountId)).toBe(2);
  });

  it("forgets the deposit of a step that failed", async () => {
    outcomes.push(new Error("Transaction failed on chain"));
    await expect(run()).rejects.toThrow("failed on chain");
    expect(unclaimedCount(w.accountId)).toBe(0);
  });

  it("looks again when a read fails while waiting for the result", async () => {
    let reads = 0;
    await run(async () => {
      if (++reads === 1) throw new Error("HTTP error (429)");
      return true;
    });
    expect(reads).toBe(2);
  });
});

describe("runStep when someone else did the step first", () => {
  const w = wallet(true);
  const yes = async () => true;

  it("waits for their result instead of failing, without a second signature", async () => {
    await run0(); // leaves a deposit, so the next step carries a claim
    order.length = 0;
    outcomes.push(new Error("Transaction simulation failed"));
    let reads = 0;
    const sig = await runStep(w, async () => [], async () => ++reads > 1, { taken: yes });
    expect(sig).toBe("");
    expect(reads).toBe(2);
    expect(order).toEqual(["sign+send"]);
    expect(unclaimedCount(w.accountId)).toBe(1); // the claim it carried is still to do; ours is gone
  });

  it("notices when only the retry without claims was beaten", async () => {
    await run0();
    outcomes.push(new Error("claim not ready"), new Error("Transaction simulation failed"));
    const taken = vi.fn(async () => taken.mock.calls.length > 2);
    await expect(runStep(w, async () => [], yes, { taken })).resolves.toBe("");
    expect(unclaimedCount(w.accountId)).toBe(1);
  });

  it("still fails when nobody did", async () => {
    outcomes.push(new Error("Transaction simulation failed"));
    await expect(runStep(w, async () => [], yes, { taken: async () => false })).rejects.toThrow("simulation failed");
  });

  it("doesn't ask after a refusal in the wallet or an unconfirmed send", async () => {
    const taken = vi.fn(yes);
    outcomes.push(new Error("User rejected the request"));
    await expect(runStep(w, async () => [], yes, { taken })).rejects.toThrow("rejected");
    outcomes.push(new UnconfirmedError("no answer"));
    await expect(runStep(w, async () => [], yes, { taken })).rejects.toThrow("no answer");
    expect(taken).not.toHaveBeenCalled();
  });

  it("tells a settle under way, or done, from an untouched pool", async () => {
    const before = { epoch: 19n, flowSeeded: true, closing: false, settleSince: 0n };
    const check = (now: object | null) => settleTaken(before, async () => now && ({ ...before, ...now } as never))();
    expect(await check({})).toBe(false);
    expect(await check(null)).toBe(false);
    expect(await check({ settleSince: 5n })).toBe(true);
    expect(await check({ epoch: 20n })).toBe(true);
    expect(await check({ closing: true })).toBe(true);
  });

  const run0 = () => runStep(w, async () => [], yes);
});

describe("runStep when the result is late", () => {
  const w = wallet(true);
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("fails after two minutes by default", async () => {
    const step = expect(runStep(w, async () => [], async () => false)).rejects.toThrow("after 2 minutes");
    await vi.advanceTimersByTimeAsync(130_000);
    await step;
  });

  it("with onLate, says so once and finishes when the result lands", async () => {
    let landed = false;
    const onLate = vi.fn();
    const verify = vi.fn(async () => {});
    const step = runStep(w, async () => [], async () => landed, { onLate, verify });
    await vi.advanceTimersByTimeAsync(110_000);
    expect(onLate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(190_000);
    expect(onLate).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
    landed = true;
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(step).resolves.toBe("sig");
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("with onLate, still gives up in the end", async () => {
    const onLate = vi.fn();
    const step = expect(runStep(w, async () => [], async () => false, { onLate })).rejects.toThrow("still hasn't landed");
    await vi.advanceTimersByTimeAsync(120_000 + LATE_LIMIT_MS + 20_000);
    await step;
    expect(onLate).toHaveBeenCalledTimes(1);
  });
});
