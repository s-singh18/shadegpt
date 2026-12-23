// The agent trades from the user's funded trading account — the NEAR-implicit account of its
// per-user trading key — never from their own account, and only once the user's recovery key is
// on it. These tests pin that: the signer id on the wire, the balances the guardrails see, which
// key the activator adds (and when it refuses), and nonce handling across transactions.
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { NEP413_RECIPIENT, type RecoveryAuth, TESTNET_TOKENS, implicitAccountId, nearPublicKey, recoveryAuthMessage, signNep413, toB64 } from "@shade/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ONE_YOCTO, TGAS, TxSigner, serializeTransaction } from "../src/adapters/nearTx";
import { RecoveryCheck, RefTestnetExecutor, RefTestnetMarket } from "../src/adapters/refTestnet";
import { ACTIVATION_PENDING_MS, TradingAccountActivator, tradingAccountResolver } from "../src/adapters/tradingAccount";
import { readConfig } from "../src/config";
import { keysFromRoot } from "../src/enclave/keys";

const ACCOUNT = "tallelk4101.testnet";
const keys = keysFromRoot(sha256(new TextEncoder().encode("trading-account-test")));
const resolve = tradingAccountResolver((a) => keys.tradingKeyFor(a));
const AGENT_KEY = keys.tradingKeyFor(ACCOUNT).publicKey;
const TRADING = implicitAccountId(AGENT_KEY);

const userSecret = ed25519.utils.randomSecretKey();
const USER_KEY = nearPublicKey(ed25519.getPublicKey(userSecret));
const BACKUP_KEY = nearPublicKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
const FC_KEY = nearPublicKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));

const PRIMARY = "https://rpc.testnet.example";
const SECOND = "https://near-testnet.drpc.org";

function config(execution: boolean) {
  return readConfig({ NODE_ENV: "test", CHAIN: "near", MARKET: "testnet", NEAR_RPC_URL: PRIMARY, EXECUTION_ENABLED: execution ? "1" : "0" });
}

function recoveryAuth(over: Partial<RecoveryAuth> = {}, signer = userSecret): RecoveryAuth {
  const nonce = ed25519.utils.randomSecretKey();
  return {
    v: 1,
    accountId: ACCOUNT,
    tradingAccountId: TRADING,
    recoveryPublicKey: USER_KEY,
    nonce: toB64(nonce),
    signature: signNep413({ message: recoveryAuthMessage(ACCOUNT, TRADING), nonce, recipient: NEP413_RECIPIENT }, signer),
    createdAt: Date.now(),
    ...over,
  };
}

// ---- a small NEAR testnet in a fetch stub --------------------------------------------------------

interface Chain {
  /** Full-access keys per account; a missing account does not exist. */
  keys: Record<string, string[]>;
  /** Function-call keys per account. */
  fcKeys?: Record<string, string[]>;
  native?: Record<string, string>;
  ft?: Record<string, string>;
  /** Per-URL override of keys, to make endpoints disagree. */
  keysByUrl?: Record<string, Record<string, string[]>>;
  /** What send_tx answers. */
  sendTx?: "ok" | "timeout" | { failure: unknown };
  /** Nonce the chain reports for every access key. */
  nonce?: number;
}

/** Every call, so tests can assert what was touched and what was sent. */
const calls: { url: string; method: string; accountId?: string; params: Record<string, unknown> }[] = [];

