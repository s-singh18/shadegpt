import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import {
  NEP413_RECIPIENT,
  WITHDRAW_TTL_MS,
  type WithdrawRequest,
  implicitAccountId,
  nearPublicKey,
  signNep413,
  toB64,
  verifyWithdrawRequest,
  withdrawRequestMessage,
} from "../src";

const OWNER = "alice.testnet";
const now = 1_000_000;
const agentSecret = ed25519.utils.randomSecretKey();
const TRADING = implicitAccountId(nearPublicKey(ed25519.getPublicKey(agentSecret)));

const userSecret = ed25519.utils.randomSecretKey();
const userPub = nearPublicKey(ed25519.getPublicKey(userSecret));
const requestId = "11111111-2222-4333-8444-555555555555";

function request(over: Partial<WithdrawRequest> = {}, secret = userSecret): WithdrawRequest {
  const expiresAt = over.expiresAt ?? now + WITHDRAW_TTL_MS;
  const accountId = over.accountId ?? OWNER;
  const tradingAccountId = over.tradingAccountId ?? TRADING;
  const id = over.requestId ?? requestId;
  const nonce = new Uint8Array(32).fill(7);
  const signature = signNep413({ message: withdrawRequestMessage(accountId, tradingAccountId, id, expiresAt), nonce, recipient: NEP413_RECIPIENT }, secret);
  return {
    v: 1,
    accountId,
    tradingAccountId,
    requestId: id,
    expiresAt,
    publicKey: nearPublicKey(ed25519.getPublicKey(secret)),
    nonce: toB64(nonce),
    signature,
    createdAt: now,
    ...over,
  };
}

describe("withdrawRequestMessage", () => {
  it("names the destination and the account being emptied, so the wallet prompt is readable", () => {
    const m = withdrawRequestMessage(OWNER, TRADING, requestId, now);
    expect(m).toContain(OWNER);
    expect(m).toContain(TRADING);
    expect(m).toContain(`shade-withdraw:v1:${OWNER}:${TRADING}:${requestId}:${now}`);
  });
});

describe("verifyWithdrawRequest", () => {
  it("accepts a request the owner's key signed", () => {
    expect(verifyWithdrawRequest(request(), OWNER, TRADING, now)).toBe(true);
    expect(request().publicKey).toBe(userPub);
  });

  it("rejects one naming a different owner or trading account", () => {
    expect(verifyWithdrawRequest(request(), "bob.testnet", TRADING, now)).toBe(false);
    expect(verifyWithdrawRequest(request(), OWNER, "f".repeat(64), now)).toBe(false);
  });

  it("rejects one past its expiry: the expiry is signed, so this is what stops a stale request", () => {
    const r = request();
    expect(verifyWithdrawRequest(r, OWNER, TRADING, r.expiresAt - 1)).toBe(true);
    expect(verifyWithdrawRequest(r, OWNER, TRADING, r.expiresAt)).toBe(false);
    expect(verifyWithdrawRequest(r, OWNER, TRADING, r.expiresAt + 60_000)).toBe(false);
  });

  it("rejects a request whose fields were changed after signing", () => {
    // Moving the expiry out, or swapping the request id, breaks the signature.
    expect(verifyWithdrawRequest({ ...request(), expiresAt: now + WITHDRAW_TTL_MS * 2 }, OWNER, TRADING, now)).toBe(false);
    expect(verifyWithdrawRequest({ ...request(), requestId: "99999999-2222-4333-8444-555555555555" }, OWNER, TRADING, now)).toBe(false);
  });

  it("rejects the agent's own trading key, which could otherwise authorize itself", () => {
    const r = request({ accountId: TRADING, tradingAccountId: TRADING }, agentSecret);
    expect(verifyWithdrawRequest(r, TRADING, TRADING, now)).toBe(false);
  });

  it("rejects a nonce that is not 32 bytes", () => {
    expect(verifyWithdrawRequest({ ...request(), nonce: toB64(new Uint8Array(16)) }, OWNER, TRADING, now)).toBe(false);
  });

  it("rejects a signature from a key other than the one named", () => {
    const other = ed25519.utils.randomSecretKey();
    expect(verifyWithdrawRequest({ ...request({}, other), publicKey: userPub }, OWNER, TRADING, now)).toBe(false);
  });
});
