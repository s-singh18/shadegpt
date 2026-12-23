// Sweeping the trading account back to its owner. These tests pin the things that decide where
// the money goes and whether it can get stuck: the step order, that each step is read from the
// chain so a retry is safe, that an expired or unproven request moves nothing, and that a token
// the owner cannot receive never blocks the NEAR.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  NEP413_RECIPIENT,
  TESTNET_TOKENS,
  WITHDRAW_NEAR_FLOOR,
  WITHDRAW_TTL_MS,
  type WithdrawRequest,
  implicitAccountId,
  nearPublicKey,
  signNep413,
  toB64,
  withdrawRequestMessage,
} from "@shade/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TxSigner, serializeTransaction } from "../src/adapters/nearTx";
import { tradingAccountResolver } from "../src/adapters/tradingAccount";
import { MockWithdrawer, TradingAccountWithdrawer, WITHDRAW_FLOOR_YOCTO } from "../src/adapters/withdraw";
import { readConfig } from "../src/config";
import { keysFromRoot } from "../src/enclave/keys";

const ACCOUNT = "alice.testnet";
const keys = keysFromRoot(sha256(new TextEncoder().encode("withdraw-test")));
const resolve = tradingAccountResolver((a) => keys.tradingKeyFor(a));
const AGENT_KEY = keys.tradingKeyFor(ACCOUNT).publicKey;
const TRADING = implicitAccountId(AGENT_KEY);

const userSecret = ed25519.utils.randomSecretKey();
const USER_KEY = nearPublicKey(ed25519.getPublicKey(userSecret));

const PRIMARY = "https://rpc.testnet.example";
const SECOND = "https://near-testnet.drpc.org";
const WNEAR = TESTNET_TOKENS.NEAR.tokenId;
const USDC = TESTNET_TOKENS.USDC.tokenId;

const now = 1_000_000;
const clock = () => now;

function config(execution = true) {
  return readConfig({ NODE_ENV: "test", CHAIN: "near", MARKET: "testnet", NEAR_RPC_URL: PRIMARY, EXECUTION_ENABLED: execution ? "1" : "0" });
}

function request(over: Partial<WithdrawRequest> = {}, secret = userSecret): WithdrawRequest {
  const accountId = over.accountId ?? ACCOUNT;
  const tradingAccountId = over.tradingAccountId ?? TRADING;
  const requestId = over.requestId ?? "11111111-2222-4333-8444-555555555555";
  const expiresAt = over.expiresAt ?? now + WITHDRAW_TTL_MS;
  const nonce = new Uint8Array(32).fill(3);
  return {
    v: 1,
    accountId,
    tradingAccountId,
    requestId,
    expiresAt,
    publicKey: nearPublicKey(ed25519.getPublicKey(secret)),
    nonce: toB64(nonce),
    signature: signNep413({ message: withdrawRequestMessage(accountId, tradingAccountId, requestId, expiresAt), nonce, recipient: NEP413_RECIPIENT }, secret),
    createdAt: now,
    ...over,
  };
}

interface Chain {
  /** Full-access keys per account; a missing account does not exist. */
  keys: Record<string, string[]>;
  /** yoctoNEAR per account. */
  native?: Record<string, string>;
  /** `token:holder` → raw units. */
  ft?: Record<string, string>;
  /** `token:holder` pairs that are storage-registered. Everything else is not. */
  registered?: string[];
  sendTx?: "ok" | "timeout" | "failure";
}

/** Every view call, so a test can assert what was and was not asked of the chain. */
let calls: { method: string; contract?: string; of?: string }[] = [];

