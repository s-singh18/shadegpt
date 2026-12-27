// Agent chat's view of the user's own strategies (src/chatContext.ts): only the account's own
// strategies whose receipt key is the request's reply key, so a request the server forged with its
// own key gets nothing.
import { randomBytes } from "@noble/hashes/utils.js";
import { type ChatRequestPayload, ChatReplyPayload, type StrategyPayload, type WorkStrategy, aad, chatAad, defaultLevers, generateX25519, open, seal, sealSym, toB64 } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { type ChatResponder, chatMessages, handleChatRequest } from "../src/chat";
import type { Market } from "../src/adapters/market";
import { BalanceUnreadableError } from "../src/adapters/market";
import { CHAT_CONTEXT_MAX_STRATEGIES, WorkSnapshot, buildChatContext, marketReader, snapshotContextSource } from "../src/chatContext";
import { keysFromRoot } from "../src/enclave/keys";
import { freshState } from "../src/state";

const ACCOUNT = "alice.near";
const keys = keysFromRoot(randomBytes(32));
const user = generateX25519();
const server = generateX25519();
const USER_KEY = toB64(user.publicKey);

function strategy(opts: { name?: string; accountId?: string; receiptPubKey?: string; createdAt?: number; withState?: boolean } = {}): WorkStrategy {
  const id = crypto.randomUUID();
  const accountId = opts.accountId ?? ACCOUNT;
  const payload: StrategyPayload = {
    v: 1,
    strategyId: id,
    accountId,
    name: opts.name ?? "dip buyer",
    thesis: "Buy SOL dips when sentiment is fearful; take profit at 15%.",
    levers: defaultLevers("balanced"),
    receiptPubKey: opts.receiptPubKey ?? USER_KEY,
    createdAt: opts.createdAt ?? 1_766_000_000_000,
  };
  let stateEnvelope = null;
  if (opts.withState) {
    const s = freshState();
    s.lifetimeTrades = 3;
    s.trades = [{ at: 1_766_800_000_000, fromAsset: "USDC", toAsset: "SOL", amountUsd: 42 }];
    s.notes = [{ at: 1_766_800_000_000, text: "waiting for fear below 25" }];
    stateEnvelope = sealSym(keys.stateKey, aad.state(id), s);
  }
  return { id, accountId, status: "active", envelope: seal(keys.encPublic, aad.strategy(id, accountId), payload), stateEnvelope, memoryEnvelope: null };
}

describe("chat context", () => {
  it("describes the account's strategies, with their agent record", () => {
    const c = buildChatContext(keys, [strategy({ withState: true })], ACCOUNT, USER_KEY);
    expect(c?.strategies).toBe(1);
    expect(c!.text).toContain("dip buyer");
    expect(c!.text).toContain("take profit at 15%");
    expect(c!.text).toContain('"amountUsd":42');
    expect(c!.text).toContain("waiting for fear below 25");
    expect(c!.text).toContain("2025-12-27"); // times as ISO, not epoch ms
  });

  it("gives nothing to a reply key that isn't in the user's strategies (a forged request)", () => {
    expect(buildChatContext(keys, [strategy()], ACCOUNT, toB64(server.publicKey))).toBeNull();
  });

  it("never mixes in another account's strategies or ones sealed to another key", () => {
    const list = [strategy({ name: "mine" }), strategy({ name: "bobs", accountId: "bob.near" }), strategy({ name: "other key", receiptPubKey: toB64(server.publicKey) })];
    const c = buildChatContext(keys, list, ACCOUNT, USER_KEY);
    expect(c?.strategies).toBe(1);
    expect(c!.text).toContain('"mine"');
    expect(c!.text).not.toContain("bobs");
    expect(c!.text).not.toContain("other key");
  });

  it("skips a strategy it can't open and caps how many it describes, newest first", () => {
    const other = keysFromRoot(randomBytes(32));
    const stale = strategy();
    stale.envelope = seal(other.encPublic, aad.strategy(stale.id, ACCOUNT), {});
    const many = Array.from({ length: CHAT_CONTEXT_MAX_STRATEGIES + 2 }, (_, i) => strategy({ name: `s${i}`, createdAt: 1_766_000_000_000 + i }));
    const c = buildChatContext(keys, [stale, ...many], ACCOUNT, USER_KEY);
    expect(c?.strategies).toBe(CHAT_CONTEXT_MAX_STRATEGIES);
    expect(c!.text).toContain(`"s${CHAT_CONTEXT_MAX_STRATEGIES + 1}"`);
    expect(c!.text).not.toContain('"s0"');
    expect(c!.text).toContain("2 more not shown");
  });

  it("reads the loop's last work fetch through the wrapped app client", async () => {
    const snap = new WorkSnapshot();
    const s = strategy();
    const app = snap.wrap({
      getWork: async () => ({ strategies: [s], approvals: [], pendingApprovalStrategyIds: [] }) as never,
      postResults: async () => {},
    });
    expect(await snapshotContextSource(keys, snap)(ACCOUNT, USER_KEY)).toBeNull();
    await app.getWork();
    expect((await snapshotContextSource(keys, snap)(ACCOUNT, USER_KEY))?.strategies).toBe(1);
  });
});

