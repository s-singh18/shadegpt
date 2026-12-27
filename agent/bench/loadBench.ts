// Agent load benchmark: how many strategies one agent process can serve within a tick.
//
// Runs the agent's real `tick()` (sealed strategies in, decrypt, guardrails, autopilot execution,
// sealed state and receipts out) against mock adapters that wait the way the real ones do: the
// LLM, RPC balance and price reads, signals, quotes and execution each sleep a set latency. Only
// the model is a stand-in (it returns HOLD, or a small SWAP at --swap-rate), because the question
// is the loop's throughput, not decision quality.
//
// Time is scaled: every simulated latency sleeps `latency × scale` (default 0.05) so a run that
// stands for minutes of production time finishes in seconds. The tick's projected production time
// is the CPU it really used, plus its idle time scaled back up:
//     projected = cpu + idle × (requested sleep / actual sleep) / scale
// The middle factor corrects for timers overshooting short sleeps. CPU work (sealing, decrypting,
// hashing, JSON, guardrails) is measured at full cost, never scaled.
//
// Strategies arrive over the first evaluation interval (a ramp, like users signing up), so the
// measured ticks see a steady spread of due evaluations rather than everyone due at once.
//
// Modes:
//   worst — prices move 1.5% and the signals change every tick, so every due strategy calls the
//           model (no hold backoff, no free pre-check skip). The upper bound.
//   calm  — a static market: the loop's own backoff and pre-check skip apply. The lower bound.
// Real markets fall in between.
//
// Synthetic data only. No user data, nothing leaves the process.
import {
  type AgentDecision,
  type Asset,
  type Levers,
  type ResultsBatch,
  type SignalReading,
  type StrategyPayload,
  type WorkResponse,
  type WorkStrategy,
  HOLD_ON_INVALID,
  aad,
  defaultLevers,
  generateX25519,
  seal,
  toB64,
  withFrequencyLimits,
} from "@shade/shared";
import type { AppClient } from "../src/appClient";
import { type Executor, MockExecutor } from "../src/adapters/execution";
import { type Market, MockMarket } from "../src/adapters/market";
import type { Signals } from "../src/adapters/signals";
import { MockActivator } from "../src/adapters/tradingAccount";
import { MockWithdrawer } from "../src/adapters/withdraw";
import { readConfig } from "../src/config";
import { buildReport } from "../src/enclave/attestation";
import { keysFromRoot } from "../src/enclave/keys";
import { type DecisionModel, type LlmResult, blankAttestation } from "../src/llm/model";
import { type Deps, tick } from "../src/loop";
import { WorkCache } from "../src/workCache";

export type BenchMode = "worst" | "calm";

export interface BenchOptions {
  strategies: number;
  mode: BenchMode;
  /** Every strategy's evalIntervalMin. The ramp lasts this many ticks of tickSeconds. */
  intervalMin: number;
  /**
   * Measured ticks after the ramp. Default: one interval in worst mode, eight in calm mode, since
   * hold backoff only starts after HOLD_BACKOFF_AFTER holds in a row.
   */
  measureTicks?: number;
  /** Simulated time between ticks (TICK_SECONDS). */
  tickSeconds: number;
  /** Production latencies, in ms. */
  llmMs: number;
  rpcMs: number;
  signalsMs: number;
  execMs: number;
  /** Fraction of model calls that return a SWAP (the rest HOLD). */
  swapRate: number;
  /** Sleeps run at latency × scale. 0 = no sleeping (CPU only). */
  scale: number;
  seed?: number;
  /** Accounts evaluated at once (TICK_CONCURRENCY). Each bench strategy has its own account. Default 1. */
  concurrency?: number;
  /**
   * The loop as it was before 2026-12-26: one balance read per account and every sealed strategy
   * in every work fetch. For comparison with the batched reads and delta fetches. Default false.
   */
  legacy?: boolean;
  /** Called after each tick, for progress output. */
  onTick?: (t: TickMeasure) => void;
}

export interface TickMeasure {
  index: number;
  phase: "ramp" | "measure";
  strategies: number;
  wallMs: number;
  cpuMs: number;
  /** Projected production duration of this tick. */
  projectedMs: number;
  calls: Counts;
  evaluated: number;
  skipped: number;
  workBytes: number;
  resultsBytes: number;
}

