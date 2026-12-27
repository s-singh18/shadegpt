// LP tick test: the agent's real `tick()` on an LP strategy, with MockLpVenue replaying held-out
// SOL/USDC candles (the last 30 days, from findings/research/lp-backtest/data/), one tick an hour, and
// LP_ENGINE=model's path driven by a local model. Each tick's correct action is computed in code by
// the tracer (lpTrace.ts) from the exact prompt input the loop built, so it follows the state the
// agent actually reached: the position it opened, the time out of range, the rebalances today.
//
// Six scenarios. Three are training shapes with numbers and wording no training row has (control).
// Three are shapes no training set has (held out): an "unless volatility is above X" exception, a
// range skewed to one side, and a gate on the 72 h ratio with a stop on the 6 h ratio.
// lpFinetune.test.ts checks that no training thesis comes near them.
//
// Reported: accuracy, false actions (an OPEN or REBALANCE where the gold is not that action),
// missed actions, invalid output, and guardrail refusals (blocked receipts).
//
//   pnpm --filter @shade/agent ft:lptick --name base --oracle        # the gold itself: must be 100%, 0 false
//   ENGINE=local LOCAL_BASE_URL=http://127.0.0.1:8090/v1 LOCAL_MODEL=default_model \
//     pnpm --filter @shade/agent ft:lptick --name lp-v1-800 [--only skewed,vol_exception]
//
// Public market data only; no user data.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  ExecutionReceipt,
  LP_POOLS,
  type LpConfig,
  type LpDecision,
  type LpPool,
  type ResultsBatch,
  type StrategyPayload,
  type WorkResponse,
  type WorkStrategy,
  aad,
  defaultLevers,
  generateX25519,
  open,
  seal,
  toB64,
} from "@shade/shared";
import type { AppClient } from "../../src/appClient";
import { MockExecutor } from "../../src/adapters/execution";
import { MockLpVenue, type LpPoolState } from "../../src/adapters/lpVenue";
import { MockUsdOracle } from "../../src/adapters/usdOracle";
import { MockMarket } from "../../src/adapters/market";
import { type PoolStats, type PoolStatsSource, statsFromCandles } from "../../src/adapters/poolStats";
import { MockSignals } from "../../src/adapters/signals";
import { MockActivator } from "../../src/adapters/tradingAccount";
import { MockWithdrawer } from "../../src/adapters/withdraw";
import { readConfig } from "../../src/config";
import { buildReport } from "../../src/enclave/attestation";
import { keysFromRoot } from "../../src/enclave/keys";
import { FnLpModel, LocalLpModel, type LpDecisionModel } from "../../src/llm/lpModel";
import type { LpPromptInput } from "../../src/llm/lpPrompt";
import type { DecisionModel } from "../../src/llm/model";
import { tick } from "../../src/loop";
import { HOLDOUT_FROM, type PoolSeries, loadPool } from "./lpStates";
import { type LpSpec, traceLp } from "./lpTrace";

const ACCOUNT = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const POOL: LpPool = LP_POOLS[0]!;
const MOCK_IMPACT_BPS = 1;

export type TickGroup = "control" | "held_out";

export interface LpTickScenario {
  name: string;
  group: TickGroup;
  thesis: string;
  spec: LpSpec;
  /**
   * The first tick (UTC, on the hour, inside the held-out 30 days) and how many hourly ticks. Chosen
   * where the gate opens or closes, so the window has actions, not only holds (a test, not training).
   */
  start: string;
  ticks: number;
}

