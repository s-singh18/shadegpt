// Solana. MARKET=shadepool trades each user's private balance on shade_pool as the ledger's capped
// delegate (adapters/shadePool.ts). MARKET=solana trades each user's vault (solana/programs/shade_vault) as its capped
// delegate: balances from the vault's token accounts, Pyth prices, Jupiter quotes and swaps on
// mainnet (simulated elsewhere, where there is no venue). MARKET=mock keeps a mock ledger so the
// whole flow runs without a validator.
//
// There is no activation or withdrawal step for the agent here: the owner creates, funds and
// withdraws from the vault with their own wallet, and names the delegate themselves.
import path from "node:path";
import { SdkPythPoster } from "@shade/shared/pythPost";
import { type AgentConfig, hermesNeedsKey } from "../config";
import { MockExecutor } from "../adapters/execution";
import { MockMarket } from "../adapters/market";
import { PYTH_FEEDS, SolanaVaultMarket, VaultSwapExecutor } from "../adapters/solanaVault";
import { type Activator, MockActivator } from "../adapters/tradingAccount";
import { MockWithdrawer } from "../adapters/withdraw";
import { PythPullPriceSource, rpcOwnedAccountReader } from "../adapters/priceSource";
import { ConfidentialSwapExecutor, PoolKeeper, RpcShadePoolVenue, ShadePoolMarket } from "../adapters/shadePool";
import type { EnclaveKeys } from "../enclave/keys";
import type { ChainBackend } from "./types";

/** How old a Pyth price may be for a shade_pool quote (an estimate; execution re-prices). */
const QUOTE_PRICE_MAX_AGE_SECS = 120;

/** The vault needs no activation by the agent: it reports `active` without touching the chain. */
const noActivation: Activator = { activate: async () => "active" };

export function solanaBackend(cfg: AgentConfig, keys: EnclaveKeys): ChainBackend {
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
  if (cfg.market === "shadepool") {
    // The user's private balance on shade_pool (solana/pool), traded as the ledger's delegate.
    const sp = cfg.solana.shadePool;
    const venue = new RpcShadePoolVenue({ programId: sp.programId!, clusterOffset: sp.clusterOffset, baseMint: sp.baseMint, quoteMint: sp.quoteMint }, cfg.solana.rpcUrl);
    const pythSource = (maxAgeSecs: number) =>
      new PythPullPriceSource({ feedId: PYTH_FEEDS.SOL, quoteDecimals: 6, accounts: sp.pythAccounts, maxAgeSecs, read: rpcOwnedAccountReader(cfg.solana.rpcUrl) });
    // The executor's price must be one the swap will accept: the app pool's max_price_age_secs
    // (15 s, DEVNET_APP_POOL_PARAMS). Quotes for the model and the guardrails may be older, since
    // the executor re-prices from a freshly posted update and refuses below the approved minimum.
    const price = pythSource(15);
    const quotePrice = pythSource(QUOTE_PRICE_MAX_AGE_SECS);
    const canPost = sp.pythPost && (!!cfg.solana.pythApiKey || !hermesNeedsKey(cfg.solana.hermesUrl));
    if (sp.pythPost && !canPost) console.warn("[agent] shade_pool: PYTH_API_KEY is not set, so no fresh Pyth price is posted before swaps; devnet swaps will fail StalePrice");
    const poster = canPost ? new SdkPythPoster({ rpcUrl: cfg.solana.rpcUrl, hermesUrl: cfg.solana.hermesUrl, apiKey: cfg.solana.pythApiKey }) : null;
    const keeper = sp.keeper ? new PoolKeeper(venue, keys.solanaKeeper().secretKey) : null;
    return {
      ...common,
      market: new ShadePoolMarket(venue, quotePrice, (a) => keys.solanaLedgerX25519For(a).secretKey),
      executor: new ConfidentialSwapExecutor(venue, price, (a) => keys.solanaLedgerX25519For(a), { executionEnabled: cfg.executionEnabled, poster }),
      activator: noActivation,
      keeper,
      describe: `solana ${cfg.solana.cluster}: shade_pool ${sp.programId} (Arcium cluster ${sp.clusterOffset}), ${cfg.executionEnabled ? "confidential swaps LIVE" : "confidential swaps simulated"}${poster ? ", posts Pyth prices" : ""}${keeper ? `, keeper ${keys.solanaKeeper().publicKey}` : ""}`,
    };
  }
  if (cfg.market !== "mock") throw new Error(`CHAIN=solana takes MARKET=solana, MARKET=shadepool or MARKET=mock (got ${cfg.market})`);
  // Its own ledger file: Solana addresses and NEAR account ids must never share balances.
  const m = new MockMarket(path.join(cfg.dataDir, "mock-ledger-solana.json"));
  return { ...common, market: m, executor: new MockExecutor(m), activator: new MockActivator(), describe: `solana ${cfg.solana.cluster}: mock ledger` };
}
