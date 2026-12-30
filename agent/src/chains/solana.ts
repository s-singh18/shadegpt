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
import { FallbackPriceSource, HermesPriceSource, PythPullPriceSource, hermesPrices, rpcOwnedAccountReader } from "../adapters/priceSource";
import { ConfidentialSwapExecutor, PoolKeeper, RpcShadePoolVenue, ShadePoolMarket } from "../adapters/shadePool";
import { LiquidationKeeper, RpcPerpKeeperVenue } from "../adapters/perpKeeper";
import type { EnclaveKeys } from "../enclave/keys";
import type { ChainBackend } from "./types";
import { MainnetLpVenue, MockLpVenue } from "../adapters/lpVenue";
import { MeteoraLpVenue } from "../adapters/meteora";
import { OrcaLpVenue } from "../adapters/orca";
import { GeckoPoolStats, MockPoolStats } from "../adapters/poolStats";
import { PaperLpVenue, orcaPaperReader } from "../adapters/paperLp";
import { MockUsdOracle, PythUsdOracle } from "../adapters/usdOracle";
import type { LpDeps } from "../lp/evaluate";
import { BinanceCandles, MockCandles } from "../adapters/candles";
import { JupiterPerpsVenue } from "../adapters/jupiterPerps";
import { MockPerpVenue } from "../adapters/perpVenue";
import type { PerpDeps } from "../perp/evaluate";

/**
 * Pyth on mainnet: the push accounts over RPC, then Hermes for whatever they couldn't give fresh.
 * solanaBackend builds one per process, so the vault, LP and perp paths share its cache.
 */
export function lpOracle(cfg: AgentConfig, rpcUrl: string): PythUsdOracle {
  return new PythUsdOracle({ read: rpcOwnedAccountReader(rpcUrl), hermesUrl: cfg.solana.hermesUrl, apiKey: cfg.solana.pythApiKey });
}

/** Paper positions on live Orca mainnet reads (LP_VENUE=paper, and the tournament runner). */
export function paperVenue(cfg: AgentConfig, oracle: PythUsdOracle, dir = path.join(cfg.dataDir, "lp-paper")): PaperLpVenue {
  const orca = new OrcaLpVenue({ rpcUrl: cfg.lp.rpcUrl, executionEnabled: false, simulateAs: null, priorityFeeMicroLamports: cfg.lp.priorityFeeMicroLamports });
  return new PaperLpVenue({
    reader: orcaPaperReader(orca),
    dir,
    fundUsd: cfg.lp.paperFundUsd,
    usdOf: async (symbol) => (await oracle.usd([symbol]))[symbol]?.price,
  });
}

/**
 * LP strategies: Orca and Meteora on mainnet from a local wallet (LP_VENUE=orca, each pool on its
 * own venue), paper on live Orca reads, or an in-memory pool (the default).
 */
export function lpDeps(cfg: AgentConfig, pyth?: PythUsdOracle): LpDeps {
  if (cfg.lp.venue === "orca") {
    const chain = { rpcUrl: cfg.solana.rpcUrl, executionEnabled: cfg.executionEnabled, simulateAs: cfg.lp.simulateAs, priorityFeeMicroLamports: cfg.lp.priorityFeeMicroLamports };
    return {
      venue: new MainnetLpVenue({ orca: new OrcaLpVenue(chain), meteora: new MeteoraLpVenue(chain) }),
      stats: new GeckoPoolStats(),
      oracle: pyth ?? lpOracle(cfg, cfg.solana.rpcUrl),
      localWallet: true,
      model: createLpModel(cfg),
    };
  }
  if (cfg.lp.venue === "paper") {
    const oracle = pyth ?? lpOracle(cfg, cfg.lp.rpcUrl);
    return { venue: paperVenue(cfg, oracle), stats: new GeckoPoolStats(), oracle, localWallet: true, model: createLpModel(cfg) };
  }
  // Sample data: a pool whose price swings ±6% over two hours, and whose fees/LVR cycles between
  // 0.70 and 1.60 over five hours (out of step with the price, so the gate opens and closes at
  // different prices), so a dev run shows opens, recentres, and gate closes with the swap back to
  // the deposit mix. The app labels it with a PreviewNote.
  const pricePath = (t: number) => 60 * (1 + 0.06 * Math.sin((2 * Math.PI * t) / 7_200_000));
  return {
    venue: new MockLpVenue({ defaultBalances: { a: 0.5, b: 30, sol: 0.5 }, pricePath, volumePerDayB: 30_000_000, activeLiquidity: 14_000_000 }),
    stats: new MockPoolStats({ gateRatio: 1.5, dailySigma: 0.04 }, { gateRatioPath: (t) => 1.15 + 0.45 * Math.sin((2 * Math.PI * t) / 18_000_000) }),
    // The sample oracle follows the sample pool, so the cross-check passes.
    oracle: new MockUsdOracle(() => ({ SOL: pricePath(Date.now()) })),
    localWallet: true,
    model: createLpModel(cfg),
  };
}

