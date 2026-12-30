// Shade Agent entry point. Boot: config → keys (from the TEE) → attestation report → loop.
// The only listening port is a health check. All other traffic is outbound.
import http from "node:http";
import { watchDevParent } from "./devParent";
import type { AttestationReport } from "@shade/shared";
import { HttpAppClient } from "./appClient";
import { LiveSignals, MockSignals } from "./adapters/signals";
import { startPerpKeeper } from "./adapters/perpKeeper";
import { createChainBackend } from "./chains";
import { createChatResponder, httpChatTransport, startChatWorker } from "./chat";
import { WorkSnapshot, buildChatContext, snapshotContextSource } from "./chatContext";
import { readConfig } from "./config";
import { CreditMeter } from "./credits";
import { CreditStore, httpCreditTransport } from "./creditStore";
import { CreditsDesk, SWEEP_MS } from "./creditsDesk";
import { buildReport } from "./enclave/attestation";
import { loadKeys } from "./enclave/keys";
import { createDecisionModel } from "./llm/engine";
import { tick } from "./loop";

const log = (msg: string) => console.log(`[agent ${new Date().toISOString()}] ${msg}`);

async function main(): Promise<void> {
  const cfg = readConfig();
  const keys = await loadKeys(cfg);
  let report: AttestationReport = await buildReport(cfg, keys);
  log(`enclave ${report.mode} kid=${keys.kid} measurement=${report.measurementHash.slice(0, 16)}…`);
  if (cfg.engine === "phala" && cfg.production && cfg.phala.composeHashes.length === 0) {
    log("warning: PHALA_COMPOSE_HASHES is empty, so any attested Phala gateway compose is accepted");
  }
  log(`chain=${cfg.chain} engine=${cfg.engine} market=${cfg.market} signals=${cfg.signals} execution=${cfg.executionEnabled ? "LIVE" : "off"}`);

  const backend = createChainBackend(cfg, keys);
  log(`chain=${backend.describe}`);

  // Chat reads the user's strategies from the loop's own work fetch (chatContext.ts).
  const workSnapshot = new WorkSnapshot();
  const credits = cfg.credits ? new CreditMeter(cfg.credits) : null;
  const deposits = cfg.credits?.depositTiers ? (backend.deposits ?? null) : null;
  const freeOnly = cfg.credits?.depositTiers ? "this market can't check pool deposits" : `deposits earn nothing on ${cfg.solana.cluster}; AI_CREDITS_TEST_TIERS=1 to test`;
  log(`ai credits=${credits ? `on${deposits ? "" : ` (free tier only: ${freeOnly})`}` : "off"}`);
  const creditStore = credits ? new CreditStore(credits, keys.stateKey, httpCreditTransport(cfg), log) : null;
  creditStore?.start();
  const desk = new CreditsDesk(credits, deposits, (accountId, key) => buildChatContext(keys, workSnapshot.strategiesFor(accountId), accountId, key) !== null);
  const sweep = async () => {
    try {
      const r = await desk.sweep();
      if (r.checked) log(`credits: ${r.checked} deposits checked, ${r.changed} waiting for a new proof`);
    } catch {
      log("credits: deposits couldn't be checked; will retry");
    }
  };
  const sweepTimer = credits && deposits ? setInterval(() => void sweep(), SWEEP_MS) : null;
  const deps = {
    credits,
    keys,
    report: () => report,
    app: workSnapshot.wrap(new HttpAppClient(cfg)),
    chain: backend.chain,
    market: backend.market,
    executor: backend.executor,
    model: createDecisionModel(cfg),
    signals: cfg.signals === "live" ? new LiveSignals() : new MockSignals(),
    now: Date.now,
    evalOverrideMs: cfg.evalOverrideMs,
    concurrency: cfg.tickConcurrency,
    hasAccessKey: backend.hasAccessKey,
    testnetReceivers: backend.testnetReceivers,
    activator: backend.activator,
    withdrawer: backend.withdrawer,
    keeper: backend.keeper ?? null,
    lp: backend.lp ?? null,
    perp: backend.perp ?? null,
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

  // Agent chat: its own short poll, so a reply doesn't wait for the next trading tick.
  const responder = createChatResponder(cfg);
  log(`chat=${typeof responder === "string" ? "off (answers with an error)" : `near-ai e2ee ${cfg.nearAi.model}`}`);
  const stopChat = startChatWorker({ keys, responder, transport: httpChatTransport(cfg), context: snapshotContextSource(keys, workSnapshot, backend.market), credits, desk, log });

  // Liquidations can't wait for the next trading tick either.
  const stopPerpKeeper = backend.perpKeeper ? startPerpKeeper(backend.perpKeeper, log) : null;

  const shutdown = () => {
    stopping = true;
    stopPerpKeeper?.();
    stopChat();
    if (sweepTimer) clearInterval(sweepTimer);
    void creditStore?.stop();
    if (timer) clearTimeout(timer);
    server.close();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  watchDevParent(log, () => {
    shutdown();
    process.exit(0);
  });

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
