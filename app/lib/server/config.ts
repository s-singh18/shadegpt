// Server configuration, read from the environment once, on first use (never at build time).
import { CHAINS, type Chain } from "@shade/shared";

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
