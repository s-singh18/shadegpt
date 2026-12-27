// The perp path's configuration refusals and its wallet key (the rest of the perp path: perp.test.ts).
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { keysFromRoot } from "../src/enclave/keys";

const keys = keysFromRoot(randomBytes(32));
const ACCOUNT = keys.solanaDelegateFor("someone").publicKey;
const FUNDED = keys.solanaKeeper().publicKey; // any valid address: PERP_SIMULATE_AS is public, never a key
const env = { NODE_ENV: "test", CHAIN: "solana" };
const jupiter = { ...env, PERP_VENUE: "jupiter", SOLANA_CLUSTER: "mainnet-beta" };

describe("perp config", () => {
  it("defaults to the mock venue with no simulate-as address", () => {
    expect(readConfig({ ...env }).perp).toEqual({ venue: "mock", simulateAs: null });
    expect(() => readConfig({ ...env, PERP_VENUE: "drift" })).toThrow(/PERP_VENUE/);
  });

  it("refuses Jupiter outside a local dev run on Solana mainnet", () => {
    expect(() => readConfig({ ...jupiter, ATTESTATION: "tee" })).toThrow(/ATTESTATION=dev/);
    expect(() => readConfig({ ...jupiter, SOLANA_CLUSTER: "devnet" })).toThrow(/mainnet-beta/);
    expect(() => readConfig({ ...jupiter, CHAIN: "near" })).toThrow(/CHAIN=solana/);
    expect(readConfig(jupiter).perp.venue).toBe("jupiter");
  });

  it("lets EXECUTION_ENABLED=1 run on the mock market only when a real venue is set", () => {
    expect(() => readConfig({ ...env, EXECUTION_ENABLED: "1" })).toThrow(/PERP_VENUE=jupiter/);
    const live = readConfig({ ...jupiter, EXECUTION_ENABLED: "1" });
    expect(live.executionEnabled).toBe(true);
    expect(live.lp.venue).toBe("mock");
  });

  it("takes PERP_SIMULATE_AS only for a Jupiter dry run, and only a valid address", () => {
    expect(readConfig({ ...jupiter, PERP_SIMULATE_AS: FUNDED }).perp.simulateAs).toBe(FUNDED);
    expect(() => readConfig({ ...env, PERP_SIMULATE_AS: FUNDED })).toThrow(/PERP_VENUE=jupiter/);
    expect(() => readConfig({ ...jupiter, PERP_SIMULATE_AS: "not-an-address" })).toThrow(/not a Solana address/);
    expect(() => readConfig({ ...jupiter, EXECUTION_ENABLED: "1", PERP_SIMULATE_AS: FUNDED })).toThrow(/dry run/);
  });
});

describe("perp wallet key", () => {
  it("is its own key: not the LP wallet, the vault delegate or the keeper, and one per account", () => {
    const perp = keys.solanaPerpWalletFor(ACCOUNT).publicKey;
    expect(perp).toBe(keys.solanaPerpWalletFor(ACCOUNT).publicKey);
    expect(perp).not.toBe(keys.solanaLpWalletFor(ACCOUNT).publicKey);
    expect(perp).not.toBe(keys.solanaDelegateFor(ACCOUNT).publicKey);
    expect(perp).not.toBe(keys.solanaKeeper().publicKey);
    expect(perp).not.toBe(keys.solanaPerpWalletFor(FUNDED).publicKey);
  });

  it("comes from the root alone, so perp-wallet.ts signs for the agent's wallet", () => {
    const root = new Uint8Array(32).fill(9);
    const a = keysFromRoot(root).solanaPerpWalletFor(ACCOUNT);
    const b = keysFromRoot(root).solanaPerpWalletFor(ACCOUNT);
    expect(a.publicKey).toBe(b.publicKey);
    expect(Buffer.from(a.secretKey).equals(Buffer.from(b.secretKey))).toBe(true);
    expect(keysFromRoot(new Uint8Array(32).fill(8)).solanaPerpWalletFor(ACCOUNT).publicKey).not.toBe(a.publicKey);
  });
});
