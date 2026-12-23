import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import {
  NEP413_RECIPIENT,
  SOLANA_ASSETS,
  isSolanaAddress,
  nearPublicKey,
  needsAccessKeyCheck,
  signNep413,
  signSolanaMessage,
  solanaAddress,
  solanaSignText,
  solanaAssetByMint,
  solanaAssets,
  solanaTradableAssets,
  verifySolanaMessage,
  verifyWalletSignature,
} from "../src";

const secret = ed25519.utils.randomSecretKey();
const address = solanaAddress(ed25519.getPublicKey(secret));
const nonce = new Uint8Array(32).fill(9);
const message = "Sign in to ShadeGPT.AI";
const payload = { message, nonce, recipient: NEP413_RECIPIENT, address };

describe("solana message signing", () => {
  it("round-trips", () => {
    const signature = signSolanaMessage(payload, secret);
    expect(verifySolanaMessage(payload, { publicKey: address, signature })).toBe(true);
  });

  it("puts the statement, recipient, account and nonce in the signed text", () => {
    const text = solanaSignText(payload);
    expect(text).toContain(message);
    expect(text).toContain(`For: ${NEP413_RECIPIENT}`);
    expect(text).toContain(`Account: ${address}`);
    expect(text).toContain("Nonce: ");
    // Not the SIWS header, which wallets would check against the page's domain.
    expect(text).not.toMatch(/wants you to sign in/);
  });

  it("rejects a changed message, nonce, recipient or account", () => {
    const signature = signSolanaMessage(payload, secret);
    const other = solanaAddress(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
    expect(verifySolanaMessage({ ...payload, message: "Approve something else" }, { publicKey: address, signature })).toBe(false);
    expect(verifySolanaMessage({ ...payload, nonce: new Uint8Array(32).fill(1) }, { publicKey: address, signature })).toBe(false);
    expect(verifySolanaMessage({ ...payload, recipient: "someone-else" }, { publicKey: address, signature })).toBe(false);
    expect(verifySolanaMessage({ ...payload, address: other }, { publicKey: other, signature })).toBe(false);
  });

  it("rejects a key that is not the address", () => {
    const otherSecret = ed25519.utils.randomSecretKey();
    const other = solanaAddress(ed25519.getPublicKey(otherSecret));
    const signature = signSolanaMessage({ ...payload, address }, otherSecret);
    expect(verifySolanaMessage(payload, { publicKey: other, signature })).toBe(false);
  });

  it("refuses a non-32-byte nonce and junk signatures without throwing", () => {
    expect(() => solanaSignText({ ...payload, nonce: new Uint8Array(8) })).toThrow();
    expect(verifySolanaMessage(payload, { publicKey: address, signature: "not base64!" })).toBe(false);
    expect(verifySolanaMessage({ ...payload, address: "nope" }, { publicKey: "nope", signature: "AAAA" })).toBe(false);
  });

  it("recognizes addresses", () => {
    expect(isSolanaAddress(address)).toBe(true);
    expect(isSolanaAddress("alice.testnet")).toBe(false);
  });
});

describe("verifyWalletSignature", () => {
  it("dispatches by chain", () => {
    const sol = signSolanaMessage(payload, secret);
    expect(verifyWalletSignature("solana", { message, nonce, recipient: NEP413_RECIPIENT, accountId: address }, { publicKey: address, signature: sol })).toBe(true);

    const nearKey = nearPublicKey(ed25519.getPublicKey(secret));
    const near = signNep413({ message, nonce, recipient: NEP413_RECIPIENT }, secret);
    expect(verifyWalletSignature("near", { message, nonce, recipient: NEP413_RECIPIENT, accountId: "alice.testnet" }, { publicKey: nearKey, signature: near })).toBe(true);
  });

  it("does not accept one chain's signature under the other", () => {
    const sol = signSolanaMessage(payload, secret);
    const nearKey = nearPublicKey(ed25519.getPublicKey(secret));
    expect(verifyWalletSignature("near", { message, nonce, recipient: NEP413_RECIPIENT, accountId: address }, { publicKey: nearKey, signature: sol })).toBe(false);

    const near = signNep413({ message, nonce, recipient: NEP413_RECIPIENT }, secret);
    expect(verifyWalletSignature("solana", { message, nonce, recipient: NEP413_RECIPIENT, accountId: address }, { publicKey: address, signature: near })).toBe(false);
  });

  it("needs an access-key check only on NEAR", () => {
    expect(needsAccessKeyCheck("near")).toBe(true);
    expect(needsAccessKeyCheck("solana")).toBe(false);
  });
});

describe("Solana asset registry", () => {
  it("has a mint for every tradable asset and none for NEAR yet", () => {
    expect(solanaTradableAssets("mainnet-beta")).toEqual(["USDC", "ETH", "SOL"]);
    expect(solanaTradableAssets("devnet")).toEqual(["USDC", "SOL"]);
    for (const c of ["mainnet-beta", "devnet"] as const) {
      for (const a of solanaTradableAssets(c)) expect(isSolanaAddress(SOLANA_ASSETS[c][a].mint!)).toBe(true);
    }
  });

  it("takes a USDC mint override on localnet, never on mainnet", () => {
    expect(solanaTradableAssets("localnet")).toEqual(["SOL"]);
    const local = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
    expect(solanaTradableAssets("localnet", local)).toEqual(["USDC", "SOL"]);
    expect(solanaAssetByMint("localnet", local, local)).toBe("USDC");
    expect(solanaAssetByMint("devnet", "So11111111111111111111111111111111111111112")).toBe("SOL");
    expect(() => solanaAssets("mainnet-beta", local)).toThrow(/mainnet/);
  });
});