function stubChain(chain: Chain) {
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const base = url.replace(/\/$/, "");
    const { method, params } = JSON.parse(init.body) as { method: string; params: Record<string, string> };
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const reply = (result: unknown) => json({ jsonrpc: "2.0", id: "shade", result });
    const error = (name: string, status = 200) => json({ jsonrpc: "2.0", id: "shade", error: { name: "HANDLER_ERROR", cause: { name } } }, status);
    const view = (v: unknown) => reply({ result: Array.from(Buffer.from(JSON.stringify(v), "utf8")) });
    const keysFor = (acct: string) => (chain.keysByUrl?.[base] ?? chain.keys)[acct];

    let accountId = params.account_id;
    if (params.request_type === "call_function") {
      accountId = (JSON.parse(Buffer.from(params.args_base64!, "base64").toString("utf8")) as { account_id?: string }).account_id;
    }
    calls.push({ url: base, method: params.request_type === "call_function" ? params.method_name! : (params.request_type ?? method), accountId, params });

    if (method === "block") return reply({ header: { hash: "11111111111111111111111111111111" } });
    if (method === "send_tx") {
      const s = chain.sendTx ?? "ok";
      if (s === "timeout") return error("TIMEOUT_ERROR", 408);
      if (s !== "ok") return reply({ transaction: { hash: "x" }, status: { Failure: s.failure }, receipts_outcome: [] });
      return reply({ transaction: { hash: "x" }, status: { SuccessValue: "" }, receipts_outcome: [] });
    }
    if (method === "tx") return error("UNKNOWN_TRANSACTION");
    switch (params.request_type) {
      case "view_account": {
        if (!keysFor(params.account_id!)) return error("UNKNOWN_ACCOUNT");
        return reply({ amount: chain.native?.[params.account_id!] ?? "3000000000000000000000000" });
      }
      case "view_access_key_list": {
        const fa = keysFor(params.account_id!);
        if (!fa) return error("UNKNOWN_ACCOUNT");
        const fc = chain.fcKeys?.[params.account_id!] ?? [];
        return reply({
          block_height: Math.floor(Math.random() * 1000), // differs per endpoint, as in reality
          keys: [
            ...fa.map((k) => ({ public_key: k, access_key: { nonce: 1, permission: "FullAccess" } })),
            ...fc.map((k) => ({ public_key: k, access_key: { nonce: 1, permission: { FunctionCall: { receiver_id: "x", method_names: [] } } } })),
          ],
        });
      }
      case "view_access_key": {
        if (!keysFor(params.account_id!)?.includes(params.public_key!)) return error("UNKNOWN_ACCESS_KEY");
        return reply({ nonce: chain.nonce ?? 41 });
      }
      case "call_function":
        switch (params.method_name) {
          case "storage_balance_of":
            return view({ total: "1250000000000000000000", available: "0" });
          case "ft_balance_of":
            return view(chain.ft?.[`${params.account_id}:${accountId}`] ?? "0");
          case "get_pool":
            return view({
              token_account_ids: [TESTNET_TOKENS.USDC.tokenId, TESTNET_TOKENS.NEAR.tokenId],
              amounts: ["1000000000000000000000000000", "500000000000000000000000000"],
              total_fee: 30,
            });
          case "get_return":
            return view("480000000000000000000000");
        }
    }
    throw new Error(`unexpected RPC: ${method} ${JSON.stringify(params)}`);
  });
}

/**
 * Make every RPC the predicate matches fail with `code`, leaving the rest of the stubbed chain
 * intact. Used to prove a failed read never reaches the guardrails as a zero balance.
 */
function faultOn(match: (params: Record<string, string>) => boolean, code: string) {
  const inner = globalThis.fetch as (url: string, init: { body: string }) => Promise<Response>;
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const { params } = JSON.parse(init.body) as { params: Record<string, string> };
    if (params && match(params)) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: "shade", error: { name: "HANDLER_ERROR", cause: { name: code } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return inner(url, init);
  });
}

/** The trading account funded, the user's key on it, the owner with its own keys. */
const activeChain = (): Chain => ({ keys: { [TRADING]: [AGENT_KEY, USER_KEY], [ACCOUNT]: [USER_KEY, BACKUP_KEY] } });

/** Decode the actions of a send_tx call: enough to check which keys an AddKey carries. */
function sentTransactions(): Uint8Array[] {
  return calls.filter((c) => c.method === "send_tx").map((c) => Buffer.from(c.params.signed_tx_base64 as string, "base64"));
}

afterEach(() => {
  vi.unstubAllGlobals();
  calls.length = 0;
});

