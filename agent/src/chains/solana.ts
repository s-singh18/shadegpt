// Solana. MARKET=shadepool trades each user's private balance on shade_pool as the ledger's capped
// delegate (adapters/shadePool.ts). MARKET=solana trades each user's vault (solana/programs/shade_vault) as its capped
// delegate: balances from the vault's token accounts, Pyth prices, Jupiter quotes and swaps on
// mainnet (simulated elsewhere, where there is no venue). MARKET=mock keeps a mock ledger so the
// whole flow runs without a validator.
//
// There is no activation or withdrawal step for the agent here: the owner creates, funds and
// withdraws from the vault with their own wallet, and names the delegate themselves.
import { createLpModel } from "../llm/lpModel";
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
import { MockLpVenue } from "../adapters/lpVenue";
import { OrcaLpVenue } from "../adapters/orca";
import { GeckoPoolStats, MockPoolStats } from "../adapters/poolStats";
import type { LpDeps } from "../lp/evaluate";

/** LP strategies: Orca on mainnet from a local wallet, or an in-memory pool (the default). */
export function lpDeps(cfg: AgentConfig): LpDeps {
  if (cfg.lp.venue === "orca") {
    return {
      venue: new OrcaLpVenue({ rpcUrl: cfg.solana.rpcUrl, executionEnabled: cfg.executionEnabled, simulateAs: cfg.lp.simulateAs, priorityFeeMicroLamports: cfg.lp.priorityFeeMicroLamports }),
      stats: new GeckoPoolStats(),
      localWallet: true,
      model: createLpModel(cfg),
    };
  }
  // Sample data: a pool whose price swings ±6% over two hours, and whose fees/LVR cycles between
  // 0.70 and 1.60 over five hours (out of step with the price, so the gate opens and closes at
  // different prices), so a dev run shows opens, recentres, and gate closes with the swap back to
  // the deposit mix. The app labels it with a PreviewNote.
  return {
    venue: new MockLpVenue({ defaultBalances: { a: 0.5, b: 30, sol: 0.5 }, pricePath: (t) => 60 * (1 + 0.06 * Math.sin((2 * Math.PI * t) / 7_200_000)), volumePerDayB: 30_000_000, activeLiquidity: 14_000_000 }),
    stats: new MockPoolStats({ gateRatio: 1.5, dailySigma: 0.04 }, { gateRatioPath: (t) => 1.15 + 0.45 * Math.sin((2 * Math.PI * t) / 18_000_000) }),
    localWallet: true,
    model: createLpModel(cfg),
  };
}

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
    lp: lpDeps(cfg),
  };
  if (cfg.market === "solana") {
    const market = new SolanaVaultMarket(cfg);
    return {
      ...common,
      market,
      executor: new VaultSwapExecutor(cfg, market),
      activator: noActivation,
      describe: `solana ${cfg.solana.cluster}: vault ${cfg.solana.vaultProgramId}, ${cfg.solana.cluster === "mainnet-beta" ? `Jupiter${cfg.executionEnabled ? "" : " (execution off)"}` : "simulated swaps"}${lpDescribe(cfg)}`,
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
  return { ...common, market: m, executor: new MockExecutor(m), activator: new MockActivator(), describe: `solana ${cfg.solana.cluster}: mock ledger${lpDescribe(cfg)}` };
}

function lpDescribe(cfg: AgentConfig): string {
  if (cfg.lp.venue === "mock") return "; LP: mock pool (sample data)";
  return `; LP: Orca mainnet, local wallet, ${cfg.executionEnabled ? "LIVE" : cfg.lp.simulateAs ? `simulated as ${cfg.lp.simulateAs.slice(0, 6)}…` : "simulated"}`;
}
