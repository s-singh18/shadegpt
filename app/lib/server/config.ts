// Server configuration, read from the environment once, on first use (never at build time).
import { CHAINS, type Chain } from "@shade/shared";
import { getBase58Encoder } from "@solana/kit";
import { resolveSolanaCluster, resolveSolanaRpcUrl } from "../solanaEndpoint";

export interface ServerConfig {
  production: boolean;
  /**
   * Which wallets can sign in, and how their signatures are checked. Must match the agent's CHAIN.
   * Solana only: NEAR wallets were removed from the app on 2026-12-23 (the agent keeps a deprecated
   * NEAR backend, and session.ts stays chain-neutral so NEAR can come back).
   */
  chain: Chain;
  dbPath: string;
  /** Bearer token the agent presents on /api/internal/*. */
  internalToken: string;
  /** HMAC key for session cookies. */
  sessionSecret: string;
  secureCookies: boolean;
  nearRpcUrl: string;
  /** rpc: sign-in and approvals must use a key that is on the account. off: dev wallet only. */
  accountKeyCheck: "rpc" | "off";
  /** live: the agent trades each user's on-chain vault (MARKET=solana). mock: the agent's mock ledger. */
  deposits: "live" | "mock";
  /**
   * Posting fresh Pyth prices for /swap and /perps (POST /api/pyth/post). live: Hermes (PYTH_API_KEY) and a
   * server fee payer (PYTH_POSTER_SECRET), on devnet, or on localnet with PYTH_POSTER=live. mock: PYTH_POSTER=mock, nothing on chain.
   * off: the route answers 503 and swaps refresh from whatever Pyth account is freshest.
   */
  pyth: {
    mode: "live" | "mock" | "off";
    hermesUrl: string;
    apiKey: string | null;
    /** The fee payer's 64-byte secret key. Never logged. */
    posterSecret: Uint8Array | null;
    rpcUrl: string;
  };
}

/** A Solana secret key as base58 or a JSON byte array (solana-keygen's file format). */
export function parseSecretKey(raw: string | undefined): Uint8Array | null {
  const v = raw?.trim();
  if (!v) return null;
  let bytes: Uint8Array;
  try {
    bytes = v.startsWith("[") ? Uint8Array.from(JSON.parse(v) as number[]) : new Uint8Array(getBase58Encoder().encode(v));
  } catch {
    throw new Error("PYTH_POSTER_SECRET must be a base58 secret key or a JSON byte array");
  }
  if (bytes.length !== 64) throw new Error("PYTH_POSTER_SECRET must be a 64-byte Solana secret key");
  return bytes;
}

function readPyth(env: NodeJS.ProcessEnv): ServerConfig["pyth"] {
  const cluster = resolveSolanaCluster(env.NEXT_PUBLIC_SOLANA_CLUSTER);
  const rpcUrl = env.SOLANA_RPC_URL || resolveSolanaRpcUrl(env.NEXT_PUBLIC_SOLANA_RPC_URL, cluster);
  const hermesUrl = (env.PYTH_HERMES_URL || "https://hermes.pyth.network").replace(/\/$/, "");
  const apiKey = env.PYTH_API_KEY || null;
  if (env.PYTH_POSTER === "mock") return { mode: "mock", hermesUrl, apiKey: null, posterSecret: null, rpcUrl };
  const posterSecret = parseSecretKey(env.PYTH_POSTER_SECRET);
  // Mainnet feeds are sponsored by Pyth, and shade_pool isn't deployed there. A localnet has no receiver
  // unless it was loaded in, which PYTH_POSTER=live says (solana/pool/scripts/perps-localnet.sh with PYTH=1).
  // Pyth's own Hermes hosts refuse requests without a key since 2026-08-26; a self-hosted one may not.
  const host = new URL(hermesUrl).hostname;
  const keyOk = !!apiKey || !(host.endsWith("pyth.network") || host.endsWith("dourolabs.app"));
  const live = (cluster === "devnet" || (cluster === "localnet" && env.PYTH_POSTER === "live")) && !!posterSecret && keyOk && env.PYTH_POSTER !== "off";
  return { mode: live ? "live" : "off", hermesUrl, apiKey, posterSecret: live ? posterSecret : null, rpcUrl };
}

function readConfig(): ServerConfig {
  const production = process.env.NODE_ENV === "production";
  const env = process.env;
  const chain = (env.CHAIN ?? "solana").toLowerCase() as Chain;
  if (!CHAINS.includes(chain)) throw new Error(`CHAIN must be one of ${CHAINS.join(", ")} (got "${env.CHAIN}")`);
  if (chain === "near") throw new Error("CHAIN=near is no longer supported by the app: NEAR wallets were deprecated on 2026-12-23. Use CHAIN=solana.");
  const cfg: ServerConfig = {
    production,
    chain,
    // Outside the Next project root on purpose: SQLite's -wal/-shm files change on every
    // request, and the dev server watches everything under app/, so a db inside it makes the
    // page recompile and reload in a loop.
    dbPath: env.DB_PATH || "../.data/shade.sqlite",
    internalToken: env.INTERNAL_TOKEN || (production ? "" : "dev-internal-token"),
    sessionSecret: env.SESSION_SECRET || (production ? "" : "dev-session-secret-not-for-production"),
    secureCookies: production && env.INSECURE_COOKIES !== "1",
    nearRpcUrl: env.NEAR_RPC_URL || "https://rpc.mainnet.near.org",
    accountKeyCheck: env.ACCOUNT_KEY_CHECK === "off" ? "off" : env.ACCOUNT_KEY_CHECK === "rpc" ? "rpc" : production ? "rpc" : "off",
    deposits: env.DEPOSITS === "live" ? "live" : "mock",
    pyth: readPyth(env),
  };
  if (production && env.ALLOW_DEV !== "1") {
    if (!env.INTERNAL_TOKEN || env.INTERNAL_TOKEN.length < 32) throw new Error("INTERNAL_TOKEN (≥32 chars) is required in production");
    if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new Error("SESSION_SECRET (≥32 chars) is required in production");
  }
  return cfg;
}

const g = globalThis as unknown as { __shadeConfig?: ServerConfig };

export function getConfig(): ServerConfig {
  g.__shadeConfig ??= readConfig();
  return g.__shadeConfig;
}

/** Tests only. */
export function resetConfigForTests(): void {
  g.__shadeConfig = undefined;
}