describe("derived keys", () => {
  it("keeps the trading key distinct from the intents and per-contract keys", () => {
    expect(AGENT_KEY).not.toBe(keys.agentKeyFor(ACCOUNT).publicKey);
    expect(AGENT_KEY).not.toBe(keys.agentKeyForReceiver(ACCOUNT, TESTNET_TOKENS.NEAR.tokenId).publicKey);
    // Per user, not per platform: one account's key must never work for another's trading account.
    expect(AGENT_KEY).not.toBe(keys.tradingKeyFor("someone-else.testnet").publicKey);
  });

  it("is deterministic from the same enclave root, and so is the account", () => {
    const again = keysFromRoot(sha256(new TextEncoder().encode("trading-account-test")));
    expect(implicitAccountId(again.tradingKeyFor(ACCOUNT).publicKey)).toBe(TRADING);
    expect(resolve(ACCOUNT)).toMatchObject({ accountId: TRADING, publicKey: AGENT_KEY });
  });
});

describe("balances the guardrails see", () => {
  it("come from the trading account, so the user's own holdings are invisible", async () => {
    stubChain({
      ...activeChain(),
      native: { [TRADING]: "3000000000000000000000000", [ACCOUNT]: "999000000000000000000000000" },
      ft: { [`${TESTNET_TOKENS.USDC.tokenId}:${TRADING}`]: "7000000000000000000000000" },
    });
    const balances = await new RefTestnetMarket(config(false), resolve).balances(ACCOUNT);
    // 3 NEAR less the 0.5 gas reserve. Nothing of the 999 NEAR on the main account.
    expect(balances.NEAR).toBeCloseTo(2.5);
    expect(balances.USDC).toBeCloseTo(7);
    expect(calls.filter((a) => a.accountId === ACCOUNT)).toEqual([]);
  });

  it("read zero for an account that is not funded yet", async () => {
    stubChain({ keys: { [ACCOUNT]: [USER_KEY] } });
    const balances = await new RefTestnetMarket(config(false), resolve).balances(ACCOUNT);
    expect(balances.NEAR).toBe(0);
    expect(balances.USDC).toBe(0);
  });

  it("fail the tick when the RPC cannot be read, rather than reporting zero", async () => {
    // A zeroed portfolio would look to drawdownPct like a 100% loss and pause the strategy, so a
    // read the endpoint refused must never be smoothed into a balance.
    stubChain({ ...activeChain(), native: { [TRADING]: "3000000000000000000000000" } });
    faultOn((p) => p.request_type === "view_account" && p.account_id === TRADING, "TIMEOUT_ERROR");
    await expect(new RefTestnetMarket(config(false), resolve).balances(ACCOUNT)).rejects.toThrow(/view_account|RPC/i);
  });

  it("fail the tick when a token balance cannot be read", async () => {
    stubChain({ ...activeChain(), native: { [TRADING]: "3000000000000000000000000" } });
    faultOn((p) => p.method_name === "ft_balance_of", "TIMEOUT_ERROR");
    await expect(new RefTestnetMarket(config(false), resolve).balances(ACCOUNT)).rejects.toThrow(/RPC/i);
  });

  it("read zero for a token that has no record of the account", async () => {
    stubChain({ ...activeChain(), native: { [TRADING]: "3000000000000000000000000" } });
    faultOn((p) => p.method_name === "ft_balance_of", "CONTRACT_EXECUTION_ERROR");
    const balances = await new RefTestnetMarket(config(false), resolve).balances(ACCOUNT);
    expect(balances.USDC).toBe(0);
    expect(balances.NEAR).toBeCloseTo(2.5);
  });

  it("read zero until the user's recovery key is on the account, however much it holds", async () => {
    // The implicit id is public: anyone can fund it before activation. Until the user could
    // withdraw without the enclave, its balance is not the agent's to trade.
    stubChain({ keys: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [USER_KEY] }, native: { [TRADING]: "50000000000000000000000000" } });
    const balances = await new RefTestnetMarket(config(false), resolve).balances(ACCOUNT);
    expect(balances.NEAR).toBe(0);
    expect(calls.some((c) => c.method === "ft_balance_of")).toBe(false);
  });
});

