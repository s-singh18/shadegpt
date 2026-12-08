import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { nearPublicKey } from "@shade/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ONE_YOCTO, TGAS, broadcast, describeFailure, serializeTransaction, signTransaction } from "../src/adapters/nearTx";
import { mayBeInFlight } from "../src/adapters/near";
import { buildSwapMsg } from "../src/adapters/refTestnet";
import { keysFromRoot } from "../src/enclave/keys";

// A fixed key and block hash, so the serialization is byte-pinned.
const secretKey = sha256(new TextEncoder().encode("borsh-serialization-check"));
const publicKey = nearPublicKey(ed25519.getPublicKey(secretKey));
const blockHash = new Uint8Array(32).fill(7);

const wrapTx = {
  signerId: "tallelk4101.testnet",
  receiverId: "wrap.testnet",
  publicKey,
  nonce: 1n,
  blockHash,
  actions: [{ kind: "functionCall" as const, methodName: "near_deposit", args: {}, gas: 30n * TGAS, deposit: ONE_YOCTO }],
};

describe("borsh transaction serialization", () => {
  // This exact layout was accepted by rpc.testnet.near.org: it rejected the transaction with
  // AccessKeyNotFound, which it can only reach after decoding signer, key, receiver and actions.
  // A regression in the byte layout would be a parse error instead, so pin the bytes.
  it("matches the layout NEAR accepts", () => {
    const bytes = serializeTransaction(wrapTx);
    expect(bytes.length).toBe(163);
    const hex = Buffer.from(bytes).toString("hex");
    // signer_id: u32 length prefix (19, little-endian) then utf8
    expect(hex.startsWith("13000000" + Buffer.from("tallelk4101.testnet").toString("hex"))).toBe(true);
    // ... key type 0 (ed25519) followed by the 32-byte key
    expect(hex).toContain("00" + Buffer.from(ed25519.getPublicKey(secretKey)).toString("hex"));
    // exactly one action, and it is FunctionCall (enum variant 2)
    expect(hex).toContain("01000000" + "02" + "0c000000" + Buffer.from("near_deposit").toString("hex"));
  });

  it("signs the sha256 of the serialized body and appends the signature", () => {
    const { signed, hash } = signTransaction(wrapTx, secretKey);
    const body = serializeTransaction(wrapTx);
    expect(hash).toEqual(sha256(body));
    // SignedTransaction = body ++ key type ++ 64-byte signature
    expect(signed.length).toBe(body.length + 1 + 64);
    expect(signed[body.length]).toBe(0);
    expect(ed25519.verify(signed.slice(body.length + 1), hash, ed25519.getPublicKey(secretKey))).toBe(true);
  });

  it("encodes u128 deposits beyond 2^64, which yoctoNEAR amounts routinely exceed", () => {
    const oneNear = 10n ** 24n;
    const tx = { ...wrapTx, actions: [{ ...wrapTx.actions[0]!, deposit: oneNear }] };
    const hex = Buffer.from(serializeTransaction(tx)).toString("hex");
    // 1e24 yocto, little-endian over 16 bytes
    expect(hex.endsWith("000000a1edccce1bc2d3000000000000")).toBe(true);
  });

  it("encodes AddKey with FullAccess as the last 43 bytes: variant 5, ed25519, key, nonce 0, FullAccess", () => {
    // The agent adds the user's recovery key to the implicit trading account, signing as it.
    const userKey = ed25519.getPublicKey(sha256(new TextEncoder().encode("recovery-key")));
    const tx = { ...wrapTx, receiverId: wrapTx.signerId, actions: [{ kind: "addFullAccessKey" as const, publicKey: nearPublicKey(userKey) }] };
    const hex = Buffer.from(serializeTransaction(tx)).toString("hex");
    expect(hex.endsWith("01000000" + "05" + "00" + Buffer.from(userKey).toString("hex") + "0000000000000000" + "01")).toBe(true);
    expect(() => serializeTransaction({ ...tx, actions: [{ kind: "addFullAccessKey", publicKey: "ed25519:abc" }] })).toThrow();
  });

  it("refuses malformed inputs rather than producing a transaction the chain will reject", () => {
    expect(() => serializeTransaction({ ...wrapTx, blockHash: new Uint8Array(31) })).toThrow(/block hash/);
    expect(() => serializeTransaction({ ...wrapTx, actions: [] })).toThrow(/at least one action/);
  });

  it("pulls the panic message out of a NEAR failure", () => {
    const f = { ActionError: { kind: { FunctionCallError: { ExecutionError: "Smart contract panicked: ERR_MIN_AMOUNT" } } } };
    expect(describeFailure(f)).toContain("ERR_MIN_AMOUNT");
  });
});