export interface Counts {
  llm: number;
  balances: number;
  prices: number;
  quotes: number;
  signals: number;
  executions: number;
}

export interface BenchResult {
  options: Omit<BenchOptions, "onTick">;
  ticks: TickMeasure[];
  measured: {
    ticks: number;
    avgProjectedMs: number;
    p95ProjectedMs: number;
    maxProjectedMs: number;
    avgCpuMs: number;
    avgLlmCalls: number;
    /** Balance RPC calls per tick. */
    avgBalanceReads: number;
    avgWorkKb: number;
    avgResultsKb: number;
    /** Every measured tick finished within tickSeconds. */
    fits: boolean;
  };
  rssMb: number;
  heapMb: number;
}

const ASSETS_TRADED: Asset[] = ["SOL", "ETH", "NEAR"];
const START = Date.parse("2026-12-03T00:00:00Z");

/** Small deterministic PRNG, so two runs with one seed do the same work. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Scaled sleep with overshoot accounting. */
class Clock {
  requestedMs = 0;
  actualMs = 0;
  constructor(private readonly scale: number) {}
  async wait(ms: number): Promise<void> {
    const scaled = ms * this.scale;
    if (scaled <= 0) return;
    const t = performance.now();
    await new Promise((r) => setTimeout(r, scaled));
    this.requestedMs += scaled;
    this.actualMs += performance.now() - t;
  }
}

/**
 * Accounts per batched balance call: a Solana vault is 5 addresses (the vault and four token
 * accounts) and getMultipleAccounts takes 100.
 */
export const BENCH_ACCOUNTS_PER_CALL = 20;

class LatentMarket implements Market {
  readonly balanceSource = "mock" as const;
  balancesMany?: Market["balancesMany"];
  constructor(
    private readonly inner: MockMarket,
    private readonly clock: Clock,
    private readonly rpcMs: number,
    private readonly calls: Counts,
    batch: boolean,
  ) {
    // The calls go out in parallel, as SolanaVaultMarket sends them: one RPC latency in all.
    if (batch)
      this.balancesMany = async (ids) => {
        this.calls.balances += Math.ceil(ids.length / BENCH_ACCOUNTS_PER_CALL);
        await this.clock.wait(this.rpcMs);
        return this.inner.balancesMany(ids);
      };
  }
  async balances(accountId: string) {
    this.calls.balances++;
    await this.clock.wait(this.rpcMs);
    return this.inner.balances(accountId);
  }
  async prices() {
    this.calls.prices++;
    await this.clock.wait(this.rpcMs);
    return this.inner.prices();
  }
  async quote(req: Parameters<Market["quote"]>[0]) {
    this.calls.quotes++;
    await this.clock.wait(this.rpcMs);
    return this.inner.quote(req);
  }
}

class LatentExecutor implements Executor {
  constructor(
    private readonly inner: MockExecutor,
    private readonly clock: Clock,
    private readonly execMs: number,
    private readonly calls: Counts,
  ) {}
  async execute(...a: Parameters<Executor["execute"]>) {
    this.calls.executions++;
    await this.clock.wait(this.execMs);
    return this.inner.execute(...a);
  }
}

class LatentSignals implements Signals {
  tickIndex = 0;
  constructor(
    private readonly mode: BenchMode,
    private readonly clock: Clock,
    private readonly signalsMs: number,
    private readonly calls: Counts,
  ) {}
  async gather(): Promise<SignalReading[]> {
    this.calls.signals++;
    await this.clock.wait(this.signalsMs);
    // worst: a new reading every tick, so the free pre-check never sees "nothing moved".
    const index = this.mode === "worst" ? 30 + (this.tickIndex % 40) : 50;
    return [{ source: "fearGreed", ok: true, values: { index, change1d: 0, classification: "Neutral" } }];
  }
}

