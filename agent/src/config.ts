// Agent configuration from the environment. Production refuses every dev/mock setting unless
// ALLOW_DEV=1, so a misconfigured deploy fails loudly rather than running unattested.
import type { CreditsConfig } from "./credits";
import { CHAINS, type Chain, SOLANA_CLUSTERS, WSOL_MINT, defaultVaultProgramId, type SolanaCluster, TESTNET_REF_POOL_ID, isSolanaAddress, solanaAssets, DEFAULT_CREDIT_TIERS, MODEL_CATALOG, type TokenPrice } from "@shade/shared";
import { ARCIUM_DEVNET_CLUSTER_OFFSET, DEVNET_PYTH_SOL_USD_ACCOUNTS, defaultShadePoolProgramId } from "@shade/shared/shadePool";

/** The subset of OpenAI-compatible reasoning_effort values the inference providers accept. */
export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | null;
const REASONING_EFFORTS = ["minimal", "low", "medium", "high"] as const;

export interface AgentConfig {
  production: boolean;
  /**
   * The chain this deployment trades on: it decides how wallet signatures are checked and which
   * market, executor and account model the agent uses. One chain per deployment, never per request.
   * Solana is the default since 2026-12-23. CHAIN=near is deprecated: it still runs the NEAR testnet
   * backend (chains/near.ts), but the app no longer offers NEAR wallets.
   */
  chain: Chain;
  solana: {
    rpcUrl: string;
    cluster: SolanaCluster;
    /** The shade_vault program (solana/). Defaults to the localnet build's id on localnet; null elsewhere until deployed. */
    vaultProgramId: string | null;
    /** Localnet only: a USDC-like mint a developer created, since real USDC doesn't exist there. */
    usdcMint: string | null;
    /** Jupiter's API, for quotes and swap instructions (mainnet only). */
    jupiterUrl: string;
    /** Pyth Hermes, for prices. */
    hermesUrl: string;
    /** Pyth's hosted Hermes needs a key since the Pyth Core upgrade (2026-08-26); a self-hosted one may not. Without either, prices come from Jupiter. */
    pythApiKey: string | null;
    /** MARKET=shadepool: the confidential swap pool (solana/pool, Arcium) the agent trades as a ledger delegate. */
    shadePool: {
      programId: string | null;
      clusterOffset: number;
      baseMint: string;
      quoteMint: string;
      /** Pyth `PriceUpdateV2` accounts on the pool's feed that `refresh_price` may read. */
      pythAccounts: string[];
      /**
       * Post a fresh Hermes update to the push account before each live swap (devnet: no account is
       * fresh enough on its own). Paid by the delegate. SHADE_POOL_PYTH_POST=0 turns it off.
       */
      pythPost: boolean;
      /** Settle due epochs (and the first one) on each tick. Settle is permissionless; this is a convenience. */
      keeper: boolean;
      /** With the keeper on: at most this many due curve pools settled per tick (POOL_KEEPER_CURVE_POOLS, default 5; 0 for none). */
      keeperCurvePools: number;
      /** Run the perps liquidation keeper (PERP_KEEPER=1). Its two public keys must be the book's `keeper`. Sends only with EXECUTION_ENABLED=1. */
      perpKeeper: boolean;
    };
  };
  appUrl: string;
  internalToken: string;
  tickMs: number;
  tickJitterMs: number;
  /** Accounts evaluated at once per tick (TICK_CONCURRENCY, default 8). 1 = the sequential loop. */
  tickConcurrency: number;
  evalOverrideMs: number | null;
  attestation: "dev" | "tee";
  dstackSocket: string;
  dataDir: string;
  rootKeyHex: string | null;
  engine: "mock" | "nearai" | "phala" | "local";
  nearAi: {
    baseUrl: string;
    apiKey: string;
    model: string;
    reasoningEffort: ReasoningEffort;
    maxTokens: number;
    /**
     * Encrypt the prompt to an attested model key (NEAR AI E2EE v4) instead of sending it in
     * cleartext. On by default: the prompt is the user's thesis, balances and limits, so the
     * plaintext path is a dev-only fallback and production refuses it without ALLOW_DEV=1.
     */
    e2ee: boolean;
    /** Accept only an UpToDate Intel TCB, instead of the SDK's default (adds OutOfDate, TDRelaunchAdvised). */
    requireUpToDateTcb: boolean;
  };
  /**
   * Phala Confidential AI. Requests go over TLS pinned to the attested gateway's keyset, and every
   * response's signed receipt is checked before the decision is used. There is no switch to turn
   * verification off.
   */
  phala: {
    baseUrl: string;
    apiKey: string;
    model: string;
    reasoningEffort: ReasoningEffort;
    maxTokens: number;
    /** sha256:… compose hashes the gateway's quote must match. Empty accepts any attested compose. */
    composeHashes: string[];
    /** Ask the gateway to route only to zero-data-retention providers. */
    zdr: boolean;
    /**
     * Field-level ACI E2EE to the gateway TEE's attested key. "off": pinned TLS only. "2.1": require
     * v2.1. "2": accept v2 as a floor; v2.1 is still used whenever the keyset lists it.
     */
    e2ee: "off" | "2.1" | "2";
  };
  /**
   * A local OpenAI-compatible server (Ollama, LM Studio, mlx_lm.server) for trying open-weight and
   * fine-tuned models. Dev only: no TEE, no attestation, prompt in cleartext. The base URL must be
   * loopback so the prompt never leaves the machine.
   */
  local: {
    baseUrl: string;
    model: string;
    maxTokens: number;
  };
  /** The daily AI allowance (credits.ts). null: off, the default. */
  credits: CreditsConfig | null;
  mockLlm: "rule" | "hold" | "swap" | "garbage";
  /** mock: in-memory ledger. live / testnet: NEAR (deprecated). solana: the user's on-chain vault. */
  market: "mock" | "live" | "testnet" | "solana" | "shadepool";
  oneClick: { baseUrl: string; jwt: string | null };
  nearRpcUrl: string;
  /**
   * Independent endpoints that must all agree before the agent adds a key to a trading account
   * or trades from one (see fullAccessKeysQuorum). At least two, distinct.
   */
  nearRpcCheckUrls: string[];
  intentsContract: string;
  solverRelayUrl: string;
  /** Rhea Finance (ex-Ref) exchange contract, used only when market === "testnet". */
  refContract: string;
  refPoolId: number;
  signals: "mock" | "live";
  executionEnabled: boolean;
  /**
   * LP strategies. venue mock: an in-memory pool (sample data). orca: the mainnet venues (Orca
   * Whirlpools and Meteora DLMM, each pool on its own), the position owned by a per-account local
   * wallet (dev custody: ATTESTATION=dev only). paper: virtual positions on live Orca mainnet reads,
   * nothing ever sent (adapters/paperLp.ts).
   */
  lp: {
    venue: "mock" | "orca" | "paper";
    /**
     * Mainnet RPC for the LP path's reads when SOLANA_RPC_URL serves another cluster (paper runs
     * on a devnet agent) and for the Pyth push accounts. LP_VENUE=orca uses SOLANA_RPC_URL.
     */
    rpcUrl: string;
    /** LP_VENUE=paper: USD a fresh paper wallet starts with, split 50/50 at the live price. */
    paperFundUsd: number;
    /** Execution off only: read and simulate as this funded address, for a dry run before funding. */
    simulateAs: string | null;
    priorityFeeMicroLamports: number;
    /** Who chooses LP actions. rules (default): lp/policy.ts. model: a local fine-tuned model, dev-only. */
    engine: "rules" | "model";
    /** LP_ENGINE=model: the local model id (an LP adapter); defaults to LOCAL_MODEL. */
    model: string | null;
  };
  /**
   * Perp strategies. venue mock: an in-memory perp venue (sample data). jupiter: Jupiter Perps on
   * mainnet, the position owned by a per-account local wallet (dev custody: ATTESTATION=dev only).
   */
  perp: {
    venue: "mock" | "jupiter";
    /** Execution off only: read and simulate as this funded address, for a dry run before funding. */
    simulateAs: string | null;
  };
  accountKeyCheck: "rpc" | "off";
  healthPort: number;
  codeVersion: string;
}

