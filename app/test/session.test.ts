// Sign-in on each chain: the deployment's CHAIN decides which signature is accepted, and an account
// id of the other chain's form is refused before its signature is looked at.
import { ed25519 } from "@noble/curves/ed25519.js";
import { fromB64, nearPublicKey, signNep413, signSolanaMessage, solanaAddress } from "@shade/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    set: (k: string, v: string) => jar.set(k, v),
    get: (k: string) => (jar.has(k) ? { value: jar.get(k)! } : undefined),
    delete: (k: string) => jar.delete(k),
  }),
}));

const { resetConfigForTests } = await import("@/lib/server/config");
const { closeDbForTests } = await import("@/lib/server/db");
const { currentAccount, issueChallenge, signIn } = await import("@/lib/server/session");

function useChain(chain: "near" | "solana") {
  process.env.CHAIN = chain;
  process.env.ACCOUNT_KEY_CHECK = "off";
  resetConfigForTests();
}

afterEach(() => {
  delete process.env.CHAIN;
  delete process.env.ACCOUNT_KEY_CHECK;
  resetConfigForTests();
  closeDbForTests();
  jar.clear();
});

const secret = ed25519.utils.randomSecretKey();
const address = solanaAddress(ed25519.getPublicKey(secret));

function solanaSigned(c: { nonce: string; message: string; recipient: string }, account = address, key = secret) {
  return {
    accountId: account,
    publicKey: account,
    signature: signSolanaMessage({ message: c.message, recipient: c.recipient, nonce: fromB64(c.nonce), address: account }, key),
    nonce: c.nonce,
  };
}

describe("sign-in on Solana", () => {
  it("accepts the wallet's signature and starts a session for the address", async () => {
    useChain("solana");
    const c = issueChallenge();
    expect(c.chain).toBe("solana");
    expect(await signIn(solanaSigned(c))).toBe(address);
    expect(await currentAccount()).toBe(address);
  });

  it("refuses a NEP-413 signature and a NEAR account id", async () => {
    useChain("solana");
    const c = issueChallenge();
    const sig = signNep413({ message: c.message, recipient: c.recipient, nonce: fromB64(c.nonce) }, secret);
    await expect(signIn({ accountId: address, publicKey: nearPublicKey(ed25519.getPublicKey(secret)), signature: sig, nonce: c.nonce })).rejects.toThrow(/did not verify/);
    const c2 = issueChallenge();
    await expect(signIn({ accountId: "alice.near", publicKey: address, signature: sig, nonce: c2.nonce })).rejects.toThrow(/not a Solana account/);
  });

  it("refuses a reused challenge", async () => {
    useChain("solana");
    const c = issueChallenge();
    await signIn(solanaSigned(c));
    await expect(signIn(solanaSigned(c))).rejects.toThrow(/expired/);
  });
});

describe("NEAR", () => {
  it("is refused by the app's config: NEAR wallets were deprecated on 2026-12-23", () => {
    useChain("near");
    expect(() => issueChallenge()).toThrow(/CHAIN=near is no longer supported/);
  });

  it("defaults to Solana", () => {
    delete process.env.CHAIN;
    resetConfigForTests();
    expect(issueChallenge().chain).toBe("solana");
  });
});