class StandInModel implements DecisionModel {
  constructor(
    private readonly clock: Clock,
    private readonly llmMs: number,
    private readonly swapRate: number,
    private readonly rand: () => number,
    private readonly calls: Counts,
  ) {}
  async decide(input: Parameters<DecisionModel["decide"]>[0]): Promise<LlmResult> {
    this.calls.llm++;
    // ±30% jitter around the configured latency.
    await this.clock.wait(this.llmMs * (0.7 + 0.6 * this.rand()));
    const attestation = blankAttestation("mock", "bench");
    const hold: AgentDecision = { ...HOLD_ON_INVALID, confidence: 0.6, reasoning: "Bench: hold." };
    if (this.rand() >= this.swapRate) return { decision: hold, attestation };
    const to = ASSETS_TRADED[Math.floor(this.rand() * ASSETS_TRADED.length)]!;
    if (!input.levers.allowedAssets.includes(to) || input.balances.USDC < 150) return { decision: hold, attestation };
    return {
      decision: {
        action: "SWAP", fromAsset: "USDC", toAsset: to, amountUsd: 20, confidence: 0.7,
        thesisConditionsMet: ["bench"], reasoning: "Bench: small buy.", memoryNote: null,
      },
      attestation,
    };
  }
}

/** The app's side of /api/internal: a revision per strategy, served in full or as a delta like agentWork. */
class BenchApp implements AppClient {
  strategies: WorkStrategy[] = [];
  private byId = new Map<string, WorkStrategy>();
  private pos = new Map<string, number>();
  private rev = 0;
  private readonly cache = new WorkCache();
  lastWorkBytes = 0;
  lastResultsBytes = 0;
  constructor(private readonly legacy: boolean) {}
  add(ws: WorkStrategy) {
    ws.rev = ++this.rev;
    this.pos.set(ws.id, this.strategies.length);
    this.strategies.push(ws);
    this.byId.set(ws.id, ws);
  }
  private serve = async (since: number | null): Promise<WorkResponse> => {
    const delta = since !== null && since <= this.rev;
    const w: WorkResponse = {
      strategies: delta ? this.strategies.filter((s) => s.rev! > since) : this.strategies,
      unchanged: delta ? this.strategies.filter((s) => s.rev! <= since).map((s) => ({ id: s.id, rev: s.rev! })) : [],
      cursor: this.rev,
      approvals: [], pendingApprovalStrategyIds: [], recoveryAuths: [], withdrawRequests: [], knownAccounts: [],
    };
    // What /api/internal would carry over the wire this tick.
    this.lastWorkBytes = JSON.stringify(w).length;
    return w;
  };
  async getWork(): Promise<WorkResponse> {
    return this.legacy ? this.serve(null) : this.cache.get(this.serve);
  }
  async postResults(b: ResultsBatch): Promise<void> {
    this.lastResultsBytes = JSON.stringify(b).length;
    // A copy with a new revision, as the app's row would be: the agent's cache keeps the old one.
    const update = (id: string, change: Partial<WorkStrategy>) => {
      const ws = this.byId.get(id);
      if (!ws) return;
      const next = { ...ws, ...change, rev: ++this.rev };
      this.byId.set(id, next);
      this.strategies[this.pos.get(id)!] = next;
    };
    for (const s of b.states) update(s.strategyId, { stateEnvelope: s.envelope });
    for (const s of b.strategyStatus) update(s.id, { status: s.status });
  }
}

const zeroCounts = (): Counts => ({ llm: 0, balances: 0, prices: 0, quotes: 0, signals: 0, executions: 0 });

function percentile(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}

