import { describe, expect, it } from "vitest";
import { DEVNET_VAULT_PROGRAM_ID } from "@shade/shared";
import { createChainBackend } from "../src/chains";
import { readConfig } from "../src/config";
import { keysFromRoot } from "../src/enclave/keys";

const keys = keysFromRoot(new Uint8Array(32).fill(5));
const PROGRAM = "CwM26Q7SXMuDoDzzoU8nW5qUuxZakr4VQTnbhHtBuo72";

describe("chain backend", () => {
  it("defaults to Solana on the mock ledger, with no access-key check", () => {
    const cfg = readConfig({ NODE_ENV: "test", AGENT_DATA_DIR: "/nonexistent-not-written" });
    expect(cfg.chain).toBe("solana");
    expect(cfg.solana.rpcUrl).toBe("https://api.devnet.solana.com");
    expect(cfg.solana.cluster).toBe("devnet");
    // The devnet deployment of shade_vault (2026-12-23); mainnet has none yet.
    expect(cfg.solana.vaultProgramId).toBe(DEVNET_VAULT_PROGRAM_ID);
    expect(readConfig({ NODE_ENV: "test", SOLANA_CLUSTER: "mainnet-beta" }).solana.vaultProgramId).toBeNull();
    const b = createChainBackend(cfg, keys);
    expect(b.chain).toBe("solana");
    expect(b.market.balanceSource).toBe("mock");
    expect(b.hasAccessKey).toBeNull();
    expect(b.testnetReceivers).toBeNull();
  });

  it("MARKET=solana trades the vault; localnet defaults to the localnet program id", async () => {
    const cfg = readConfig({ NODE_ENV: "test", MARKET: "solana", SOLANA_CLUSTER: "localnet", SOLANA_RPC_URL: "http://127.0.0.1:8899" });
    expect(cfg.solana.vaultProgramId).toBe(PROGRAM);
    const b = createChainBackend(cfg, keys);
    expect(b.market.balanceSource).toBe("vault-public");
    expect(b.describe).toMatch(/simulated swaps/);
    expect(await b.activator.activate("anyone", null)).toBe("active");
  });

  it("runs the liquidation keeper only when asked, with its keys in the boot line", () => {
    const env = { NODE_ENV: "test", MARKET: "shadepool", SHADE_POOL_PYTH_POST: "0" };
    expect(createChainBackend(readConfig(env), keys).perpKeeper).toBeNull();
    const b = createChainBackend(readConfig({ ...env, PERP_KEEPER: "1" }), keys);
    expect(b.perpKeeper?.busy()).toBe(false);
    expect(b.describe).toContain(`perp keeper ${keys.solanaKeeper().publicKey} (x25519 ${Buffer.from(keys.solanaKeeperX25519().publicKey).toString("hex")})`);
    expect(() => readConfig({ ...env, MARKET: "mock", PERP_KEEPER: "1" })).toThrow(/needs MARKET=shadepool/);
  });

  it("MARKET=solana on mainnet prices from Pyth only, and needs Hermes for ETH", () => {
    const main = { NODE_ENV: "test", MARKET: "solana", SOLANA_CLUSTER: "mainnet-beta", SOLANA_VAULT_PROGRAM_ID: PROGRAM };
    expect(() => readConfig(main)).toThrow(/needs PYTH_API_KEY/);
    expect(readConfig({ ...main, PYTH_HERMES_URL: "http://hermes.internal:4200" }).solana.pythApiKey).toBeNull();
    const b = createChainBackend(readConfig({ ...main, PYTH_API_KEY: "k" }), keys);
    expect(b.describe).toMatch(/prices: Pyth \(push accounts, then Hermes\)/);
    // Off mainnet nothing changes: Jupiter's price API stays a dev source.
    expect(createChainBackend(readConfig({ NODE_ENV: "test", MARKET: "solana" }), keys).describe).toMatch(/prices: Jupiter \(dev only\)/);
  });

  it("CHAIN=near still builds the deprecated NEAR backend", () => {
    const b = createChainBackend(readConfig({ NODE_ENV: "test", CHAIN: "near" }), keys);
    expect(b.chain).toBe("near");
  });

  it("refuses mismatched chains and markets, and Solana settings that can't work", () => {
    expect(() => readConfig({ NODE_ENV: "test", MARKET: "testnet", NEAR_RPC_URL: "https://rpc.testnet.near.org" })).toThrow(/NEAR market/);
    expect(() => readConfig({ NODE_ENV: "test", MARKET: "live" })).toThrow(/CHAIN=solana/);
    expect(() => readConfig({ NODE_ENV: "test", CHAIN: "near", MARKET: "solana" })).toThrow(/needs CHAIN=solana/);
    expect(() => readConfig({ NODE_ENV: "test", MARKET: "solana", SOLANA_CLUSTER: "mainnet-beta" })).toThrow(/SOLANA_VAULT_PROGRAM_ID on mainnet-beta/);
    expect(() => readConfig({ NODE_ENV: "test", MARKET: "solana", SOLANA_VAULT_PROGRAM_ID: "nope" })).toThrow(/not a Solana address/);
    expect(() => readConfig({ NODE_ENV: "test", MARKET: "solana", SOLANA_VAULT_PROGRAM_ID: PROGRAM, EXECUTION_ENABLED: "1" })).toThrow(/mainnet-beta/);
    expect(() => readConfig({ NODE_ENV: "test", MARKET: "solana", SOLANA_VAULT_PROGRAM_ID: PROGRAM, SOLANA_USDC_MINT: PROGRAM })).toThrow(/localnet only/);
    expect(() => readConfig({ NODE_ENV: "test", CHAIN: "eth" })).toThrow(/CHAIN must be one of near, solana/);
    expect(() => readConfig({ NODE_ENV: "test", SOLANA_CLUSTER: "testnet" })).toThrow(/SOLANA_CLUSTER/);
  });
});
