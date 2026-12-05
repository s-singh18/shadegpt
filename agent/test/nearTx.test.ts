import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { nearPublicKey } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { ONE_YOCTO, TGAS, describeFailure, serializeTransaction, signTransaction } from "../src/adapters/nearTx";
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
