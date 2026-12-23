// Solana. MARKET=solana trades each user's vault (solana/programs/shade_vault) as its capped
// delegate: balances from the vault's token accounts, Pyth prices, Jupiter quotes and swaps on
// mainnet (simulated elsewhere, where there is no venue). MARKET=mock keeps a mock ledger so the
// whole flow runs without a validator.
//
// There is no activation or withdrawal step for the agent here: the owner creates, funds and
// withdraws from the vault with their own wallet, and names the delegate themselves.
import path from "node:path";
import type { AgentConfig } from "../config";
import { MockExecutor } from "../adapters/execution";
import { MockMarket } from "../adapters/market";
import { SolanaVaultMarket, VaultSwapExecutor } from "../adapters/solanaVault";
import { type Activator, MockActivator } from "../adapters/tradingAccount";
import { MockWithdrawer } from "../adapters/withdraw";
import type { ChainBackend } from "./types";

/** The vault needs no activation by the agent: it reports `active` without touching the chain. */
const noActivation: Activator = { activate: async () => "active" };

export function solanaBackend(cfg: AgentConfig): ChainBackend {
  const common = {
    chain: "solana" as const,
    withdrawer: new MockWithdrawer(),
    // A Solana address is its own key, so a verified signature needs no on-chain key lookup.
    hasAccessKey: null,
    testnetReceivers: null,
  };
  if (cfg.market === "solana") {
    const market = new SolanaVaultMarket(cfg);
    return {
      ...common,
      market,
      executor: new VaultSwapExecutor(cfg, market),
      activator: noActivation,
      describe: `solana ${cfg.solana.cluster}: vault ${cfg.solana.vaultProgramId}, ${cfg.solana.cluster === "mainnet-beta" ? `Jupiter${cfg.executionEnabled ? "" : " (execution off)"}` : "simulated swaps"}`,
    };
  }
  if (cfg.market !== "mock") throw new Error(`CHAIN=solana takes MARKET=solana or MARKET=mock (got ${cfg.market})`);
  // Its own ledger file: Solana addresses and NEAR account ids must never share balances.
  const m = new MockMarket(path.join(cfg.dataDir, "mock-ledger-solana.json"));
  return { ...common, market: m, executor: new MockExecutor(m), activator: new MockActivator(), describe: `solana ${cfg.solana.cluster}: mock ledger` };
}