function num(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

function oneOf<T extends string>(env: NodeJS.ProcessEnv, name: string, allowed: readonly T[], fallback: T): T {
  const v = (env[name] ?? fallback).toLowerCase();
  if (!allowed.includes(v as T)) throw new Error(`${name} must be one of ${allowed.join(", ")} (got "${v}")`);
  return v as T;
}

export function reasoningEffort(env: NodeJS.ProcessEnv, name: string): ReasoningEffort {
  const raw = env[name];
  if (raw === undefined) return "low";
  if (raw === "") return null; // explicitly omit the parameter
  if (!(REASONING_EFFORTS as readonly string[]).includes(raw)) {
    throw new Error(`${name} must be one of ${REASONING_EFFORTS.join(", ")} or empty (got "${raw}")`);
  }
  return raw as ReasoningEffort;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function isLoopback(url: string): boolean {
  const host = hostOf(url);
  return host === "localhost" || host === "[::1]" || host === "::1" || (host !== null && /^127(\.\d{1,3}){3}$/.test(host));
}

/**
 * A testnet RPC host: a `test` or `testnet` label in the hostname, or loopback (a local
 * neard sandbox). Matching on labels rather than a bare substring keeps FastNEAR's
 * `test.rpc.fastnear.com` working while still rejecting any mainnet endpoint.
 */
function isTestnetRpc(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  return /(^|[.-])test(net)?([.-]|$)/.test(host);
}

/**
 * Second-opinion testnet RPCs from different operators, so the key checks never rest on one
 * provider's word. The first that is not NEAR_RPC_URL's own host is used.
 */
// dRPC first: when NEAR_RPC_URL is any FastNEAR host, the second opinion must not be FastNEAR too.
const DEFAULT_TESTNET_CHECK_RPCS = ["https://near-testnet.drpc.org", "https://test.rpc.fastnear.com"];

function rpcCheckUrls(env: NodeJS.ProcessEnv, cfg: AgentConfig): string[] {
  const listed = (env.NEAR_RPC_CHECK_URLS ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  const strip = (u: string) => u.replace(/\/$/, "");
  const host = (u: string) => {
    try {
      return new URL(u).hostname;
    } catch {
      return u;
    }
  };
  const second = DEFAULT_TESTNET_CHECK_RPCS.find((u) => host(u) !== host(cfg.nearRpcUrl));
  const urls = [...new Set((listed.length ? listed : [cfg.nearRpcUrl, ...(cfg.market === "testnet" && second ? [second] : [])]).map(strip))];
  if (cfg.market === "testnet") {
    if (urls.length < 2) throw new Error("MARKET=testnet needs at least two distinct NEAR_RPC_CHECK_URLS");
    const bad = urls.find((u) => !isTestnetRpc(u));
    if (bad) throw new Error(`NEAR_RPC_CHECK_URLS must all be testnet endpoints (got "${bad}")`);
  }
  return urls;
}

/**
 * USD per 1M tokens for the AI allowance: the dearer of the chat model (always NEAR AI) and the
 * decision engine's, from the catalog. A model the catalog has no price for is charged at the top of
 * NEAR AI's own list ($2 in, $10 out), so an unknown price never undercounts. AI_CREDITS_PRICE_* wins.
 */
function creditPrice(env: NodeJS.ProcessEnv): TokenPrice {
  const used = [env.NEARAI_MODEL || "z-ai/glm-5.3-flash", ...(env.ENGINE === "phala" ? [env.PHALA_MODEL || "qwen/qwen4-35b-a3b"] : [])];
  const prices = used.map((m) => MODEL_CATALOG.find((c) => c.providerModel === m)?.pricePer1M ?? { in: 2, out: 10 });
  return { in: num(env, "AI_CREDITS_PRICE_IN", Math.max(...prices.map((p) => p.in))), out: num(env, "AI_CREDITS_PRICE_OUT", Math.max(...prices.map((p) => p.out))) };
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const production = env.NODE_ENV === "production";
  const cfg: AgentConfig = {
    production,
    chain: oneOf(env, "CHAIN", CHAINS, "solana"),
    solana: {
      rpcUrl: env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
      cluster: oneOf(env, "SOLANA_CLUSTER", SOLANA_CLUSTERS, "devnet"),
      vaultProgramId: env.SOLANA_VAULT_PROGRAM_ID || defaultVaultProgramId(env.SOLANA_CLUSTER || "devnet"),
      usdcMint: env.SOLANA_USDC_MINT || null,
      jupiterUrl: (env.JUPITER_URL || "https://api.jup.ag").replace(/\/$/, ""),
      hermesUrl: (env.PYTH_HERMES_URL || "https://hermes.pyth.network").replace(/\/$/, ""),
      pythApiKey: env.PYTH_API_KEY || null,
      shadePool: {
        programId: env.SHADE_POOL_PROGRAM_ID || defaultShadePoolProgramId(env.SOLANA_CLUSTER || "devnet"),
        clusterOffset: num(env, "ARCIUM_CLUSTER_OFFSET", (env.SOLANA_CLUSTER || "devnet") === "devnet" ? ARCIUM_DEVNET_CLUSTER_OFFSET : 0),
        baseMint: env.SHADE_POOL_BASE_MINT || WSOL_MINT,
        // Circle's devnet USDC by default, the mint the app's devnet pool trades.
        quoteMint: env.SHADE_POOL_QUOTE_MINT || solanaAssets(oneOf(env, "SOLANA_CLUSTER", SOLANA_CLUSTERS, "devnet"), null).USDC.mint || "",
        pythAccounts: (env.SHADE_POOL_PYTH_ACCOUNTS || DEVNET_PYTH_SOL_USD_ACCOUNTS.join(",")).split(",").map((a) => a.trim()).filter(Boolean),
        pythPost: (env.SOLANA_CLUSTER || "devnet") === "devnet" && env.SHADE_POOL_PYTH_POST !== "0",
        keeper: env.POOL_KEEPER === "1",
        keeperCurvePools: num(env, "POOL_KEEPER_CURVE_POOLS", 5),
        perpKeeper: env.PERP_KEEPER === "1",
      },
    },
    appUrl: (env.APP_INTERNAL_URL || "http://localhost:3000").replace(/\/$/, ""),
    internalToken: env.INTERNAL_TOKEN || (production ? "" : "dev-internal-token"),
    tickMs: num(env, "TICK_SECONDS", 60) * 1000,
    tickJitterMs: num(env, "TICK_JITTER_SECONDS", 10) * 1000,
    tickConcurrency: Math.max(1, Math.floor(num(env, "TICK_CONCURRENCY", 8))),
    evalOverrideMs: env.EVAL_INTERVAL_OVERRIDE_SEC ? num(env, "EVAL_INTERVAL_OVERRIDE_SEC", 0) * 1000 : null,
    attestation: oneOf(env, "ATTESTATION", ["dev", "tee"] as const, "dev"),
    dstackSocket: env.DSTACK_SOCKET || "/var/run/dstack.sock",
    dataDir: env.AGENT_DATA_DIR || "./data",
    rootKeyHex: env.AGENT_ROOT_KEY || null,
    engine: oneOf(env, "ENGINE", ["mock", "nearai", "phala", "local"] as const, "mock"),
    nearAi: {
      baseUrl: env.NEARAI_BASE_URL || "https://cloud-api.near.ai/v1",
      apiKey: env.NEARAI_API_KEY || "",
      // Must be a NEAR AI first-party Private TEE model: third-party ids on the gateway
      // (anthropic/*, openai/*, google/*, x-ai/*) route outside the enclave and would break
      // the privacy guarantee the product rests on.
      model: env.NEARAI_MODEL || "z-ai/glm-5.3-flash",
      // The TEE models are reasoning models and will spend an entire token budget thinking.
      // Measured on z-ai/glm-5.3-flash: 1500 reasoning tokens unbounded vs 18 at "low", with
      // identical decisions. Note "none" is NOT honoured (~1000 reasoning tokens), so "low"
      // is the floor. Set NEARAI_REASONING_EFFORT="" to omit the parameter entirely.
      reasoningEffort: reasoningEffort(env, "NEARAI_REASONING_EFFORT"),
      maxTokens: num(env, "NEARAI_MAX_TOKENS", 1500),
      // On unless explicitly disabled. Verification needs egress to api.trustedservices.intel.com
      // (Intel TCB collateral) and nras.attestation.nvidia.com (GPU evidence); neither sees the
      // prompt, and both are anchored in keys that ship with the verifier, so they are trusted
      // for availability only.
      e2ee: env.NEARAI_E2EE !== "0",
      requireUpToDateTcb: env.NEARAI_TCB_UPTODATE === "1",
    },
    phala: {
      baseUrl: (env.PHALA_BASE_URL || "https://inference.phala.com/v1").replace(/\/$/, ""),
      apiKey: env.PHALA_AI_API_KEY || "",
      // Stock Qwen4, TEE-only and served by Phala alone (catalog providers: ["phala"]), so the
      // gateway has exactly one upstream it can forward to.
      model: env.PHALA_MODEL || "qwen/qwen4-35b-a3b",
      reasoningEffort: reasoningEffort(env, "PHALA_REASONING_EFFORT"),
      // Qwen4 reasons by default and reasoning tokens count against max_tokens, so this is set
      // well above NEAR's 1500 to keep the JSON decision from being truncated. Tune from a live call.
      maxTokens: num(env, "PHALA_MAX_TOKENS", 4000),
      composeHashes: (env.PHALA_COMPOSE_HASHES ?? "").split(",").map((h) => h.trim()).filter(Boolean),
      zdr: env.PHALA_ZDR !== "0",
      // Off while NEAR AI is the engine under test. Turn on ("2.1") after a live Phala tick.
      e2ee: oneOf(env, "PHALA_E2EE", ["off", "2.1", "2"] as const, "off"),
    },
    local: {
      // Ollama's OpenAI-compatible endpoint. LM Studio is http://127.0.0.1:1234/v1; run mlx_lm.server on --port 8090, since 8080 is AGENT_PORT.
      baseUrl: (env.LOCAL_BASE_URL || "http://127.0.0.1:11434/v1").replace(/\/$/, ""),
      model: env.LOCAL_MODEL || "qwen3:4b-instruct",
      maxTokens: num(env, "LOCAL_MAX_TOKENS", 1500),
    },
    credits:
      env.AI_CREDITS === "1"
        ? {
            // Devnet and localnet tokens are free, so a deposit there earns nothing unless we're testing.
            ...(env.SOLANA_CLUSTER === "mainnet-beta" || env.AI_CREDITS_TEST_TIERS === "1"
              ? { tiers: DEFAULT_CREDIT_TIERS, depositTiers: true }
              : { tiers: DEFAULT_CREDIT_TIERS.slice(0, 1), depositTiers: false }),
            price: creditPrice(env),
            globalDailyUsdMicros: BigInt(Math.round(num(env, "AI_CREDITS_GLOBAL_DAILY_USD", 5) * 1e6)),
            fallbackUsage: { promptTokens: 4_000, completionTokens: 1_500 },
          }
        : null,
    mockLlm: oneOf(env, "MOCK_LLM", ["rule", "hold", "swap", "garbage"] as const, "rule"),
    market: oneOf(env, "MARKET", ["mock", "live", "testnet", "solana", "shadepool"] as const, "mock"),
    oneClick: { baseUrl: env.ONECLICK_BASE_URL || "https://1click.chaindefuser.com", jwt: env.ONECLICK_JWT || null },
    nearRpcUrl: env.NEAR_RPC_URL || "https://rpc.mainnet.near.org",
    nearRpcCheckUrls: [],
    intentsContract: env.INTENTS_CONTRACT || "intents.near",
    solverRelayUrl: env.SOLVER_RELAY_URL || "https://solver-relay-v2.chaindefuser.com/rpc",
    refContract: env.REF_CONTRACT || "ref-finance-101.testnet",
    refPoolId: num(env, "REF_POOL_ID", TESTNET_REF_POOL_ID),
    signals: oneOf(env, "SIGNALS", ["mock", "live"] as const, "mock"),
    executionEnabled: env.EXECUTION_ENABLED === "1",
    lp: {
      venue: oneOf(env, "LP_VENUE", ["mock", "orca", "paper"] as const, "mock"),
      rpcUrl: env.LP_RPC_URL || "https://api.mainnet-beta.solana.com",
      paperFundUsd: num(env, "LP_PAPER_FUND_USD", 50),
      simulateAs: env.LP_SIMULATE_AS || null,
      priorityFeeMicroLamports: num(env, "LP_PRIORITY_FEE_MICROLAMPORTS", 50_000),
      engine: oneOf(env, "LP_ENGINE", ["rules", "model"] as const, "rules"),
      model: env.LP_MODEL || null,
    },
    perp: {
      venue: oneOf(env, "PERP_VENUE", ["mock", "jupiter"] as const, "mock"),
      simulateAs: env.PERP_SIMULATE_AS || null,
    },
    accountKeyCheck: oneOf(env, "ACCOUNT_KEY_CHECK", ["rpc", "off"] as const, production ? "rpc" : "off"),
    healthPort: num(env, "AGENT_PORT", 8080),
    codeVersion: env.CODE_VERSION || "dev",
  };

  if (production && env.ALLOW_DEV !== "1") {
    const bad: string[] = [];
    if (cfg.attestation === "dev") bad.push("ATTESTATION=dev");
    if (cfg.engine === "mock") bad.push("ENGINE=mock");
    if (cfg.market === "mock") bad.push("MARKET=mock");
    if (cfg.signals === "mock") bad.push("SIGNALS=mock");
    if (cfg.engine === "local") bad.push("ENGINE=local (no TEE; the prompt goes to a local model in cleartext)");
    if (cfg.engine === "nearai" && !cfg.nearAi.e2ee) bad.push("NEARAI_E2EE=0 (the prompt would leave the enclave in cleartext)");
    if (cfg.engine === "phala" && cfg.phala.e2ee === "2") bad.push("PHALA_E2EE=2 (v2 lets a party in the middle swap the reply key; use 2.1)");
    if (cfg.accountKeyCheck === "off") bad.push("ACCOUNT_KEY_CHECK=off");
    if (cfg.rootKeyHex) bad.push("AGENT_ROOT_KEY (keys must come from the TEE)");
    if (bad.length) throw new Error(`refusing dev settings in production: ${bad.join(", ")} (set ALLOW_DEV=1 to override)`);
  }
  if (!cfg.internalToken) throw new Error("INTERNAL_TOKEN is required");
  if (cfg.engine === "nearai" && !cfg.nearAi.apiKey) throw new Error("ENGINE=nearai needs NEARAI_API_KEY");
  if (cfg.engine === "phala" && !cfg.phala.apiKey) throw new Error("ENGINE=phala needs PHALA_AI_API_KEY");
  if (cfg.engine === "local" && !isLoopback(cfg.local.baseUrl)) {
    throw new Error(`LOCAL_BASE_URL must be a loopback address, so the prompt never leaves this machine (got "${cfg.local.baseUrl}")`);
  }
  const badHash = cfg.phala.composeHashes.find((h) => !/^sha256:[0-9a-f]{64}$/.test(h));
  if (badHash) throw new Error(`PHALA_COMPOSE_HASHES entries must be sha256:<64 lowercase hex> (got "${badHash}")`);
  // With MARKET=mock, swaps stay on the mock ledger whatever the flag says; LP_VENUE=orca and
  // PERP_VENUE=jupiter are then the only real chain writes.
  if (cfg.executionEnabled && cfg.market === "mock" && cfg.lp.venue !== "orca" && cfg.perp.venue !== "jupiter") {
    throw new Error("EXECUTION_ENABLED=1 needs a real market (MARKET=solana or MARKET=shadepool), LP_VENUE=orca or PERP_VENUE=jupiter");
  }
  if (cfg.perp.venue === "jupiter") {
    // Like the LP wallet, the perp wallet is a key the agent derives and holds: dev custody only.
    if (cfg.attestation !== "dev") throw new Error("PERP_VENUE=jupiter uses a local perp wallet (dev custody): it needs ATTESTATION=dev");
    if (cfg.chain !== "solana") throw new Error("PERP_VENUE=jupiter needs CHAIN=solana");
    if (cfg.solana.cluster !== "mainnet-beta") throw new Error("PERP_VENUE=jupiter needs SOLANA_CLUSTER=mainnet-beta: Jupiter Perps runs on mainnet only");
  }
  if (cfg.perp.simulateAs) {
    if (cfg.perp.venue !== "jupiter") throw new Error("PERP_SIMULATE_AS is for the Jupiter dry run: it needs PERP_VENUE=jupiter");
    if (!isSolanaAddress(cfg.perp.simulateAs)) throw new Error("PERP_SIMULATE_AS is not a Solana address");
    if (cfg.executionEnabled) throw new Error("PERP_SIMULATE_AS is for a dry run: it needs EXECUTION_ENABLED=0");
  }
  if (cfg.lp.venue === "orca") {
    // The LP wallet is a key the agent derives and holds: a funded wallet only the enclave can sign
    // for would break the custody rule, so this custody mode is for a local dev run only.
    if (cfg.attestation !== "dev") throw new Error("LP_VENUE=orca uses a local LP wallet (dev custody): it needs ATTESTATION=dev");
    if (cfg.chain !== "solana") throw new Error("LP_VENUE=orca needs CHAIN=solana");
    if (cfg.solana.cluster !== "mainnet-beta") throw new Error("LP_VENUE=orca needs SOLANA_CLUSTER=mainnet-beta: the Orca pools it allows are on mainnet");
  }
  if (cfg.lp.venue === "paper") {
    // Paper never signs or sends: any cluster, since it reads mainnet through LP_RPC_URL. It is a
    // dev tool all the same: positions are virtual and the card says so.
    if (cfg.attestation !== "dev") throw new Error("LP_VENUE=paper is a dev run: it needs ATTESTATION=dev");
    if (cfg.chain !== "solana") throw new Error("LP_VENUE=paper needs CHAIN=solana");
    if (!(cfg.lp.paperFundUsd > 0)) throw new Error("LP_PAPER_FUND_USD must be positive");
  }
  if (cfg.lp.engine === "model") {
    // The model only follows LP theses in development until an LP adapter clears its bars; it
    // never drives real funds. ENGINE=local already requires a loopback server.
    if (cfg.engine !== "local") throw new Error("LP_ENGINE=model runs on a local model only: it needs ENGINE=local");
    if (cfg.attestation !== "dev") throw new Error("LP_ENGINE=model is dev-only: it needs ATTESTATION=dev");
    if (cfg.lp.venue === "orca" && cfg.executionEnabled) throw new Error("LP_ENGINE=model never drives real funds: use LP_ENGINE=rules with LP_VENUE=orca and EXECUTION_ENABLED=1");
  }
  if (cfg.lp.simulateAs) {
    if (cfg.lp.venue !== "orca") throw new Error("LP_SIMULATE_AS is for the Orca dry run: it needs LP_VENUE=orca");
    if (!isSolanaAddress(cfg.lp.simulateAs)) throw new Error("LP_SIMULATE_AS is not a Solana address");
    if (cfg.executionEnabled) throw new Error("LP_SIMULATE_AS is for a dry run: it needs EXECUTION_ENABLED=0");
  }
  if (cfg.market === "testnet" && !isTestnetRpc(cfg.nearRpcUrl)) {
    throw new Error(`MARKET=testnet needs a testnet NEAR_RPC_URL (got "${cfg.nearRpcUrl}")`);
  }
  // Each chain has its own markets: a NEAR market would trade NEAR accounts under a Solana sign-in.
  if (cfg.chain === "solana" && (cfg.market === "live" || cfg.market === "testnet")) {
    throw new Error(`CHAIN=solana takes MARKET=solana, MARKET=shadepool or MARKET=mock (got the NEAR market MARKET=${cfg.market})`);
  }
  if (cfg.chain === "near" && (cfg.market === "solana" || cfg.market === "shadepool")) throw new Error(`MARKET=${cfg.market} needs CHAIN=solana`);
  if (cfg.solana.shadePool.perpKeeper && cfg.market !== "shadepool") throw new Error("PERP_KEEPER=1 needs MARKET=shadepool");
  if (cfg.market === "shadepool") {
    const sp = cfg.solana.shadePool;
    if (!sp.programId) throw new Error(`MARKET=shadepool needs SHADE_POOL_PROGRAM_ID on ${cfg.solana.cluster}`);
    for (const [name, v] of [["SHADE_POOL_PROGRAM_ID", sp.programId], ["SHADE_POOL_BASE_MINT", sp.baseMint], ["SHADE_POOL_QUOTE_MINT", sp.quoteMint], ...sp.pythAccounts.map((a) => ["SHADE_POOL_PYTH_ACCOUNTS", a] as const)]) {
      if (!isSolanaAddress(v)) throw new Error(`${name} is not a Solana address`);
    }
    if (sp.pythAccounts.length === 0) throw new Error("MARKET=shadepool needs SHADE_POOL_PYTH_ACCOUNTS");
    // shade_pool is deployed on devnet and localnet only; it has had no mainnet audit.
    if (cfg.solana.cluster === "mainnet-beta") throw new Error("MARKET=shadepool is devnet/localnet only until the pool is audited for mainnet");
  }
  if (cfg.market === "solana") {
    if (!cfg.solana.vaultProgramId) throw new Error(`MARKET=solana needs SOLANA_VAULT_PROGRAM_ID on ${cfg.solana.cluster}`);
    if (!isSolanaAddress(cfg.solana.vaultProgramId)) throw new Error("SOLANA_VAULT_PROGRAM_ID is not a Solana address");
    if (cfg.solana.usdcMint && cfg.solana.cluster !== "localnet") throw new Error("SOLANA_USDC_MINT is for localnet only; the real USDC mint is fixed per cluster");
    // Jupiter, the only swap venue, runs on mainnet only, so a real swap can't happen anywhere else.
    if (cfg.executionEnabled && cfg.solana.cluster !== "mainnet-beta") {
      throw new Error(`EXECUTION_ENABLED=1 needs SOLANA_CLUSTER=mainnet-beta: there is no swap venue on ${cfg.solana.cluster}`);
    }
    // Mainnet prices come from Pyth only. ETH's sponsored push account updates too rarely to pass
    // the 60 s freshness check, so ETH needs Hermes; without it every tick would hold.
    if (cfg.solana.cluster === "mainnet-beta" && !cfg.solana.pythApiKey && hermesNeedsKey(cfg.solana.hermesUrl)) {
      throw new Error("MARKET=solana on mainnet-beta needs PYTH_API_KEY (or a self-hosted PYTH_HERMES_URL): ETH's sponsored Pyth account updates too rarely to be fresh, so ETH comes from Hermes");
    }
  }
  cfg.nearRpcCheckUrls = rpcCheckUrls(env, cfg);
  return cfg;
}

/** Pyth's own hosts, which require an API key (Authorization: Bearer) since 2026-08-26. */
export function hermesNeedsKey(url: string): boolean {
  const host = new URL(url).hostname;
  return host.endsWith("pyth.network") || host.endsWith("dourolabs.app");
}