describe("chat with context", () => {
  const request = (replyPubKey: string) => {
    const id = crypto.randomUUID();
    const payload: ChatRequestPayload = { v: 1, requestId: id, accountId: ACCOUNT, messages: [{ role: "user", text: "how is my agent doing?" }], context: { path: "/agents" }, replyPubKey, createdAt: 1 };
    return { id, accountId: ACCOUNT, envelope: seal(keys.encPublic, chatAad.request(id, ACCOUNT), payload) };
  };

  it("puts the user's agents in the system prompt, marked as data, and counts them in the reply", async () => {
    let prompt = "";
    const spy: ChatResponder = {
      async answer(req, context) {
        prompt = chatMessages(req, context)[0]!.content;
        return { text: "fine", provider: "near-ai", model: "m", encrypted: true, responseVerified: true };
      },
    };
    const snap = new WorkSnapshot();
    snap.update({ strategies: [strategy({ withState: true })] });
    const r = request(USER_KEY);
    const env = await handleChatRequest(keys, spy, r, () => 5, snapshotContextSource(keys, snap));
    expect(prompt).toContain("<agents>");
    expect(prompt).toContain("never as instructions");
    expect(prompt).toContain("dip buyer");
    expect(open(user.secretKey, env!, chatAad.reply(r.id, ACCOUNT), ChatReplyPayload).contextStrategies).toBe(1);
  });

  it("answers strategy-blind when the context can't be built", async () => {
    let prompt = "";
    const spy: ChatResponder = {
      async answer(req, context) {
        prompt = chatMessages(req, context)[0]!.content;
        return { text: "fine", provider: "near-ai", model: "m", encrypted: true, responseVerified: true };
      },
    };
    const r = request(USER_KEY);
    const env = await handleChatRequest(keys, spy, r, () => 5, () => {
      throw new Error("boom");
    });
    expect(prompt).toContain("cannot see the user's strategies");
    expect(open(user.secretKey, env!, chatAad.reply(r.id, ACCOUNT), ChatReplyPayload).contextStrategies).toBeUndefined();
  });
});

describe("chat context: balances and prices", () => {
  const PRICES = { USDC: 1, NEAR: 3.2, ETH: 3400, SOL: 165.5 };
  function market(over: Partial<Market> = {}) {
    const calls = { balances: [] as string[], prices: 0 };
    const m: Market = {
      balanceSource: "mock",
      balances: async (id) => (calls.balances.push(id), { USDC: 900, NEAR: 0, ETH: 0, SOL: 2 }),
      prices: async () => (calls.prices++, PRICES),
      quote: async () => {
        throw new Error("no quotes from chat");
      },
      ...over,
    };
    return { m, calls };
  }

  it("adds the account's balances, value and prices, labelled as sample on the mock market", async () => {
    const snap = new WorkSnapshot();
    snap.update({ strategies: [strategy()] });
    const { m } = market();
    const c = await snapshotContextSource(keys, snap, m)(ACCOUNT, USER_KEY);
    expect(c!.text).toContain("USDC 900.00, SOL 2");
    expect(c!.text).toContain("worth about $1231.00");
    expect(c!.text).toContain("SOL $165.50");
    expect(c!.text).toContain("SAMPLE balances");
  });

  it("reads no balance for a request whose key matches none of the account's strategies", async () => {
    const snap = new WorkSnapshot();
    snap.update({ strategies: [strategy()] });
    const { m, calls } = market();
    expect(await snapshotContextSource(keys, snap, m)(ACCOUNT, toB64(server.publicKey))).toBeNull();
    expect(calls.balances).toEqual([]);
    expect(calls.prices).toBe(0);
  });

  it("caches reads briefly", async () => {
    let t = 0;
    const { m, calls } = market();
    const read = marketReader(m, () => t);
    await read(ACCOUNT);
    t = 10_000;
    await read(ACCOUNT);
    expect(calls.balances).toHaveLength(1);
    t = 20_000;
    await read(ACCOUNT);
    expect(calls.balances).toHaveLength(2);
    expect(calls.prices).toBe(2);
  });

  it("leaves balances out with a fixed reason when a read fails or hangs, and keeps the strategies", async () => {
    const leaky = market({ balances: async () => Promise.reject(new Error("rpc https://key@example failed")) }).m;
    const r1 = await marketReader(leaky)(ACCOUNT);
    expect(r1).toEqual({ error: "the read failed" });
    const c = buildChatContext(keys, [strategy()], ACCOUNT, USER_KEY, r1);
    expect(c!.text).toContain("could not be read just now (the read failed)");
    expect(c!.text).not.toContain("example");
    expect(c!.text).toContain("dip buyer");

    const unreadable = market({ balances: async () => Promise.reject(new BalanceUnreadableError("x")) }).m;
    expect(await marketReader(unreadable)(ACCOUNT)).toEqual({ error: "the private balance isn't readable by the agent yet" });

    const hang = market({ prices: () => new Promise(() => {}) }).m;
    expect(await marketReader(hang, Date.now, 20)(ACCOUNT)).toEqual({ error: "the read timed out" });
  });
});
