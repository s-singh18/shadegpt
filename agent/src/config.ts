// Agent configuration from the environment. Production refuses every dev/mock setting unless
// ALLOW_DEV=1, so a misconfigured deploy fails loudly rather than running unattested.
export interface AgentConfig {
  production: boolean;
  appUrl: string;
  internalToken: string;
  tickMs: number;
  tickJitterMs: number;
  evalOverrideMs: number | null;
  attestation: "dev" | "tee";
  dstackSocket: string;
  dataDir: string;
  rootKeyHex: string | null;
  engine: "mock" | "nearai";
  nearAi: { baseUrl: string; apiKey: string; model: string };
  mockLlm: "rule" | "hold" | "swap" | "garbage";
  market: "mock" | "live";
  oneClick: { baseUrl: string; jwt: string | null };
  nearRpcUrl: string;
  intentsContract: string;
  solverRelayUrl: string;
  signals: "mock" | "live";
  executionEnabled: boolean;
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

export function readConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const production = env.NODE_ENV === "production";
  const cfg: AgentConfig = {
    production,
    appUrl: (env.APP_INTERNAL_URL || "http://localhost:3000").replace(/\/$/, ""),
    internalToken: env.INTERNAL_TOKEN || (production ? "" : "dev-internal-token"),
    tickMs: num(env, "TICK_SECONDS", 60) * 1000,
    tickJitterMs: num(env, "TICK_JITTER_SECONDS", 10) * 1000,
    evalOverrideMs: env.EVAL_INTERVAL_OVERRIDE_SEC ? num(env, "EVAL_INTERVAL_OVERRIDE_SEC", 0) * 1000 : null,
    attestation: oneOf(env, "ATTESTATION", ["dev", "tee"] as const, "dev"),
    dstackSocket: env.DSTACK_SOCKET || "/var/run/dstack.sock",
    dataDir: env.AGENT_DATA_DIR || "./data",
    rootKeyHex: env.AGENT_ROOT_KEY || null,
    engine: oneOf(env, "ENGINE", ["mock", "nearai"] as const, "mock"),
    nearAi: {
      baseUrl: env.NEARAI_BASE_URL || "https://cloud-api.near.ai/v1",
      apiKey: env.NEARAI_API_KEY || "",
      model: env.NEARAI_MODEL || "deepseek-ai/DeepSeek-V3.1",
    },
    mockLlm: oneOf(env, "MOCK_LLM", ["rule", "hold", "swap", "garbage"] as const, "rule"),
    market: oneOf(env, "MARKET", ["mock", "live"] as const, "mock"),
    oneClick: { baseUrl: env.ONECLICK_BASE_URL || "https://1click.chaindefuser.com", jwt: env.ONECLICK_JWT || null },
    nearRpcUrl: env.NEAR_RPC_URL || "https://rpc.mainnet.near.org",
    intentsContract: env.INTENTS_CONTRACT || "intents.near",
    solverRelayUrl: env.SOLVER_RELAY_URL || "https://solver-relay-v2.chaindefuser.com/rpc",
    signals: oneOf(env, "SIGNALS", ["mock", "live"] as const, "mock"),
    executionEnabled: env.EXECUTION_ENABLED === "1",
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
    if (cfg.accountKeyCheck === "off") bad.push("ACCOUNT_KEY_CHECK=off");
    if (cfg.rootKeyHex) bad.push("AGENT_ROOT_KEY (keys must come from the TEE)");
    if (bad.length) throw new Error(`refusing dev settings in production: ${bad.join(", ")} (set ALLOW_DEV=1 to override)`);
  }
  if (!cfg.internalToken) throw new Error("INTERNAL_TOKEN is required");
  if (cfg.engine === "nearai" && !cfg.nearAi.apiKey) throw new Error("ENGINE=nearai needs NEARAI_API_KEY");
  if (cfg.executionEnabled && cfg.market !== "live") throw new Error("EXECUTION_ENABLED=1 needs MARKET=live");
  return cfg;
}
