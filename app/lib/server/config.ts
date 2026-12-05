// Server configuration, read from the environment once, on first use (never at build time).
export interface ServerConfig {
  production: boolean;
  dbPath: string;
  /** Bearer token the agent presents on /api/internal/*. */
  internalToken: string;
  /** HMAC key for session cookies. */
  sessionSecret: string;
  secureCookies: boolean;
  nearRpcUrl: string;
  /** rpc: sign-in and approvals must use a key that is on the account. off: dev wallet only. */
  accountKeyCheck: "rpc" | "off";
  /** live: deposits get a real 1Click deposit address. mock: the agent's mock ledger is used. */
  deposits: "live" | "mock";
  oneClick: { baseUrl: string; jwt: string | null };
}

function readConfig(): ServerConfig {
  const production = process.env.NODE_ENV === "production";
  const env = process.env;
  const cfg: ServerConfig = {
    production,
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
    oneClick: { baseUrl: env.ONECLICK_BASE_URL || "https://1click.chaindefuser.com", jwt: env.ONECLICK_JWT || null },
  };
  if (production && env.ALLOW_DEV !== "1") {
    if (!env.INTERNAL_TOKEN || env.INTERNAL_TOKEN.length < 32) throw new Error("INTERNAL_TOKEN (≥32 chars) is required in production");
    if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new Error("SESSION_SECRET (≥32 chars) is required in production");
    if (cfg.accountKeyCheck === "off") throw new Error("ACCOUNT_KEY_CHECK=off is refused in production");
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