/**
 * Perp strategies: Jupiter Perps on mainnet from a local wallet, or an in-memory market (the
 * default). Jupiter's mark is checked against Pyth before any open (perp_oracle_divergence).
 */
export function perpDeps(cfg: AgentConfig, pyth?: PythUsdOracle): PerpDeps {
  if (cfg.perp.venue === "jupiter") {
    return {
      venue: new JupiterPerpsVenue({ rpcUrl: cfg.solana.rpcUrl, executionEnabled: cfg.executionEnabled, simulateAs: cfg.perp.simulateAs }),
      candles: new BinanceCandles(),
      localWallet: true,
      oracle: pyth ?? lpOracle(cfg, cfg.solana.rpcUrl),
    };
  }
  // Sample data: SOL rises about 0.4% a day into the agent's start, so the 7, 14 and 30-day trends
  // agree and the rules open a long, with a small six-hour wiggle that puts the stop about 6.5% away.
  // The venue's price swings ±8% around that every three hours, so a dev run also shows stop-outs.
  // The app labels it with a PreviewNote.
  const t0 = Date.now();
  const trend = (t: number) => 60 * Math.exp((0.004 * (t - t0)) / 86_400_000) * (1 + 0.006 * Math.sin((2 * Math.PI * t) / 21_600_000));
  const pricePath = (t: number) => trend(t) * (1 + 0.08 * Math.sin((2 * Math.PI * t) / 10_800_000));
  return {
    venue: new MockPerpVenue({ defaultBalances: { usdc: 100, sol: 0.1 }, pricePath }),
    candles: new MockCandles(trend),
    localWallet: true,
    // The sample oracle follows the sample venue, so the cross-check passes.
    oracle: new MockUsdOracle(() => ({ SOL: pricePath(Date.now()) })),
  };
}

/** How old a Pyth price may be for a shade_pool quote (an estimate; execution re-prices). */
const QUOTE_PRICE_MAX_AGE_SECS = 120;

/** The vault needs no activation by the agent: it reports `active` without touching the chain. */
const noActivation: Activator = { activate: async () => "active" };

