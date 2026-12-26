// The private swap's order of operations: with a wallet that can sign without sending, the price is
// posted after the approval and before the send; otherwise it's posted before the wallet prompt.
import { afterEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];
vi.mock("@/lib/client/solana", () => ({
  SOLANA_CLUSTER: "devnet",
  SPL: { USDC: { mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" } },
  rpc: {},
  sendInstructions: async () => {
    order.push("sign+send");
    return "sig";
  },
  signThenSend: async (_w: unknown, _ixs: unknown, between: () => Promise<unknown>) => {
    order.push("sign");
    await between();
    order.push("send");
    return "sig";
  },
}));

const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });

const { runStep } = await import("@/lib/client/shadePool");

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