describe("executor", () => {
  const proposal = { fromAsset: "NEAR", toAsset: "USDC", amountIn: 1, amountUsd: 2, source: "llm", reasoning: "test" } as const;

  async function run(execution = false, signer = new TxSigner(PRIMARY)) {
    const cfg = config(execution);
    const market = new RefTestnetMarket(cfg, resolve);
    const executor = new RefTestnetExecutor(cfg, market, resolve, signer);
    const quote = await market.quote({ accountId: ACCOUNT, fromAsset: "NEAR", toAsset: "USDC", amountIn: 1, slippageBps: 100, execution: "best_price", dry: true });
    // agentKey is the intents.near key the live executor uses; the testnet executor ignores it
    // and reaches for the trading account's own key instead.
    return executor.execute({ accountId: ACCOUNT, agentKey: keys.agentKeyFor(ACCOUNT), proposal, quote });
  }

  it("signs every action as the trading account, with the trading account's key", async () => {
    stubChain(activeChain());
    const result = await run();
    expect(result.status).toBe("simulated");
    const keyLookups = calls.filter((a) => a.method === "view_access_key");
    expect(keyLookups.length).toBeGreaterThan(0);
    expect(new Set(keyLookups.map((a) => a.accountId))).toEqual(new Set([TRADING]));
  });

  it("wraps and swaps in one transaction, so the nonce is only read once", async () => {
    // The stub holds no wNEAR, so selling NEAR needs a wrap. Both actions target wrap.testnet,
    // and they must travel together: two transactions would each read the nonce, and
    // accessKeyNonce reads at `finality: "final"`, which trails the broadcast, so the second
    // would reuse the first's nonce and be rejected on chain.
    stubChain(activeChain());
    expect((await run()).status).toBe("simulated");
    expect(calls.filter((a) => a.method === "view_access_key")).toHaveLength(1);
  });

  it("puts the trading account in the signed bytes, not the owner", () => {
    const bytes = serializeTransaction({
      signerId: TRADING,
      receiverId: TESTNET_TOKENS.NEAR.tokenId,
      publicKey: AGENT_KEY,
      nonce: 42n,
      blockHash: new Uint8Array(32).fill(7),
      actions: [{ kind: "functionCall", methodName: "ft_transfer_call", args: {}, gas: 180n * TGAS, deposit: ONE_YOCTO }],
    });
    const hex = Buffer.from(bytes).toString("hex");
    expect(hex.startsWith(Buffer.from([TRADING.length, 0, 0, 0]).toString("hex") + Buffer.from(TRADING).toString("hex"))).toBe(true);
    expect(hex).not.toContain(Buffer.from(ACCOUNT).toString("hex"));
  });

  it("checks storage registration for the trading account, not the owner", async () => {
    stubChain(activeChain());
    await run();
    const storage = calls.filter((a) => a.method === "storage_balance_of");
    expect(storage.length).toBeGreaterThan(0);
    expect(new Set(storage.map((a) => a.accountId))).toEqual(new Set([TRADING]));
  });

  it("never looks up anything on the user's own account", async () => {
    stubChain(activeChain());
    await run();
    expect(calls.filter((a) => a.accountId === ACCOUNT)).toEqual([]);
  });

  it("reports a missing agent key against the trading account", async () => {
    // The user's key is there but the agent's was removed: revoked.
    stubChain({ keys: { [TRADING]: [USER_KEY], [ACCOUNT]: [USER_KEY] } });
    const result = await run();
    expect(result.status).toBe("failed");
    expect(result.note).toContain(TRADING);
  });

  it("refuses to broadcast without the user's recovery key, but still signs in a dry run", async () => {
    stubChain({ keys: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [USER_KEY] } });
    const live = await run(true);
    expect(live.status).toBe("failed");
    expect(live.note).toMatch(/recovery key/);
    expect(sentTransactions()).toHaveLength(0);

    calls.length = 0;
    const dry = await run(false);
    expect(dry.status).toBe("simulated");
    expect(dry.note).toMatch(/would refuse/);
    expect(calls.some((c) => c.method === "view_access_key")).toBe(true);
  });

  it("fails closed when the check endpoints disagree about the account's keys", async () => {
    stubChain({ ...activeChain(), keysByUrl: { [SECOND]: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [USER_KEY] } } });
    const cfg = config(true);
    const executor = new RefTestnetExecutor(cfg, new RefTestnetMarket(cfg, resolve, new RecoveryCheck(cfg)), resolve, new TxSigner(PRIMARY));
    const quote = await new RefTestnetMarket(cfg, resolve).quote({ accountId: ACCOUNT, fromAsset: "NEAR", toAsset: "USDC", amountIn: 1, slippageBps: 100, execution: "best_price", dry: true });
    const r = await executor.execute({ accountId: ACCOUNT, agentKey: keys.agentKeyFor(ACCOUNT), proposal, quote });
    expect(r.status).toBe("failed");
    expect(sentTransactions()).toHaveLength(0);
  });

  it("gives two broadcasts in one tick distinct nonces, though the chain still shows the old one", async () => {
    stubChain(activeChain());
    const signer = new TxSigner(PRIMARY);
    expect((await run(true, signer)).status).toBe("submitted");
    expect((await run(true, signer)).status).toBe("submitted");
    const nonces = sentTransactions().map((tx) => {
      // signer id (u32 len + bytes) | key type u8 | key 32 | nonce u64
      const off = 4 + TRADING.length + 1 + 32;
      return Buffer.from(tx).readBigUInt64LE(off);
    });
    expect(nonces).toEqual([42n, 43n]);
  });

  it("reports a send_tx timeout as submitted-but-unsettled, without resending", async () => {
    stubChain({ ...activeChain(), sendTx: "timeout" });
    const cfg = config(true);
    const market = new RefTestnetMarket(cfg, resolve);
    const executor = new RefTestnetExecutor(cfg, market, resolve, new TxSigner(PRIMARY));
    const quote = await market.quote({ accountId: ACCOUNT, fromAsset: "NEAR", toAsset: "USDC", amountIn: 1, slippageBps: 100, execution: "best_price", dry: true });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const p = executor.execute({ accountId: ACCOUNT, agentKey: keys.agentKeyFor(ACCOUNT), proposal, quote });
      await vi.runAllTimersAsync();
      const r = await p;
      expect(r).toMatchObject({ status: "submitted", settled: false });
      expect(sentTransactions()).toHaveLength(1);
      expect(calls.filter((c) => c.method === "tx").length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("activator", () => {
  function activator(execution: boolean, now = () => 1_000_000) {
    return new TradingAccountActivator(config(execution), resolve, new TxSigner(PRIMARY), now);
  }

  /** AddKey action bytes (variant 5, ED25519 0, key, nonce 0, FullAccess 1) for a key. */
  function addKeyBytes(publicKey: string): string {
    const pk = Buffer.from(serializeTransaction({ signerId: "a", receiverId: "a", publicKey, nonce: 0n, blockHash: new Uint8Array(32), actions: [{ kind: "addFullAccessKey", publicKey }] })).subarray(-43);
    return pk.toString("hex");
  }

  it("adds exactly the authorized key, in one transaction signed as the trading account to itself", async () => {
    stubChain({ keys: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [USER_KEY, BACKUP_KEY] }, fcKeys: { [ACCOUNT]: [FC_KEY] } });
    expect(await activator(true).activate(ACCOUNT, recoveryAuth())).toBe("added");

    const [tx, ...more] = sentTransactions();
    expect(more).toHaveLength(0);
    const hex = Buffer.from(tx!).toString("hex");
    const id = Buffer.from(TRADING).toString("hex");
    // signer == receiver == the implicit account
    expect(hex.startsWith(Buffer.from([TRADING.length, 0, 0, 0]).toString("hex") + id)).toBe(true);
    expect(hex.split(id).length - 1).toBe(2);
    // one action, the user's key, full access — never the backup key, the FC key or the agent's own
    expect(hex).toContain("01000000" + addKeyBytes(USER_KEY));
    for (const k of [BACKUP_KEY, FC_KEY, AGENT_KEY]) expect(hex).not.toContain(addKeyBytes(k));
  });

  it("encodes AddKey/FullAccess as NEAR expects", () => {
    // variant 5 | KeyType ED25519 0 | 32-byte key | AccessKey.nonce u64 0 | FullAccess 1
    const hex = addKeyBytes(USER_KEY);
    expect(hex.slice(0, 4)).toBe("0500");
    expect(hex.slice(-18)).toBe("000000000000000001");
    expect(hex).toHaveLength(43 * 2);
  });

  it("does nothing for an account that is not funded", async () => {
    stubChain({ keys: { [ACCOUNT]: [USER_KEY] } });
    expect(await activator(true).activate(ACCOUNT, recoveryAuth())).toBe("unfunded");
    expect(sentTransactions()).toHaveLength(0);
  });

  it("does nothing once a recovery key is on the account", async () => {
    stubChain(activeChain());
    expect(await activator(true).activate(ACCOUNT, recoveryAuth())).toBe("active");
    expect(sentTransactions()).toHaveLength(0);
  });

  it("refuses without a valid authorization", async () => {
    stubChain({ keys: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [USER_KEY] } });
    const a = activator(true);
    expect(await a.activate(ACCOUNT, null)).toBe("no_authorization");
    // Signed by a key other than the one it names.
    expect(await a.activate(ACCOUNT, recoveryAuth({}, ed25519.utils.randomSecretKey()))).toBe("no_authorization");
    // For another owner's account.
    expect(await a.activate(ACCOUNT, recoveryAuth({ accountId: "bob.testnet" }))).toBe("no_authorization");
    expect(sentTransactions()).toHaveLength(0);
  });

  it("refuses a key that is not full access on the owner, even with a valid signature", async () => {
    // e.g. our server sealing a strategy under a victim's account id with its own key.
    stubChain({ keys: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [BACKUP_KEY] }, fcKeys: { [ACCOUNT]: [USER_KEY] } });
    expect(await activator(true).activate(ACCOUNT, recoveryAuth())).toBe("key_not_full_access");
    expect(sentTransactions()).toHaveLength(0);
  });

  it("fails closed when the check endpoints disagree", async () => {
    stubChain({
      keys: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [USER_KEY] },
      keysByUrl: { [SECOND]: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [BACKUP_KEY] } },
    });
    expect(await activator(true).activate(ACCOUNT, recoveryAuth())).toBe("failed");
    expect(sentTransactions()).toHaveLength(0);
  });

  it("signs but does not broadcast in a dry run", async () => {
    stubChain({ keys: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [USER_KEY] } });
    expect(await activator(false).activate(ACCOUNT, recoveryAuth())).toBe("simulated");
    expect(sentTransactions()).toHaveLength(0);
    expect(calls.some((c) => c.method === "view_access_key" && c.accountId === TRADING)).toBe(true);
  });

  it("does not resend while an AddKey is pending, then tries again", async () => {
    stubChain({ keys: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [USER_KEY] } });
    let t = 1_000_000;
    const a = activator(true, () => t);
    expect(await a.activate(ACCOUNT, recoveryAuth())).toBe("added");
    // Finality has not caught up: the key is not visible yet.
    expect(await a.activate(ACCOUNT, recoveryAuth())).toBe("pending");
    expect(sentTransactions()).toHaveLength(1);
    t += ACTIVATION_PENDING_MS + 1;
    expect(await a.activate(ACCOUNT, recoveryAuth())).toBe("added");
    expect(sentTransactions()).toHaveLength(2);
  });

  it("treats AddKeyAlreadyExists as already active", async () => {
    stubChain({ keys: { [TRADING]: [AGENT_KEY], [ACCOUNT]: [USER_KEY] }, sendTx: { failure: { ActionError: { kind: { AddKeyAlreadyExists: { public_key: USER_KEY } } } } } });
    expect(await activator(true).activate(ACCOUNT, recoveryAuth())).toBe("active");
  });
});