export function solanaBackend(cfg: AgentConfig, keys: EnclaveKeys): ChainBackend {
  // Mainnet reads go through SOLANA_RPC_URL; elsewhere the push accounts are read on mainnet
  // through LP_RPC_URL (the LP path's paper reads). Built only when something here reads it.
  const mainnet = cfg.solana.cluster === "mainnet-beta";
  const pyth = cfg.lp.venue !== "mock" || cfg.perp.venue === "jupiter" || (cfg.market === "solana" && mainnet) ? lpOracle(cfg, mainnet ? cfg.solana.rpcUrl : cfg.lp.rpcUrl) : undefined;
  const common = {
    chain: "solana" as const,
    withdrawer: new MockWithdrawer(),
    // A Solana address is its own key, so a verified signature needs no on-chain key lookup.
    hasAccessKey: null,
    testnetReceivers: null,
    lp: lpDeps(cfg, pyth),
    perp: perpDeps(cfg, pyth),
  };
  if (cfg.market === "solana") {
    const market = new SolanaVaultMarket(cfg, mainnet ? { oracle: pyth } : {});
    return {
      ...common,
      market,
      executor: new VaultSwapExecutor(cfg, market),
      activator: noActivation,
      describe: `solana ${cfg.solana.cluster}: vault ${cfg.solana.vaultProgramId}, ${mainnet ? `Jupiter${cfg.executionEnabled ? "" : " (execution off)"}, prices: Pyth (push accounts, then Hermes)` : `simulated swaps, prices: ${cfg.solana.pythApiKey || !hermesNeedsKey(cfg.solana.hermesUrl) ? "Pyth Hermes" : "Jupiter (dev only)"}`}${lpDescribe(cfg)}`,
    };
  }
  if (cfg.market === "shadepool") {
    // The user's private balance on shade_pool (solana/pool), traded as the ledger's delegate.
    const sp = cfg.solana.shadePool;
    const poolCfg = { programId: sp.programId!, clusterOffset: sp.clusterOffset, baseMint: sp.baseMint, quoteMint: sp.quoteMint };
    const venue = new RpcShadePoolVenue(poolCfg, cfg.solana.rpcUrl);
    const pythSource = (maxAgeSecs: number) =>
      new PythPullPriceSource({ feedId: PYTH_FEEDS.SOL, quoteDecimals: 6, accounts: sp.pythAccounts, maxAgeSecs, read: rpcOwnedAccountReader(cfg.solana.rpcUrl) });
    // The executor's price must be one the swap will accept: the app pool's max_price_age_secs
    // (15 s, DEVNET_APP_POOL_PARAMS). Quotes for the model and the guardrails may be older, since
    // the executor re-prices from a freshly posted update and refuses below the approved minimum.
    const price = pythSource(15);
    const hermesOk = !!cfg.solana.pythApiKey || !hermesNeedsKey(cfg.solana.hermesUrl);
    // Nobody keeps a devnet SOL/USD push account fresh any more (7UVim… moves only when we post), so
    // with no fresh account the quotes fall back to Hermes rather than failing every evaluation.
    const quotePrice = hermesOk
      ? new FallbackPriceSource(
          pythSource(QUOTE_PRICE_MAX_AGE_SECS),
          new HermesPriceSource({ hermesUrl: cfg.solana.hermesUrl, apiKey: cfg.solana.pythApiKey, feedId: PYTH_FEEDS.SOL, quoteDecimals: 6, maxAgeSecs: QUOTE_PRICE_MAX_AGE_SECS }),
        )
      : pythSource(QUOTE_PRICE_MAX_AGE_SECS);
    const canPost = sp.pythPost && hermesOk;
    if (sp.pythPost && !canPost) console.warn("[agent] shade_pool: PYTH_API_KEY is not set, so no fresh Pyth price is posted before swaps; devnet swaps will fail StalePrice");
    const hermes = { hermesUrl: cfg.solana.hermesUrl, apiKey: cfg.solana.pythApiKey };
    const poster = canPost ? new SdkPythPoster({ rpcUrl: cfg.solana.rpcUrl, ...hermes }) : null;
    let perpKeeper: LiquidationKeeper | null = null;
    if (sp.perpKeeper) {
      const perpVenue = new RpcPerpKeeperVenue(poolCfg, cfg.solana.rpcUrl);
      if (canPost) perpVenue.poster = (feedId) => new SdkPythPoster({ rpcUrl: cfg.solana.rpcUrl, ...hermes, feedId });
      else console.warn("[agent] shade_pool: the perp keeper can't post prices, so it only acts on prices others post");
      perpKeeper = new LiquidationKeeper(
        perpVenue,
        { signer: keys.solanaKeeper().secretKey, x25519: keys.solanaKeeperX25519().secretKey },
        { executionEnabled: cfg.executionEnabled, feed: canPost ? (feedIds) => hermesPrices(feedIds, { ...hermes, quoteDecimals: 6, maxAgeSecs: 15 }) : null, slot: () => perpVenue.slot() },
      );
    }
    const keeper = sp.keeper ? new PoolKeeper(venue, keys.solanaKeeper().secretKey, { maxCurvePools: sp.keeperCurvePools, hold: () => perpKeeper?.busy() ?? false }) : null;
    return {
      ...common,
      market: new ShadePoolMarket(venue, quotePrice, (a) => keys.solanaLedgerX25519For(a).secretKey),
      executor: new ConfidentialSwapExecutor(venue, price, (a) => keys.solanaLedgerX25519For(a), { executionEnabled: cfg.executionEnabled, poster }),
      activator: noActivation,
      keeper,
      perpKeeper,
      deposits: { venue, ledgerKeyFor: (a) => keys.solanaLedgerX25519For(a).secretKey },
      describe: `solana ${cfg.solana.cluster}: shade_pool ${sp.programId} (Arcium cluster ${sp.clusterOffset}), ${cfg.executionEnabled ? "confidential swaps LIVE" : "confidential swaps simulated"}${poster ? ", posts Pyth prices" : ""}${keeper ? `, keeper ${keys.solanaKeeper().publicKey}` : ""}${perpKeeper ? `, perp keeper ${keys.solanaKeeper().publicKey} (x25519 ${Buffer.from(keys.solanaKeeperX25519().publicKey).toString("hex")})` : ""}`,
    };
  }
  if (cfg.market !== "mock") throw new Error(`CHAIN=solana takes MARKET=solana, MARKET=shadepool or MARKET=mock (got ${cfg.market})`);
  // Its own ledger file: Solana addresses and NEAR account ids must never share balances.
  const m = new MockMarket(path.join(cfg.dataDir, "mock-ledger-solana.json"));
  return { ...common, market: m, executor: new MockExecutor(m), activator: new MockActivator(), describe: `solana ${cfg.solana.cluster}: mock ledger${lpDescribe(cfg)}${perpDescribe(cfg)}` };
}

function perpDescribe(cfg: AgentConfig): string {
  if (cfg.perp.venue === "mock") return "; perps: mock market (sample data)";
  return `; perps: Jupiter SOL-PERP on mainnet, local wallet, ${cfg.executionEnabled ? "LIVE" : cfg.perp.simulateAs ? `simulated as ${cfg.perp.simulateAs.slice(0, 6)}…` : "simulated"}, mark checked against Pyth`;
}

function lpDescribe(cfg: AgentConfig): string {
  if (cfg.lp.venue === "mock") return "; LP: mock pool (sample data)";
  if (cfg.lp.venue === "paper") return `; LP: PAPER on live Orca mainnet reads (nothing sent${cfg.executionEnabled ? ", whatever EXECUTION_ENABLED says" : ""})`;
  return `; LP: Orca and Meteora mainnet, local wallet, ${cfg.executionEnabled ? "LIVE" : cfg.lp.simulateAs ? `simulated as ${cfg.lp.simulateAs.slice(0, 6)}…` : "simulated"}`;
}