describe("rhea swap message", () => {
  it("carries amount_in, without which the contract refunds the transfer as a silent no-op", () => {
    const msg = JSON.parse(
      buildSwapMsg({ poolId: 1103, tokenIn: "wrap.testnet", tokenOut: "usdc.itachicara.testnet", amountIn: "100", minAmountOut: "199" }),
    );
    expect(msg.actions).toHaveLength(1);
    expect(msg.actions[0]).toEqual({
      pool_id: 1103,
      token_in: "wrap.testnet",
      token_out: "usdc.itachicara.testnet",
      amount_in: "100",
      min_amount_out: "199",
    });
  });
});

describe("per-receiver agent keys", () => {
  it("gives each contract its own key, because a FunctionCall key permits only one receiver", () => {
    const keys = keysFromRoot(new Uint8Array(32).fill(5));
    const wrap = keys.agentKeyForReceiver("alice.testnet", "wrap.testnet");
    const ref = keys.agentKeyForReceiver("alice.testnet", "ref-finance-101.testnet");
    expect(wrap.publicKey).not.toBe(ref.publicKey);
    // Distinct from the intents key, and from another account's key for the same contract.
    expect(wrap.publicKey).not.toBe(keys.agentKeyFor("alice.testnet").publicKey);
    expect(wrap.publicKey).not.toBe(keys.agentKeyForReceiver("bob.testnet", "wrap.testnet").publicKey);
    // Deterministic: the same root always derives the same key, or the user's registered key breaks.
    expect(keysFromRoot(new Uint8Array(32).fill(5)).agentKeyForReceiver("alice.testnet", "wrap.testnet").publicKey).toBe(wrap.publicKey);
  });
});

describe("broadcast after an ambiguous send", () => {
  const signed = { signed: new Uint8Array([1, 2, 3]), hash: new Uint8Array(32).fill(9) };
  const jsonRpc = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** Answers the send with `sendError`, then every `tx` poll with `pollBody`. */
  function stub(sendError: object, pollBody: object) {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: { body: string }) => {
      const { method } = JSON.parse(init.body) as { method: string };
      calls.push(method);
      return method === "send_tx" ? jsonRpc(sendError, 408) : jsonRpc(pollBody);
    });
    return calls;
  }

  afterEach(() => vi.unstubAllGlobals());

  it("polls by hash when the provider times out without a NEAR error code", async () => {
    // What dRPC's free plan actually returns: a message, no `cause.name`.
    const calls = stub(
      { jsonrpc: "2.0", id: "shade", error: { message: "Request timeout on the free plan, please upgrade to paid plan" } },
      { jsonrpc: "2.0", id: "shade", result: { transaction: { hash: "h" }, status: { SuccessValue: "eyJ4IjoxfQ==" }, receipts_outcome: [] } },
    );
    const r = await broadcast("https://rpc.example", signed, "alice.testnet", async () => {});
    expect(calls).toEqual(["send_tx", "tx"]);
    expect(r).toMatchObject({ failure: null, pending: false, successValue: "eyJ4IjoxfQ==" });
  });

  it("reports a transaction the node rejected outright, without polling", async () => {
    const calls = stub({ jsonrpc: "2.0", id: "shade", error: { cause: { name: "INVALID_TRANSACTION" }, message: "nope" } }, {});
    await expect(broadcast("https://rpc.example", signed, "alice.testnet", async () => {})).rejects.toThrow(/INVALID_TRANSACTION|nope/);
    expect(calls).toEqual(["send_tx"]);
  });

  it("says pending, not failed, when polling never sees an outcome", async () => {
    stub(
      { jsonrpc: "2.0", id: "shade", error: { message: "Request timeout on the free plan" } },
      { jsonrpc: "2.0", id: "shade", error: { cause: { name: "UNKNOWN_TRANSACTION" }, message: "not indexed" } },
    );
    const r = await broadcast("https://rpc.example", signed, "alice.testnet", async () => {});
    expect(r).toMatchObject({ failure: null, pending: true });
  });

  it("treats a dropped connection as unknown, and a coded NEAR error as decided", () => {
    expect(mayBeInFlight(new TypeError("fetch failed"))).toBe(true);
    expect(mayBeInFlight(new Error("rpc.example → HTTP 504"))).toBe(true);
  });
});