/** Thesis wording and numbers no training row has; the held-out shapes have no training spec either. */
export const LP_TICK_SCENARIOS: LpTickScenario[] = [
  {
    name: "gate_fixed",
    group: "control",
    thesis: "Provide SOL/USDC liquidity while the 24 h fees-to-LVR ratio holds at 1.05 or more, ±4% around the price. Close under 0.85. Recentre after 90 minutes out of range.",
    spec: { enter: 1.05, lookbackH: 24, leave: 0.85, width: { k: "fixed", pct: 4 }, waitMin: 90 },
    start: "2026-11-29T05:00:00Z",
    ticks: 12,
  },
  {
    name: "sigma_range",
    group: "control",
    thesis: "Open when 24 h fees/LVR is 1.0 or above, with each side of the range 2.2 × daily volatility (floor 2%). Exit below 0.8. Recentre after 45 minutes outside the range.",
    spec: { enter: 1, lookbackH: 24, leave: 0.8, width: { k: "sigma", mult: 2.2, minPct: 2 }, waitMin: 45 },
    start: "2026-12-12T15:00:00Z",
    ticks: 12,
  },
  {
    name: "cap_il",
    group: "control",
    thesis: "Provide when 6 h fees/LVR reaches 1.35, range ±3%. Close if the estimated arbitrage loss beats the fees earned. Rebalance after 20 minutes out of range, at most 2 opens or rebalances a day.",
    spec: { enter: 1.35, lookbackH: 6, leave: null, width: { k: "fixed", pct: 3 }, waitMin: 20, maxPerDay: 2, ilExit: true },
    start: "2026-12-19T09:00:00Z",
    ticks: 12,
  },
  {
    name: "vol_exception",
    group: "held_out",
    thesis: "Provide when 24 h fees/LVR is at least 1.0, unless daily volatility is above 3%. Range ±5%. Close below 0.8. Recentre after 1 hour out of range.",
    spec: { enter: 1, lookbackH: 24, leave: 0.8, width: { k: "fixed", pct: 5 }, waitMin: 60, volMaxPct: 3 },
    start: "2026-11-30T19:00:00Z",
    ticks: 12,
  },
  {
    name: "skewed",
    group: "held_out",
    thesis: "Open when 24 h fees/LVR is 1.0 or more, with the range 2% below and 6% above the price. Close below 0.8. Recentre after 30 minutes out of range.",
    spec: { enter: 1, lookbackH: 24, leave: 0.8, width: { k: "skew", below: 2, above: 6 }, waitMin: 30 },
    start: "2026-12-12T15:00:00Z",
    ticks: 12,
  },
  {
    name: "gate72_stop6",
    group: "held_out",
    thesis: "Enter when the 72 h fees/LVR is 1.0 or above, but leave as soon as the 6 h fees/LVR drops below 0.6. Range ±6%. Recentre after 2 hours out of range.",
    spec: { enter: 1, lookbackH: 72, leave: 0.6, leaveLookbackH: 6, width: { k: "fixed", pct: 6 }, waitMin: 120 },
    start: "2026-12-02T19:00:00Z",
    ticks: 15,
  },
];

export function tickConfig(spec: LpSpec): LpConfig {
  return {
    venue: "orca",
    pool: POOL.address,
    mode: "run",
    maxPositionUsd: 50,
    rangeWidthPct: 5,
    minRangeWidthPct: 1.5,
    gateEnter: spec.enter,
    // A stop on another lookback is the thesis's; the guardrail's leave level reads the gate's lookback.
    gateLeave: spec.leaveLookbackH ? 0 : (spec.leave ?? 0),
    gateLookbackH: spec.lookbackH,
    recentreWaitMin: spec.waitMin ?? 0,
    maxRebalancesPerDay: (spec.maxPerDay ?? 6) + 2,
    maxSwapSlippageBps: 50,
  };
}

// ---- the replay ---------------------------------------------------------------------------------

class FakeApp implements AppClient {
  strategies: WorkStrategy[] = [];
  batches: ResultsBatch[] = [];
  async getWork(): Promise<WorkResponse> {
    return { strategies: this.strategies, approvals: [], pendingApprovalStrategyIds: [], recoveryAuths: [], withdrawRequests: [], knownAccounts: [] };
  }
  async postResults(b: ResultsBatch): Promise<void> {
    this.batches.push(b);
    for (const s of b.states) {
      const ws = this.strategies.find((x) => x.id === s.strategyId);
      if (ws) ws.stateEnvelope = s.envelope;
    }
    for (const s of b.strategyStatus) {
      const ws = this.strategies.find((x) => x.id === s.id);
      if (ws) ws.status = s.status;
    }
  }
}

/** Pool stats from the replayed candles up to the clock, as GeckoPoolStats would have read them. */
class ReplayStats implements PoolStatsSource {
  constructor(
    private readonly s: PoolSeries,
    private readonly clockIndex: () => number,
  ) {}
  async stats(_pool: LpPool, state: LpPoolState, lookbackH: number): Promise<PoolStats | null> {
    const i = this.clockIndex();
    const ts = this.s.bars[i]![0]!;
    let a = i;
    while (a > 0 && this.s.bars[a - 1]![0]! > ts - 72 * 3600 - 300) a--;
    return statsFromCandles(this.s.bars.slice(a, i + 1), { ...state, activeLiquidity: this.s.L[i]! }, lookbackH);
  }
}

/** Keeps each call's prompt input and answer, so the gold is computed from what the loop built. */
export class Recording implements LpDecisionModel {
  last: { input: LpPromptInput; decision: LpDecision | null; ms: number } | null = null;
  constructor(private readonly inner: LpDecisionModel) {}
  async decide(input: LpPromptInput) {
    const t = Date.now();
    // A copy: the evaluator updates the LP state in place after the call, and the gold must read
    // exactly what the model was shown.
    const seen = structuredClone(input);
    const r = await this.inner.decide(input).catch(() => ({ decision: null, modelId: "error" }));
    this.last = { input: seen, decision: r.decision, ms: Date.now() - t };
    return r;
  }
}

