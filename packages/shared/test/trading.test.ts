import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import {
  NEP413_RECIPIENT,
  type RecoveryAuth,
  implicitAccountId,
  isImplicitAccountId,
  nearPublicKey,
  recoveryAuthMessage,
  signAgentTradingKeyStatement,
  signNep413,
  toB64,
  verifyAgentTradingKeyStatement,
  verifyRecoveryAuth,
} from "../src";

const idSecret = ed25519.utils.randomSecretKey();
const idPub = toB64(ed25519.getPublicKey(idSecret));
const agentPub = nearPublicKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));

describe("implicitAccountId", () => {
  it("is the hex of the ed25519 key (a real testnet vector)", () => {
    expect(implicitAccountId("ed25519:CNDke4j2MTFu9K4aCz63EVp5H1Y6yQaKqTbModi4s5et")).toBe(
      "a8e02c1fe99d9c04f12bc09e2a7c9cc49b28532d8aa49ccf0032ddff25552ac5",
    );
  });

  it("always yields a valid implicit id", () => {
    expect(isImplicitAccountId(implicitAccountId(agentPub))).toBe(true);
    expect(isImplicitAccountId("alice.testnet")).toBe(false);
  });

  it("rejects anything that is not an ed25519 key", () => {
    expect(() => implicitAccountId("secp256k1:abc")).toThrow(/ed25519/);
    expect(() => implicitAccountId("ed25519:abc")).toThrow(/32 bytes/);
  });
});

describe("verifyAgentTradingKeyStatement", () => {
  const accountId = "alice.testnet";
  const stmt = signAgentTradingKeyStatement(idSecret, accountId, agentPub);

  it("names the key's implicit account and verifies against the attested identity key", () => {
    expect(stmt.tradingAccountId).toBe(implicitAccountId(agentPub));
    expect(verifyAgentTradingKeyStatement(stmt, idPub, accountId)).toBe(true);
  });

  it("rejects a statement whose account is not the key's implicit account", () => {
    // Even correctly signed: a statement must never be read as naming some other account.
    const other = "b".repeat(64);
    const msgSigned = signAgentTradingKeyStatement(idSecret, accountId, agentPub);
    expect(verifyAgentTradingKeyStatement({ ...msgSigned, tradingAccountId: other }, idPub, accountId)).toBe(false);
  });

  it("rejects a different owner", () => {
    expect(verifyAgentTradingKeyStatement(stmt, idPub, "bob.testnet")).toBe(false);
  });

  it("rejects a swapped public key", () => {
    const other = nearPublicKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
    expect(verifyAgentTradingKeyStatement({ ...stmt, publicKey: other, tradingAccountId: implicitAccountId(other) }, idPub, accountId)).toBe(false);
  });

  it("rejects a statement signed by anyone else", () => {
    const forged = signAgentTradingKeyStatement(ed25519.utils.randomSecretKey(), accountId, agentPub);
    expect(verifyAgentTradingKeyStatement(forged, idPub, accountId)).toBe(false);
  });

  it("rejects a malformed signature or key without throwing", () => {
    expect(verifyAgentTradingKeyStatement({ ...stmt, signature: "not base64!!" }, idPub, accountId)).toBe(false);
    expect(verifyAgentTradingKeyStatement({ ...stmt, publicKey: "ed25519:xyz" }, idPub, accountId)).toBe(false);
  });
});

describe("verifyRecoveryAuth", () => {
  const owner = "alice.testnet";
  const trading = implicitAccountId(agentPub);
  const userSecret = ed25519.utils.randomSecretKey();
  const userKey = nearPublicKey(ed25519.getPublicKey(userSecret));

  function auth(over: Partial<RecoveryAuth> = {}, signer = userSecret, account = owner, tradingId = trading): RecoveryAuth {
    const nonce = ed25519.utils.randomSecretKey(); // 32 random bytes
    return {
      v: 1,
      accountId: account,
      tradingAccountId: tradingId,
      recoveryPublicKey: userKey,
      nonce: toB64(nonce),
      signature: signNep413({ message: recoveryAuthMessage(account, tradingId), nonce, recipient: NEP413_RECIPIENT }, signer),
      createdAt: Date.now(),
      ...over,
    };
  }

  it("accepts a signature by the key it names, for this owner and account", () => {
    expect(verifyRecoveryAuth(auth(), owner, trading)).toBe(true);
  });

  it("rejects a different trading account", () => {
    // e.g. after an enclave upgrade: a new key, so a new account, needs a new authorization.
    expect(verifyRecoveryAuth(auth(), owner, "c".repeat(64))).toBe(false);
    expect(verifyRecoveryAuth(auth({ tradingAccountId: "c".repeat(64) }), owner, "c".repeat(64))).toBe(false);
  });

  it("rejects a different owner", () => {
    expect(verifyRecoveryAuth(auth(), "bob.testnet", trading)).toBe(false);
    expect(verifyRecoveryAuth(auth({ accountId: "bob.testnet" }), "bob.testnet", trading)).toBe(false);
  });

  it("rejects a key other than the one that signed", () => {
    // The point of the scheme: nobody can name a key they did not sign with.
    const other = nearPublicKey(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
    expect(verifyRecoveryAuth(auth({ recoveryPublicKey: other }), owner, trading)).toBe(false);
  });

  it("rejects a swapped nonce", () => {
    const a = auth();
    expect(verifyRecoveryAuth({ ...a, nonce: toB64(new Uint8Array(32).fill(9)) }, owner, trading)).toBe(false);
  });

  it("refuses to authorize the agent's own key", () => {
    const agentSecret = ed25519.utils.randomSecretKey();
    const agentKey = nearPublicKey(ed25519.getPublicKey(agentSecret));
    const tradingId = implicitAccountId(agentKey);
    expect(verifyRecoveryAuth(auth({ recoveryPublicKey: agentKey }, agentSecret, owner, tradingId), owner, tradingId)).toBe(false);
  });
});
