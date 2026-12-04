// Shade Agent entry point. Boot: config → keys (from the TEE) → attestation report → loop.
// The only listening port is a health check. All other traffic is outbound.
import http from "node:http";
import path from "node:path";
import type { AttestationReport } from "@shade/shared";
import { HttpAppClient } from "./appClient";
import { LiveExecutor, MockExecutor, type Executor } from "./adapters/execution";
import { LiveMarket, type Market, MockMarket } from "./adapters/market";
import { hasAccessKey } from "./adapters/near";
import { LiveSignals, MockSignals } from "./adapters/signals";
import { readConfig } from "./config";
import { buildReport } from "./enclave/attestation";
import { loadKeys } from "./enclave/keys";
import { MockModel, NearAiModel } from "./llm/nearai";
import { tick } from "./loop";

const log = (msg: string) => console.log(`[agent ${new Date().toISOString()}] ${msg}`);

async function main(): Promise<void> {
  const cfg = readConfig();
  const keys = await loadKeys(cfg);
  let report: AttestationReport = await buildReport(cfg, keys);
  log(`enclave ${report.mode} kid=${keys.kid} measurement=${report.measurementHash.slice(0, 16)}…`);
  log(`engine=${cfg.engine} market=${cfg.market} signals=${cfg.signals} execution=${cfg.executionEnabled ? "LIVE" : "off"}`);

  let market: Market;
  let executor: Executor;
  if (cfg.market === "mock") {
    const m = new MockMarket(path.join(cfg.dataDir, "mock-ledger.json"));
    market = m;
    executor = new MockExecutor(m);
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
    model: cfg.engine === "nearai" ? new NearAiModel(cfg) : new MockModel(cfg.mockLlm),
    signals: cfg.signals === "live" ? new LiveSignals() : new MockSignals(),
    now: Date.now,
    evalOverrideMs: cfg.evalOverrideMs,
    hasAccessKey: cfg.accountKeyCheck === "rpc" ? (a: string, k: string) => hasAccessKey(cfg.nearRpcUrl, a, k) : null,
    log,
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

main().catch((e) => {
  console.error(`[agent] fatal: ${(e as Error).message}`);
  process.exit(1);
});
