// Shade Agent entry point. Boot: config → keys (from the TEE) → attestation report → loop.
// The only listening port is a health check. All other traffic is outbound.
import http from "node:http";
import path from "node:path";
import { type AttestationReport, testnetReceivers } from "@shade/shared";
import { HttpAppClient } from "./appClient";
import { LiveExecutor, MockExecutor, type Executor } from "./adapters/execution";
import { LiveMarket, type Market, MockMarket } from "./adapters/market";
import { RecoveryCheck, RefTestnetExecutor, RefTestnetMarket } from "./adapters/refTestnet";
import { TxSigner } from "./adapters/nearTx";
import { type Activator, MockActivator, TradingAccountActivator, tradingAccountResolver } from "./adapters/tradingAccount";
import { MockWithdrawer, TradingAccountWithdrawer, type Withdrawer } from "./adapters/withdraw";
import { hasAccessKey } from "./adapters/near";
import { LiveSignals, MockSignals } from "./adapters/signals";
import { readConfig } from "./config";
import { buildReport } from "./enclave/attestation";
import { loadKeys } from "./enclave/keys";
import { type DecisionModel, MockModel } from "./llm/model";
import { NearAiModel } from "./llm/nearai";
import { PhalaModel } from "./llm/phala";
import { tick } from "./loop";

function decisionModel(cfg: ReturnType<typeof readConfig>): DecisionModel {
  if (cfg.engine === "phala") return new PhalaModel(cfg);
  if (cfg.engine === "nearai") return new NearAiModel(cfg);
  return new MockModel(cfg.mockLlm);
}

const log = (msg: string) => console.log(`[agent ${new Date().toISOString()}] ${msg}`);

async function main(): Promise<void> {
  const cfg = readConfig();
  const keys = await loadKeys(cfg);
  let report: AttestationReport = await buildReport(cfg, keys);
  log(`enclave ${report.mode} kid=${keys.kid} measurement=${report.measurementHash.slice(0, 16)}…`);
  if (cfg.engine === "phala" && cfg.production && cfg.phala.composeHashes.length === 0) {
    log("warning: PHALA_COMPOSE_HASHES is empty, so any attested Phala gateway compose is accepted");
  }
  log(`engine=${cfg.engine} market=${cfg.market} signals=${cfg.signals} execution=${cfg.executionEnabled ? "LIVE" : "off"}`);

  let market: Market;
  let executor: Executor;
  let activator: Activator = new MockActivator();
  let withdrawer: Withdrawer = new MockWithdrawer();
  if (cfg.market === "mock") {
    const m = new MockMarket(path.join(cfg.dataDir, "mock-ledger.json"));
    market = m;
    executor = new MockExecutor(m);
  } else if (cfg.market === "testnet") {
    // NEAR Intents is not on testnet, so trade Rhea Finance directly, signing as each user's
    // funded trading account: the implicit account of the enclave's per-user trading key. One
    // signer for the executor and the activator, so the two never race on that key's nonce.
    const resolve = tradingAccountResolver((a) => keys.tradingKeyFor(a));
    const signer = new TxSigner(cfg.nearRpcUrl);
    const recovery = new RecoveryCheck(cfg);
    market = new RefTestnetMarket(cfg, resolve, recovery);
    executor = new RefTestnetExecutor(cfg, market, resolve, signer, recovery);
    activator = new TradingAccountActivator(cfg, resolve, signer);
    withdrawer = new TradingAccountWithdrawer(cfg, resolve, signer);
    log(`testnet: rhea=${cfg.refContract} pool=${cfg.refPoolId} rpc=${cfg.nearRpcUrl}`);
  } else {
    market = new LiveMarket(cfg);
    executor = new LiveExecutor(cfg, market);
  }

  const deps = {
    keys,
    report: () => report,
    app: new HttpAppClient(cfg),
    market,
    executor,
    model: decisionModel(cfg),
    signals: cfg.signals === "live" ? new LiveSignals() : new MockSignals(),
    now: Date.now,
    evalOverrideMs: cfg.evalOverrideMs,
    hasAccessKey: cfg.accountKeyCheck === "rpc" ? (a: string, k: string) => hasAccessKey(cfg.nearRpcUrl, a, k) : null,
    testnetReceivers: cfg.market === "testnet" ? testnetReceivers(cfg.refContract) : null,
    activator,
    withdrawer,
    log,
    outbox: { pending: null },
  };

  let lastTickAt: number | null = null;
  let lastError: string | null = null;
  let stopping = false;
  let timer: NodeJS.Timeout | null = null;

  const schedule = () => {
    if (stopping) return;
    const jitter = Math.floor(Math.random() * cfg.tickJitterMs);
    timer = setTimeout(run, cfg.tickMs + jitter);
  };
  const run = async () => {
    try {
      // TDX quotes are cheap to refresh; a fresh issuedAt shows the enclave is live.
      if (!lastTickAt || Date.now() - report.issuedAt > 10 * 60_000) report = await buildReport(cfg, keys);
      await tick(deps);
      lastTickAt = Date.now();
      lastError = null;
    } catch (e) {
      lastError = (e as Error).message;
      log(`tick failed: ${lastError}`); // messages carry no user data: they're from our own throws or HTTP status lines
    }
    schedule();
  };

  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(lastError ? 503 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: !lastError, lastTickAt, mode: report.mode }));
      return;
    }
    res.writeHead(404).end();
  });
  // Without this the listen error is an uncaught 'error' event, which kills the process
  // as silently as a bad config did.
  server.on("error", (e) => {
    fatal(`health port ${cfg.healthPort} unavailable: ${(e as Error).message}`);
  });
  server.listen(cfg.healthPort, () => log(`health on :${cfg.healthPort}`));

  const shutdown = () => {
    stopping = true;
    if (timer) clearTimeout(timer);
    server.close();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  void run();
}

/**
 * The agent dies before its first tick on any bad setting, and `tsx watch` keeps a
 * childless wrapper alive afterwards, so `pnpm dev` still looks healthy. A single line
 * scrolls past in parallel dev output; a banner does not.
 */
function fatal(message: string): never {
  const bar = "=".repeat(72);
  console.error(`\n${bar}\n[agent] FATAL: ${message}\n`);
  console.error("The agent did NOT start: no strategy will be evaluated and no proposal");
  console.error("will appear until this is fixed and `pnpm dev` is restarted.\n" + bar + "\n");
  process.exit(1);
}

main().catch((e) => fatal((e as Error).message));