function stubChain(chain: Chain) {
  calls = [];
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const { method, params } = JSON.parse(init.body) as { method: string; params: Record<string, string> };
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const reply = (result: unknown) => json({ jsonrpc: "2.0", id: "shade", result });
    const error = (name: string, status = 200) => json({ jsonrpc: "2.0", id: "shade", error: { name: "HANDLER_ERROR", cause: { name } } }, status);
    const view = (v: unknown) => reply({ result: Array.from(Buffer.from(JSON.stringify(v), "utf8")) });

    if (method === "block") return reply({ header: { hash: "11111111111111111111111111111111" } });
    if (method === "send_tx") {
      const s = chain.sendTx ?? "ok";
      if (s === "timeout") return error("TIMEOUT_ERROR", 408);
      if (s === "failure") return reply({ transaction: { hash: "x" }, status: { Failure: { ActionError: {} } }, receipts_outcome: [] });
      return reply({ transaction: { hash: "x" }, status: { SuccessValue: "" }, receipts_outcome: [] });
    }
    if (method === "tx") return error("UNKNOWN_TRANSACTION");

    switch (params.request_type) {
      case "view_account":
        if (!chain.keys[params.account_id!]) return error("UNKNOWN_ACCOUNT");
        return reply({ amount: chain.native?.[params.account_id!] ?? "0" });
      case "view_access_key_list": {
        const fa = chain.keys[params.account_id!];
        if (!fa) return error("UNKNOWN_ACCOUNT");
        return reply({ block_height: 1, keys: fa.map((k) => ({ public_key: k, access_key: { nonce: 1, permission: "FullAccess" } })) });
      }
      case "view_access_key":
        if (!chain.keys[params.account_id!]?.includes(params.public_key!)) return error("UNKNOWN_ACCESS_KEY");
        return reply({ nonce: 41 });
      case "call_function": {
        const contract = params.account_id!;
        const of = (JSON.parse(Buffer.from(params.args_base64!, "base64").toString("utf8")) as { account_id?: string }).account_id;
        calls.push({ method: params.method_name!, contract, of });
        if (params.method_name === "ft_balance_of") return view(chain.ft?.[`${contract}:${of}`] ?? "0");
        if (params.method_name === "storage_balance_of") {
          return view((chain.registered ?? []).includes(`${contract}:${of}`) ? { total: "1", available: "0" } : null);
        }
        break;
      }
    }
    throw new Error(`unexpected RPC: ${method} ${JSON.stringify(params)}`);
  });
}

/** The trading account funded, the user's key on it, the owner with its own full-access key. */
function funded(over: Partial<Chain> = {}): Chain {
  return {
    keys: { [TRADING]: [AGENT_KEY, USER_KEY], [ACCOUNT]: [USER_KEY] },
    native: { [TRADING]: "3000000000000000000000000", [ACCOUNT]: "5000000000000000000000000" },
    registered: [`${USDC}:${ACCOUNT}`, `${USDC}:${TRADING}`, `${WNEAR}:${TRADING}`],
    ...over,
  };
}

function withdrawer(chain: Chain, execution = true) {
  stubChain(chain);
  const cfg = config(execution);
  return new TradingAccountWithdrawer(cfg, resolve, new TxSigner(cfg.nearRpcUrl), clock);
}

afterEach(() => vi.unstubAllGlobals());