export async function runLoadBench(o: BenchOptions): Promise<BenchResult> {
  const rand = mulberry32(o.seed ?? 1);
  const clock = new Clock(o.scale);
  const calls = zeroCounts();
  const cfg = readConfig({ NODE_ENV: "test" });
  const keys = keysFromRoot(new Uint8Array(32).map((_, i) => (i * 7 + (o.seed ?? 1)) & 0xff));
  const report = await buildReport(cfg, keys);
  const user = generateX25519();
  const app = new BenchApp(o.legacy ?? false);
  const mock = new MockMarket(null, { walk: false, startingUsdc: 2000, feeBps: 15 });
  const market = new LatentMarket(mock, clock, o.rpcMs, calls, !o.legacy);
  const signals = new LatentSignals(o.mode, clock, o.signalsMs, calls);
  let now = START;

  const levers: Levers = withFrequencyLimits({
    ...defaultLevers("aggressive"),
    autonomy: "autopilot",
    allowedAssets: ["USDC", ...ASSETS_TRADED],
    maxTradeUsd: 500,
    reserveFloorUsdc: 100,
    evalIntervalMin: o.intervalMin,
    takeProfitPct: undefined,
    stopLossPct: undefined,
    // Never auto-pause on holds: a paused strategy costs nothing and would flatter the result.
    pauseAfterConsecutiveHolds: 0,
    maxLifetimeTrades: 10_000,
  });

  const deps: Deps = {
    keys, report: () => report, app, market,
    executor: new LatentExecutor(new MockExecutor(mock), clock, o.execMs, calls),
    model: new StandInModel(clock, o.llmMs, o.swapRate, rand, calls),
    signals, now: () => now, evalOverrideMs: null, hasAccessKey: null, testnetReceivers: null, concurrency: o.concurrency ?? 1,
    activator: new MockActivator(), withdrawer: new MockWithdrawer(), log: () => {},
  };

  const rampTicks = Math.max(1, Math.round((o.intervalMin * 60) / o.tickSeconds));
  const measureTicks = o.measureTicks ?? (o.mode === "calm" ? 8 : 1) * rampTicks;
  const ticks: TickMeasure[] = [];

  for (let i = 0; i < rampTicks + measureTicks; i++) {
    // Users arrive during the ramp.
    if (i < rampTicks) {
      // An even spread: the same number of strategies come due in every tick slot of the interval.
      const target = Math.floor(((i + 1) * o.strategies) / rampTicks);
      while (app.strategies.length < target) {
        const n = app.strategies.length;
        const id = `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
        const accountId = `bench-${n}.near`;
        const payload: StrategyPayload = {
          v: 1, strategyId: id, accountId, name: `bench ${n}`,
          thesis: "Buy $20 of SOL, ETH or NEAR when Fear & Greed is below 35. Otherwise hold.",
          levers, receiptPubKey: toB64(user.publicKey), createdAt: now,
        };
        app.add({ id, accountId, status: "active", envelope: seal(keys.encPublic, aad.strategy(id, accountId), payload), stateEnvelope: null, memoryEnvelope: null });
      }
    }
    now += o.tickSeconds * 1000;
    signals.tickIndex = i;
    if (o.mode === "worst") {
      // A steady 1.5% climb: always a material move since any earlier evaluation, never a drawdown.
      const px = await mock.prices();
      for (const a of ASSETS_TRADED) mock.setPrice(a, px[a] * 1.015);
    }

    const before = { ...calls };
    const req0 = clock.requestedMs;
    const act0 = clock.actualMs;
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    const summary = await tick(deps);
    const wallMs = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    const cpuMs = Math.min(wallMs, (cpu.user + cpu.system) / 1000);
    const req = clock.requestedMs - req0;
    const act = clock.actualMs - act0;
    const idleMs = Math.max(0, wallMs - cpuMs);
    const projectedMs = o.scale > 0 ? cpuMs + (idleMs * (act > 0 ? req / act : 1)) / o.scale : cpuMs;
    const delta = Object.fromEntries(Object.entries(calls).map(([k, v]) => [k, v - before[k as keyof Counts]])) as unknown as Counts;
    const m: TickMeasure = {
      index: i, phase: i < rampTicks ? "ramp" : "measure", strategies: app.strategies.length,
      wallMs, cpuMs, projectedMs, calls: delta, evaluated: summary.evaluated, skipped: summary.skipped,
      workBytes: app.lastWorkBytes, resultsBytes: app.lastResultsBytes,
    };
    ticks.push(m);
    o.onTick?.(m);
  }

  const ms = ticks.filter((t) => t.phase === "measure");
  const avg = (f: (t: TickMeasure) => number) => ms.reduce((s, t) => s + f(t), 0) / Math.max(1, ms.length);
  const mem = process.memoryUsage();
  const { onTick: _drop, ...options } = o;
  return {
    options,
    ticks,
    measured: {
      ticks: ms.length,
      avgProjectedMs: avg((t) => t.projectedMs),
      p95ProjectedMs: percentile(ms.map((t) => t.projectedMs), 95),
      maxProjectedMs: Math.max(0, ...ms.map((t) => t.projectedMs)),
      avgCpuMs: avg((t) => t.cpuMs),
      avgLlmCalls: avg((t) => t.calls.llm),
      avgBalanceReads: avg((t) => t.calls.balances),
      avgWorkKb: avg((t) => t.workBytes) / 1024,
      avgResultsKb: avg((t) => t.resultsBytes) / 1024,
      fits: ms.every((t) => t.projectedMs <= o.tickSeconds * 1000),
    },
    rssMb: mem.rss / 2 ** 20,
    heapMb: mem.heapUsed / 2 ** 20,
  };
}
