// The private swap's order of operations: with a wallet that can sign without sending, the price is
// posted after the approval and before the send; otherwise it's posted before the wallet prompt.
import { afterEach, describe, expect, it, vi } from "vitest";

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

const { runStep, unclaimedCount } = await import("@/lib/client/shadePool");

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