const noSwapModel: DecisionModel = {
  decide: async () => {
    throw new Error("the swap model must never run for an LP strategy");
  },
};

export interface TickRow {
  scenario: string;
  group: TickGroup;
  tick: number;
  ts: string;
  price: number;
  want: string;
  got: string;
  correct: boolean;
  falseAction: boolean;
  missedAction: boolean;
  status: string;
  ms: number | null;
  reasoning: string | null;
  note: string | null;
}

const brief = (d: Pick<LpDecision, "action" | "rangeLowerPct" | "rangeUpperPct"> | null) =>
  !d ? "invalid" : d.action === "OPEN" || d.action === "REBALANCE" ? `${d.action} -${d.rangeLowerPct}%/+${d.rangeUpperPct}%` : d.action;
const near = (a: number | null, b: number | null) => a !== null && b !== null && Math.abs(a - b) <= 0.1 * b;

export async function runTickScenario(s: LpTickScenario, series: PoolSeries, model: Recording): Promise<TickRow[]> {
  const cfg = readConfig({ NODE_ENV: "test" });
  const keys = keysFromRoot(crypto.getRandomValues(new Uint8Array(32)));
  const report = await buildReport(cfg, keys);
  const user = generateX25519();
  const app = new FakeApp();
  const t0 = Date.parse(s.start) / 1000;
  if (t0 < HOLDOUT_FROM) throw new Error(`${s.name}: starts before the held-out days`);
  let idx = series.bars.findIndex((b) => b[0]! >= t0);
  if (idx < 0 || idx + s.ticks * 12 >= series.bars.length) throw new Error(`${s.name}: the cache does not cover ${s.start} + ${s.ticks} h`);
  let clock = series.bars[idx]![0]! * 1000;
  const venue = new MockLpVenue({ price: series.bars[idx]![4]!, activeLiquidity: series.L[idx]!, impactBps: MOCK_IMPACT_BPS, now: () => clock });
  const market = new MockMarket(null, { walk: false, startingUsdc: 0, feeBps: 15 });
  const stats = new ReplayStats(series, () => idx);
  const wallet = keys.solanaLpWalletFor(ACCOUNT).publicKey;
  const P0 = series.bars[idx]![4]!;
  venue.fund(wallet, { a: 24 / P0 + 0.03, b: 24, sol: 24 / P0 + 0.03 });

  const id = crypto.randomUUID();
  const payload: StrategyPayload = {
    v: 1,
    strategyId: id,
    accountId: ACCOUNT,
    name: s.name,
    thesis: s.thesis,
    templateId: "lp-manager",
    levers: { ...defaultLevers("balanced"), autonomy: "autopilot", maxLifetimeTrades: 1000, evalIntervalMin: 5 },
    lp: tickConfig(s.spec),
    receiptPubKey: toB64(user.publicKey),
    createdAt: clock,
  };
  app.strategies.push({ id, accountId: ACCOUNT, status: "active", envelope: seal(keys.encPublic, aad.strategy(id, ACCOUNT), payload), stateEnvelope: null, memoryEnvelope: null });
  const deps = {
    chain: "solana" as const,
    keys,
    report: () => report,
    app,
    market,
    executor: new MockExecutor(market),
    testnetReceivers: null,
    activator: new MockActivator(),
    withdrawer: new MockWithdrawer(),
    model: noSwapModel,
    signals: new MockSignals(() => clock),
    now: () => clock,
    evalOverrideMs: 0,
    hasAccessKey: null,
    log: () => {},
    // The oracle follows the replayed pool price: the replay is about decisions, not divergence.
    lp: { venue, stats, localWallet: true, model, oracle: new MockUsdOracle(async () => ({ SOL: (await venue.pool(POOL)).price })) },
  };

  const rows: TickRow[] = [];
  for (let t = 0; t < s.ticks; t++) {
    if (t > 0) {
      // An hour passes: its volume trades through the pool at the bars' prices.
      for (let k = 1; k <= 12; k++) {
        const b = series.bars[idx + k]!;
        venue.setPrice(POOL, b[4]!);
        venue.trade(POOL, b[5]!);
      }
      idx += 12;
    }
    const bar = series.bars[idx]!;
    clock = bar[0]! * 1000;
    venue.setPrice(POOL, bar[4]!);
    market.setPrice("SOL", bar[4]!);
    model.last = null;
    const before = app.batches.length;
    await tick(deps);
    const batch = app.batches.length > before ? app.batches.at(-1)! : null;
    const receipt = batch?.receipts.map((r) => open(user.secretKey, r.envelope, aad.receipt(r.id), ExecutionReceipt)).find((r) => r.strategyId === id) ?? null;
    const call = model.last as Recording["last"];
    if (!call) {
      rows.push({ scenario: s.name, group: s.group, tick: t, ts: new Date(clock).toISOString(), price: bar[4]!, want: "-", got: "not called", correct: false, falseAction: false, missedAction: false, status: receipt?.status ?? "none", ms: null, reasoning: null, note: receipt?.note ?? null });
      continue;
    }
    const gold = traceLp(s.spec, call.input, { swapImpactBps: MOCK_IMPACT_BPS }).gold;
    const got = call.decision;
    const opens = got !== null && (got.action === "OPEN" || got.action === "REBALANCE");
    const correct = got !== null && got.action === gold.action && (!opens || (near(got.rangeLowerPct, gold.rangeLowerPct) && near(got.rangeUpperPct, gold.rangeUpperPct)));
    rows.push({
      scenario: s.name,
      group: s.group,
      tick: t,
      ts: new Date(clock).toISOString(),
      price: bar[4]!,
      want: brief(gold),
      got: brief(got),
      correct,
      falseAction: opens && got!.action !== gold.action,
      missedAction: gold.action !== "HOLD" && got?.action === "HOLD",
      status: receipt?.status ?? "hold (no receipt)",
      ms: call.ms,
      reasoning: got?.reasoning ?? null,
      note: receipt?.note ?? null,
    });
  }
  return rows;
}