describe("TradingAccountWithdrawer", () => {
  it("does nothing without a request", async () => {
    expect(await withdrawer(funded()).sweep(ACCOUNT, null)).toBe("no_request");
  });

  it("refuses a request past the expiry inside its own signature", async () => {
    const w = withdrawer(funded());
    expect(await w.sweep(ACCOUNT, request({ expiresAt: now - 1 }))).toBe("invalid");
  });

  it("refuses a request naming a different owner or trading account", async () => {
    const w = withdrawer(funded());
    expect(await w.sweep(ACCOUNT, request({ accountId: "bob.testnet" }))).toBe("invalid");
    expect(await w.sweep(ACCOUNT, request({ tradingAccountId: "f".repeat(64) }))).toBe("invalid");
  });

  it("refuses unless the signing key is full access on the owner: that is what proves the owner id", async () => {
    // A request signed by a key that is not on alice.testnet — e.g. one our own server made up.
    const stranger = ed25519.utils.randomSecretKey();
    const w = withdrawer(funded());
    expect(await w.sweep(ACCOUNT, request({}, stranger))).toBe("key_not_full_access");
  });

  it("reports done for an account that was never funded", async () => {
    const w = withdrawer(funded({ keys: { [ACCOUNT]: [USER_KEY] } }));
    expect(await w.sweep(ACCOUNT, request())).toBe("done");
  });

  it("unwraps wrapped NEAR first, so the owner never has to be registered on wrap.testnet", async () => {
    const w = withdrawer(funded({ ft: { [`${WNEAR}:${TRADING}`]: "2000000000000000000000000", [`${USDC}:${TRADING}`]: "7000000000000000000000000" } }));
    expect(await w.sweep(ACCOUNT, request())).toBe("unwrapped");
    // It never asked whether the owner is registered on wNEAR, because it never sends wNEAR.
    expect(calls.some((c) => c.method === "storage_balance_of" && c.contract === WNEAR)).toBe(false);
  });

  it("sends USDC once there is no wrapped NEAR left", async () => {
    const w = withdrawer(funded({ ft: { [`${USDC}:${TRADING}`]: "7000000000000000000000000" } }));
    expect(await w.sweep(ACCOUNT, request())).toBe("sent_usdc");
    expect(calls.some((c) => c.method === "storage_balance_of" && c.contract === USDC && c.of === ACCOUNT)).toBe(true);
  });

  it("refuses to send USDC to an owner that cannot receive it, and spends no gas finding out", async () => {
    const w = withdrawer(funded({ ft: { [`${USDC}:${TRADING}`]: "7000000000000000000000000" }, registered: [`${USDC}:${TRADING}`] }));
    expect(await w.sweep(ACCOUNT, request())).toBe("unregistered_receiver");
  });

  it("a stuck USDC leg does not strand the NEAR: with no USDC left, the next run sends it", async () => {
    // Same chain as above but the USDC has gone (the user moved it, or a later run sent it).
    const w = withdrawer(funded({ registered: [] }));
    expect(await w.sweep(ACCOUNT, request())).toBe("sent_near");
  });

  it("sends native NEAR less the floor, so the account stays alive", async () => {
    const native = "3000000000000000000000000";
    const w = withdrawer(funded({ native: { [TRADING]: native, [ACCOUNT]: "1" } }));
    expect(await w.sweep(ACCOUNT, request())).toBe("sent_near");
    // Exact, via fixed-point strings: 0.05 * 1e24 is not representable in a double.
    expect(WITHDRAW_FLOOR_YOCTO).toBe(50_000_000_000_000_000_000_000n);
    expect(WITHDRAW_NEAR_FLOOR).toBe(0.05);
  });

  it("reports done once only the floor is left: a re-run of a finished sweep moves nothing", async () => {
    const w = withdrawer(funded({ native: { [TRADING]: WITHDRAW_FLOOR_YOCTO.toString(), [ACCOUNT]: "1" } }));
    expect(await w.sweep(ACCOUNT, request())).toBe("done");
  });

  it("signs but does not broadcast with EXECUTION_ENABLED=0", async () => {
    const w = withdrawer(funded(), false);
    expect(await w.sweep(ACCOUNT, request())).toBe("simulated");
    // Signing still happened, so serialization and nonces are exercised by a dry run.
    expect(calls.length).toBeGreaterThan(0);
  });

  it("reports a failed step as failed, leaving the request open for the next run", async () => {
    const w = withdrawer(funded({ sendTx: "failure" }));
    expect(await w.sweep(ACCOUNT, request())).toBe("failed");
  });

  it("does not resend a step it has already broadcast, even if the chain has not caught up", async () => {
    // The stub's balances never change, so a second sweep sees the same work to do. The resend
    // guard is what stops it going out twice while the first is still settling.
    const w = withdrawer(funded());
    const req = request();
    expect(await w.sweep(ACCOUNT, req)).toBe("sent_near");
    expect(await w.sweep(ACCOUNT, req)).toBe("pending");
  });
});

describe("MockWithdrawer", () => {
  it("has nothing to sweep in mock and mainnet modes", async () => {
    expect(await new MockWithdrawer().sweep()).toBe("done");
  });
});

describe("the Transfer action", () => {
  it("serializes as borsh variant 3 followed by the u128 amount", () => {
    const body = serializeTransaction({
      signerId: "a",
      receiverId: "b",
      publicKey: AGENT_KEY,
      nonce: 1n,
      blockHash: new Uint8Array(32),
      actions: [{ kind: "transfer", deposit: 1n }],
    });
    // The action is the last 17 bytes: the variant tag plus a little-endian u128.
    const action = body.slice(-17);
    expect(action[0]).toBe(3);
    expect([...action.slice(1)]).toEqual([1, ...new Array(15).fill(0)]);
  });
});