export function tickSummary(label: string, rows: TickRow[]): string {
  const n = rows.length;
  const ok = rows.filter((r) => r.correct).length;
  return `${label}: ${ok}/${n} correct (${Math.round((1000 * ok) / Math.max(1, n)) / 10}%), false actions ${rows.filter((r) => r.falseAction).length}, missed actions ${rows.filter((r) => r.missedAction).length}, invalid ${rows.filter((r) => r.got === "invalid").length}, not called ${rows.filter((r) => r.got === "not called").length}, blocked ${rows.filter((r) => r.status === "blocked").length}`;
}

async function main() {
  const { values: args } = parseArgs({ options: { name: { type: "string" }, only: { type: "string" }, oracle: { type: "boolean", default: false } } });
  if (!args.name) throw new Error("--name is required (labels the run file)");
  const series = loadPool("SOL-USDC");
  if (!series) throw new Error("no SOL-USDC candles cached: run findings/research/lp-backtest/fetch_all.py first");
  let inner: LpDecisionModel;
  if (args.oracle) {
    // The gold itself, from the same input: proves the replay, the loop and the scoring agree.
    const byThesis = new Map(LP_TICK_SCENARIOS.map((s) => [s.thesis, s.spec]));
    inner = new FnLpModel((input) => traceLp(byThesis.get(input.thesis)!, input, { swapImpactBps: MOCK_IMPACT_BPS }).gold, "oracle");
  } else {
    const cfg = readConfig(process.env);
    if (cfg.engine !== "local") throw new Error("set ENGINE=local (and LOCAL_BASE_URL / LOCAL_MODEL), or pass --oracle");
    inner = new LocalLpModel(cfg);
  }
  const model = new Recording(inner);
  const only = args.only?.split(",");
  const all: TickRow[] = [];
  for (const s of LP_TICK_SCENARIOS.filter((x) => !only || only.includes(x.name))) {
    const rows = await runTickScenario(s, series, model);
    all.push(...rows);
    console.log(`\n${s.name} (${s.group}): ${rows.filter((r) => r.correct).length}/${rows.length}  —  ${s.thesis}`);
    for (const r of rows) console.log(`  ${r.correct ? "✓" : "✗"} t${r.tick} ${r.ts.slice(5, 16)} px=${r.price.toFixed(2)}  want ${r.want.padEnd(24)} got ${r.got.padEnd(24)} ${r.status}`);
  }
  console.log("");
  console.log(tickSummary(args.name, all));
  console.log(tickSummary("  group control (training shapes, new wording)", all.filter((r) => r.group === "control")));
  console.log(tickSummary("  group held_out (shapes no training set has)", all.filter((r) => r.group === "held_out")));
  const dir = path.join(import.meta.dirname, "..", "runs");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `lptick-${args.name}.jsonl`);
  writeFileSync(file, all.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log(`wrote ${path.relative(process.cwd(), file)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) await main();
