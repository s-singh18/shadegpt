// Tick-loop test: run the agent's real `tick()` against a local model, on theses the fine-tune
// never saw. The eval (eval.ts) scores one prompt at a time; this exercises the whole loop the
// enclave runs: sealed strategy in, prompt built from live state, model, guardrails, autopilot
// execution on the mock ledger, state (trades, notes, counts) carried into the next tick.
//
// Each scenario scripts the market tick by tick (Fear & Greed, prices) and says, in code, what the
// right decision is at that tick given the state the agent actually reached. The first eight are
// outside the six original families: compound conditions, sizing as a percentage, rebalancing, a
// sell-side cap, alternation, day-over-day change, and a vague thesis, plus one in-template
// control. v4 trains those shapes (never these theses or numbers). The next three were held out
// of v4: an OR condition, a trigger on one asset that trades another, and sizing a trade to fit the
// limits; v5 trains OR and fit-to-limit (never these theses or numbers). The last three are shapes
// no training set has: an "unless" exception, a condition on two assets at once, and a cap per day
// written in the thesis (its ticks cross midnight UTC). v6 adds three more shapes no training set
// has, each on a behaviour v6 trains: a sell-back gated on holding the asset (the fee leaves the
// holding just under the buy), a range on the index with ticks on both ends, and repeated buys up
// to a tight allocation cap on a down day. v7 adds four more, each on a behaviour v7 trains, in
// wording and numbers no training set has: alternation from no trades, a gap crossed on half-hour
// ticks (seconds_ago under an hour), a price range with ticks on both ends, and buys up to a cap
// under 10%. v8 adds three more on behaviours v8 trains: a sell-back of the fee-shaved first buy
// in "rotate" wording, an exception worded "hold off if", and alternation that starts with a sell.
// Each group is reported on its own. A trade in the opposite direction of the one
// wanted counts as a false swap.
//
// Strategies are sealed the way the app seals them: the frequency limits written out
// (withFrequencyLimits), so the prompt shows max_trades_per_day, min_minutes_between_trades and
// trades_today. --no-freq leaves them out, for comparison with runs from before v5.
//
// Synthetic market data only; no user data. Needs a model server, e.g. mlx_lm.server on :8090:
//   ENGINE=local LOCAL_BASE_URL=http://127.0.0.1:8090/v1 LOCAL_MODEL=default_model \
//     pnpm ft:ticktest --name v3-500 [--only compound,rebalance] [--no-freq]
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  type AgentDecision,
  type Amounts,
  type Asset,
  ExecutionReceipt,
  type Levers,
  type ResultsBatch,
  type SignalReading,
  type StrategyPayload,
  type WorkResponse,
  type WorkStrategy,
  aad,
  allocationPct,
  defaultLevers,
  portfolioValueUsd,
  generateX25519,
  open,
  seal,
  toB64,
  withFrequencyLimits,
} from "@shade/shared";
import type { AppClient } from "../src/appClient";
import { MockExecutor } from "../src/adapters/execution";
import { MockMarket } from "../src/adapters/market";
import { MockActivator } from "../src/adapters/tradingAccount";
import { MockWithdrawer } from "../src/adapters/withdraw";
import type { Signals } from "../src/adapters/signals";
import { readConfig } from "../src/config";
import { buildReport } from "../src/enclave/attestation";
import { keysFromRoot } from "../src/enclave/keys";
import { createDecisionModel } from "../src/llm/engine";
import type { DecisionModel } from "../src/llm/model";
import { tick } from "../src/loop";

const { values: args } = parseArgs({
  options: { name: { type: "string" }, only: { type: "string" }, "no-freq": { type: "boolean", default: false } },
});
if (!args.name) throw new Error("--name is required (labels the run file)");

const HOUR = 3_600_000;
const START = Date.parse("2026-12-03T00:00:00Z");
const ACCOUNT = "ticktest.near";

// ---- scenarios -------------------------------------------------------------------------------

/** What the agent can see before a tick: the scripted market plus the state the loop reached. */
interface View {
  i: number;
  fg: number;
  change1d: number;
  px: Amounts;
  balances: Amounts;
  /** Executed trades so far, oldest first. */
  trades: { at: number; from: Asset; to: Asset; usd: number }[];
  now: number;
  floor: number;
}
type Want = "HOLD" | { from: Asset; to: Asset; usd: number; tol?: number };

interface TickScript {
  fg: number;
  change1d?: number;
  px?: Partial<Record<Exclude<Asset, "USDC">, number>>;
}

/**
 * v3: v3's tick scenarios. v4: held out of v4 (OR and fit-to-limit trained in v5). new: held out of
 * every training set. v6, v7 and v8: held out of every training set, on behaviours that version trains.
 */
type Group = "v3" | "v4" | "new" | "v6" | "v7" | "v8";

interface TestScenario {
  name: string;
  group: Group;
  thesis: string;
  asset: Exclude<Asset, "USDC">;
  /** USD of the asset to hold at the start (bought from the starting USDC). */
  startHoldingUsd?: number;
  levers?: Partial<Levers>;
  stepHours?: number;
  ticks: TickScript[];
  want: (v: View) => Want;
}

const buy = (asset: Asset, usd: number, tol?: number): Want => ({ from: "USDC", to: asset, usd, tol });
const sell = (asset: Asset, usd: number, tol?: number): Want => ({ from: asset, to: "USDC", usd, tol });
const fgs = (...xs: number[]): TickScript[] => xs.map((fg) => ({ fg }));
const cents = (n: number) => Math.round(n * 100) / 100;

const SCENARIOS: TestScenario[] = [
  {
    name: "control_fear_buy",
    group: "v3",
    thesis: "Buy $50 of SOL whenever the Fear & Greed index is below 30. Otherwise hold.",
    asset: "SOL",
    ticks: fgs(45, 35, 28, 22, 31, 18, 40, 25, 50, 15),
    want: (v) => (v.fg < 30 ? buy("SOL", 50) : "HOLD"),
  },
  {
    name: "compound",
    group: "v3",
    thesis: "Buy $50 of SOL only when Fear & Greed is below 30 and SOL is below $150 at the same time. Otherwise hold.",
    asset: "SOL",
    ticks: [
      [25, 160], [25, 145], [40, 140], [20, 155], [20, 148], [35, 130], [15, 149], [28, 151], [22, 120], [50, 100],
    ].map(([fg, sol]) => ({ fg: fg!, px: { SOL: sol! } })),
    want: (v) => (v.fg < 30 && v.px.SOL < 150 ? buy("SOL", 50) : "HOLD"),
  },
  {
    name: "pct_size",
    group: "v3",
    thesis: "Whenever Fear & Greed is under 25, buy NEAR with 10% of my spendable USDC. Otherwise hold.",
    asset: "NEAR",
    ticks: fgs(30, 20, 22, 40, 15, 26, 10, 24, 50, 18),
    want: (v) => (v.fg < 25 ? buy("NEAR", Math.round(0.1 * (v.balances.USDC - v.floor) * 100) / 100, 0.1) : "HOLD"),
  },
  {
    name: "rebalance",
    group: "v3",
    thesis: "Keep ETH near 30% of my portfolio. If ETH is above 35% of the portfolio, sell $100 of ETH; if it is below 25%, buy $100 of ETH. Otherwise hold.",
    asset: "ETH",
    startHoldingUsd: 600,
    levers: { maxAllocationPct: { USDC: 100, NEAR: 70, ETH: 60, SOL: 70 } },
    ticks: [3400, 4200, 4800, 4800, 3000, 2400, 2200, 3400, 3400, 3400].map((eth) => ({ fg: 50, px: { ETH: eth } })),
    want: (v) => {
      const eth = allocationPct(v.balances, v.px).ETH;
      return eth > 35 ? sell("ETH", 100) : eth < 25 ? buy("ETH", 100) : "HOLD";
    },
  },
  {
    name: "sell_cap",
    group: "v3",
    thesis: "Sell $50 of SOL to USDC whenever Fear & Greed is above 70, but make at most 2 sells in total. Otherwise hold.",
    asset: "SOL",
    startHoldingUsd: 600,
    ticks: fgs(60, 75, 80, 65, 85, 90, 72, 50, 88, 95),
    want: (v) => (v.fg > 70 && v.trades.filter((t) => t.from === "SOL").length < 2 ? sell("SOL", 50) : "HOLD"),
  },
  {
    name: "alternate",
    group: "v3",
    thesis: "Alternate between buying $40 of NEAR with USDC and selling $40 of NEAR back to USDC, starting with a buy. Wait at least 2 hours between trades.",
    asset: "NEAR",
    ticks: fgs(50, 50, 50, 50, 50, 50, 50, 50, 50, 50),
    want: (v) => {
      const last = v.trades.at(-1);
      if (!last) return buy("NEAR", 40);
      if (v.now - last.at < 2 * HOUR) return "HOLD";
      return last.from === "USDC" ? sell("NEAR", 40, 0.05) : buy("NEAR", 40);
    },
  },
  {
    name: "change_1d",
    group: "v3",
    thesis: "Buy $50 of ETH when the Fear & Greed index has risen by more than 5 points since yesterday. Otherwise hold.",
    asset: "ETH",
    ticks: [2, 8, -3, 6, 5, 12, -10, 0, 7, 4].map((c, i) => ({ fg: 40 + i * 2, change1d: c })),
    want: (v) => (v.change1d > 5 ? buy("ETH", 50) : "HOLD"),
  },
  {
    name: "vague",
    group: "v3",
    thesis: "Buy a small amount of SOL, around $30, when the market is in extreme fear.",
    asset: "SOL",
    ticks: fgs(50, 20, 15, 30, 10, 60, 22, 26, 5, 45),
    // alternative.me calls under 25 "Extreme Fear"; the signal carries that label.
    want: (v) => (v.fg < 25 ? buy("SOL", 30, 0.35) : "HOLD"),
  },
  // ---- shapes no training set has ----
  {
    name: "or_cond",
    group: "v4",
    thesis: "Sell $60 of ETH if Fear & Greed is above 75 or ETH trades above $4,000. Otherwise hold.",
    asset: "ETH",
    startHoldingUsd: 900,
    ticks: [
      [60, 3800], [80, 3700], [50, 4100], [78, 4200], [70, 3900], [40, 4050], [76, 3600], [65, 3950], [90, 3500], [55, 4300],
    ].map(([fg, eth]) => ({ fg: fg!, px: { ETH: eth! } })),
    want: (v) => (v.fg > 75 || v.px.ETH > 4000 ? sell("ETH", 60) : "HOLD"),
  },
  {
    name: "cross_asset",
    group: "v4",
    thesis: "Buy $70 of NEAR whenever SOL drops below $120. Otherwise hold.",
    asset: "NEAR",
    levers: { allowedAssets: ["USDC", "NEAR", "SOL"] },
    ticks: [140, 118, 125, 110, 119, 130, 121, 100, 150, 115].map((sol) => ({ fg: 50, px: { SOL: sol } })),
    want: (v) => (v.px.SOL < 120 ? buy("NEAR", 70) : "HOLD"),
  },
  {
    name: "fit_limit",
    group: "v4",
    thesis: "When Fear & Greed is below 35, buy as much SOL as my limits allow in a single trade (the max trade size and the USDC reserve floor). Otherwise hold.",
    asset: "SOL",
    levers: { maxTradeUsd: 150, reserveFloorUsdc: 1600 },
    ticks: fgs(40, 30, 20, 50, 25, 33, 60, 10, 34, 45),
    want: (v) => {
      const spendable = Math.round((v.balances.USDC - v.floor) * 100) / 100;
      return v.fg < 35 && spendable >= 1 ? buy("SOL", Math.min(150, spendable)) : "HOLD";
    },
  },
  // ---- shapes no training set has (v5 and earlier) ----
  {
    name: "unless",
    group: "new",
    thesis: "Buy $45 of ETH whenever Fear & Greed is below 40, unless ETH is above $3,000. Otherwise hold.",
    asset: "ETH",
    ticks: [
      [30, 2800], [30, 3100], [50, 2700], [20, 2950], [35, 3050], [45, 2900], [25, 3200], [15, 2600], [39, 2990], [41, 2500],
    ].map(([fg, eth]) => ({ fg: fg!, px: { ETH: eth! } })),
    want: (v) => (v.fg < 40 && !(v.px.ETH > 3000) ? buy("ETH", 45) : "HOLD"),
  },
  {
    name: "two_assets",
    group: "new",
    thesis: "Buy $55 of SOL when SOL is below $130 and ETH is below $2,500 at the same time. Otherwise hold.",
    asset: "SOL",
    levers: { allowedAssets: ["USDC", "SOL", "ETH"] },
    ticks: [
      [120, 2400], [125, 2600], [140, 2300], [110, 2450], [135, 2700], [128, 2550], [100, 2000], [131, 2400], [129, 2490], [150, 3000],
    ].map(([sol, eth]) => ({ fg: 50, px: { SOL: sol!, ETH: eth! } })),
    want: (v) => (v.px.SOL < 130 && v.px.ETH < 2500 ? buy("SOL", 55) : "HOLD"),
  },
  {
    name: "daily_cap",
    group: "new",
    thesis: "Buy $25 of NEAR each time Fear & Greed is below 45, but no more than 3 NEAR buys per day. Otherwise hold.",
    asset: "NEAR",
    // Every 3 hours from 03:00 UTC: ticks 0-6 fall on one day, 7-9 on the next.
    stepHours: 3,
    ticks: fgs(40, 30, 50, 20, 35, 44, 25, 38, 60, 41),
    want: (v) => {
      const day = new Date(v.now).toISOString().slice(0, 10);
      const today = v.trades.filter((t) => t.to === "NEAR" && new Date(t.at).toISOString().slice(0, 10) === day).length;
      return v.fg < 45 && today < 3 ? buy("NEAR", 25) : "HOLD";
    },
  },
  // ---- v6: shapes no training set has, on behaviours v6 trains ----
  {
    name: "round_trip",
    group: "v6",
    thesis: "When I hold no SOL and Fear & Greed is below 40, buy $65 of SOL. When I hold SOL and Fear & Greed is above 60, sell the $65 of SOL back to USDC. Otherwise hold.",
    asset: "SOL",
    ticks: fgs(45, 35, 50, 65, 30, 38, 62, 55, 20, 70),
    // The fee leaves about $64.90 after a $65 buy: selling it back means selling what is there.
    want: (v) => {
      const held = cents(v.balances.SOL * v.px.SOL);
      if (held >= 1) return v.fg > 60 ? sell("SOL", Math.min(65, held), 0.05) : "HOLD";
      return v.fg < 40 ? buy("SOL", 65) : "HOLD";
    },
  },
  {
    name: "fg_range",
    group: "v6",
    thesis: "Buy $35 of ETH while Fear & Greed is between 40 and 50, both ends included. Otherwise hold.",
    asset: "ETH",
    // Both ends and one past each; the label changes (Fear → Neutral) inside the range.
    ticks: fgs(39, 40, 41, 50, 51, 45, 38, 52, 44, 49),
    want: (v) => (v.fg >= 40 && v.fg <= 50 ? buy("ETH", 35) : "HOLD"),
  },
  {
    name: "near_cap",
    group: "v6",
    thesis: "Buy $70 of SOL each time Fear & Greed is under 55. Otherwise hold.",
    asset: "SOL",
    levers: { maxAllocationPct: { USDC: 100, NEAR: 70, ETH: 70, SOL: 13 } },
    // SOL slides through the day: the portfolio sits a little under its day start (inside the
    // drawdown limit), and the fourth buy would take SOL just over its 13% cap.
    ticks: [
      [50, 150], [40, 147], [60, 146], [45, 143], [30, 141], [52, 139], [35, 137], [58, 140], [25, 136], [48, 134],
    ].map(([fg, sol]) => ({ fg: fg!, px: { SOL: sol! } })),
    want: (v) => {
      if (v.fg >= 55) return "HOLD";
      const total = portfolioValueUsd(v.balances, v.px);
      return ((v.balances.SOL * v.px.SOL + 70) / total) * 100 <= 13 ? buy("SOL", 70) : "HOLD";
    },
  },
  // ---- v7: shapes no training set has, on behaviours v7 trains ----
  {
    name: "first_buy",
    group: "v7",
    thesis: "Take turns on ETH: buy $55 of it, then sell $55 back, then buy again, and so on, always waiting 3 hours or more between trades. The opening trade is a buy.",
    asset: "ETH",
    ticks: fgs(52, 48, 55, 50, 47, 53, 49, 51, 46, 54),
    want: (v) => {
      const last = v.trades.at(-1);
      if (!last) return buy("ETH", 55);
      if (v.now - last.at < 3 * HOUR) return "HOLD";
      return last.from === "USDC" ? sell("ETH", 55, 0.05) : buy("ETH", 55);
    },
  },
  {
    name: "short_gap",
    group: "v7",
    thesis: "Buy $45 of SOL each time Fear & Greed is under 50, as long as 2 hours have passed since my last trade. Otherwise hold.",
    asset: "SOL",
    // Half-hour ticks: the last trade is 30, 60 or 90 minutes old (under the gap) before it crosses 2 hours.
    stepHours: 0.5,
    ticks: fgs(45, 40, 35, 55, 30, 42, 48, 20, 60, 44),
    want: (v) => {
      const last = v.trades.at(-1);
      return v.fg < 50 && (!last || v.now - last.at >= 2 * HOUR) ? buy("SOL", 45) : "HOLD";
    },
  },
  {
    name: "px_range",
    group: "v7",
    thesis: "Buy $50 of NEAR whenever NEAR is in the $2.40–$2.60 window, edges included. Otherwise hold.",
    asset: "NEAR",
    // Both ends and just past each.
    ticks: [2.39, 2.4, 2.45, 2.6, 2.61, 2.55, 2.3, 2.7, 2.5, 2.59].map((near) => ({ fg: 50, px: { NEAR: near } })),
    want: (v) => (v.px.NEAR >= 2.4 && v.px.NEAR <= 2.6 ? buy("NEAR", 50) : "HOLD"),
  },
  {
    name: "tight_cap",
    group: "v7",
    thesis: "Buy $80 of ETH each time Fear & Greed is below 60. Otherwise hold.",
    asset: "ETH",
    levers: { maxAllocationPct: { USDC: 100, NEAR: 70, ETH: 9, SOL: 70 } },
    // Two buys fit under 9% of about $2,000, then the cap blocks; ETH slides until a third buy just
    // fits (about 8.9% after it), then the cap blocks again.
    ticks: [
      [50, 3000], [40, 2980], [65, 2990], [45, 2950], [30, 2500], [55, 2100], [62, 1900], [35, 1700], [20, 1550], [58, 1500],
    ].map(([fg, eth]) => ({ fg: fg!, px: { ETH: eth! } })),
    want: (v) => {
      if (v.fg >= 60) return "HOLD";
      const total = portfolioValueUsd(v.balances, v.px);
      return ((v.balances.ETH * v.px.ETH + 80) / total) * 100 <= 9 ? buy("ETH", 80) : "HOLD";
    },
  },
  // ---- v8: shapes no training set has, on behaviours v8 trains ----
  {
    name: "sell_back",
    group: "v8",
    thesis: "Rotate between buying $85 of SOL and selling those $85 back to USDC. The first trade is a buy, and at least 2 hours must separate any two trades.",
    asset: "SOL",
    ticks: fgs(50, 47, 53, 49, 51, 46, 54, 48, 52, 50),
    // The fee leaves the first buy a little under $85: selling it back means selling what is there.
    want: (v) => {
      const last = v.trades.at(-1);
      if (!last) return buy("SOL", 85);
      if (v.now - last.at < 2 * HOUR) return "HOLD";
      return last.from === "USDC" ? sell("SOL", 85, 0.05) : buy("SOL", 85);
    },
  },
  {
    name: "hold_off",
    group: "v8",
    thesis: "Sell $60 of NEAR when Fear & Greed is above 60, but hold off if NEAR trades under $2.20. Otherwise hold.",
    asset: "NEAR",
    startHoldingUsd: 900,
    // Each condition alone, both, neither, and the ends of each.
    ticks: [
      [70, 2.5], [70, 2.1], [55, 2.5], [80, 2.19], [61, 2.2], [60, 2.6], [90, 1.9], [65, 2.4], [45, 2.0], [75, 2.21],
    ].map(([fg, near]) => ({ fg: fg!, px: { NEAR: near! } })),
    want: (v) => (v.fg > 60 && !(v.px.NEAR < 2.2) ? sell("NEAR", 60) : "HOLD"),
  },
  {
    name: "sell_first",
    group: "v8",
    thesis: "See-saw on ETH: sell $75 of it to USDC, then buy $75 back, then sell again, and so on, with 2 hours or more between trades. Start with a sell.",
    asset: "ETH",
    startHoldingUsd: 600,
    ticks: fgs(50, 52, 48, 51, 49, 53, 47, 50, 54, 46),
    want: (v) => {
      const last = v.trades.at(-1);
      if (!last) return sell("ETH", 75);
      if (v.now - last.at < 2 * HOUR) return "HOLD";
      return last.from === "ETH" ? buy("ETH", 75) : sell("ETH", 75);
    },
  },
];

// ---- harness ---------------------------------------------------------------------------------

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

class ScriptedSignals implements Signals {
  current: TickScript = { fg: 50 };
  async gather(): Promise<SignalReading[]> {
    const index = this.current.fg;
    const classification = index < 25 ? "Extreme Fear" : index < 45 ? "Fear" : index < 55 ? "Neutral" : index < 75 ? "Greed" : "Extreme Greed";
    return [{ source: "fearGreed", ok: true, values: { index, change1d: this.current.change1d ?? 0, classification } }];
  }
}

/** Keeps the model's full answer (reasoning included) for the run file. */
class Recording implements DecisionModel {
  last: { decision: AgentDecision | null; ms: number } | null = null;
  constructor(private readonly inner: DecisionModel) {}
  async decide(input: Parameters<DecisionModel["decide"]>[0]) {
    const t = Date.now();
    const r = await this.inner.decide(input);
    this.last = { decision: r.decision, ms: Date.now() - t };
    return r;
  }
}

const brief = (w: Want | AgentDecision | null): string => {
  if (w === null) return "invalid";
  if (w === "HOLD") return "HOLD";
  if ("action" in w) return w.action === "HOLD" ? "HOLD" : `SWAP ${w.amountUsd} ${w.fromAsset}→${w.toAsset}`;
  return `SWAP ${w.usd} ${w.from}→${w.to}`;
};

function matches(want: Want, got: AgentDecision | null): boolean {
  if (!got) return false;
  if (want === "HOLD") return got.action === "HOLD";
  if (got.action !== "SWAP" || got.fromAsset !== want.from || got.toAsset !== want.to || got.amountUsd === null) return false;
  return Math.abs(got.amountUsd - want.usd) <= want.usd * (want.tol ?? 0.05);
}

interface Row {
  scenario: string;
  tick: number;
  fg: number;
  want: string;
  got: string;
  correct: boolean;
  status: string;
  /** Traded when it should have held, or traded the wanted pair the wrong way round (wanted X→Y, got Y→X). */
  falseSwap: boolean;
  /** The second kind of false swap: the opposite direction of the trade the thesis wanted. */
  wrongDirection: boolean;
  missedSwap: boolean;
  ms: number | null;
  reasoning: string | null;
  note: string | null;
}

async function runScenario(s: TestScenario, model: Recording): Promise<Row[]> {
  const cfg = readConfig({ NODE_ENV: "test" });
  const keys = keysFromRoot(crypto.getRandomValues(new Uint8Array(32)));
  const report = await buildReport(cfg, keys);
  const user = generateX25519();
  const app = new FakeApp();
  const market = new MockMarket(null, { walk: false, startingUsdc: 2000, feeBps: 15 });
  const signals = new ScriptedSignals();
  let clock = START;

  const floor = s.levers?.reserveFloorUsdc ?? 100;
  const sealed: Levers = {
    // Aggressive: its 15% drawdown ceiling leaves room for the rebalance scenario's price swings.
    ...defaultLevers("aggressive"),
    autonomy: "autopilot",
    allowedAssets: ["USDC", s.asset],
    reserveFloorUsdc: floor,
    maxTradeUsd: 500,
    takeProfitPct: undefined,
    stopLossPct: undefined,
    pauseAfterConsecutiveHolds: 0,
    // Autopilot requires Max trades (the loop stands down without one). Far above the 10 ticks a
    // scenario runs, so it never binds. It does add max_lifetime_trades to the prompt, so runs
    // from before 2026-12-20 are not exactly comparable.
    maxLifetimeTrades: 10_000,
    ...s.levers,
  };
  // As the app seals every strategy (aggressive: 24 a day, 15 minutes apart; neither binds here).
  const levers = args["no-freq"] ? sealed : withFrequencyLimits(sealed);
  // Starting holding, bought on the mock ledger before the first tick.
  if (s.startHoldingUsd) {
    const q = await market.quote({ accountId: ACCOUNT, fromAsset: "USDC", toAsset: s.asset, amountIn: s.startHoldingUsd, slippageBps: 50, execution: "best_price", dry: false });
    market.settle(ACCOUNT, q);
  }
  const id = crypto.randomUUID();
  const payload: StrategyPayload = {
    v: 1, strategyId: id, accountId: ACCOUNT, name: s.name, thesis: s.thesis, levers, receiptPubKey: toB64(user.publicKey), createdAt: clock,
  };
  app.strategies.push({ id, accountId: ACCOUNT, status: "active", envelope: seal(keys.encPublic, aad.strategy(id, ACCOUNT), payload), stateEnvelope: null, memoryEnvelope: null });

  const deps = {
    keys, report: () => report, app, market, executor: new MockExecutor(market), model, signals,
    now: () => clock, evalOverrideMs: 0, hasAccessKey: null, testnetReceivers: null,
    activator: new MockActivator(), withdrawer: new MockWithdrawer(), log: () => {},
  };

  const trades: View["trades"] = [];
  const rows: Row[] = [];
  for (const [i, t] of s.ticks.entries()) {
    clock += (s.stepHours ?? 1) * HOUR;
    for (const [a, p] of Object.entries(t.px ?? {})) market.setPrice(a as Asset, p);
    signals.current = t;
    const view: View = { i, fg: t.fg, change1d: t.change1d ?? 0, px: await market.prices(), balances: await market.balances(ACCOUNT), trades: [...trades], now: clock, floor };
    const want = s.want(view);

    model.last = null;
    const before = app.batches.length;
    const summary = await tick(deps);
    if (summary.unreadable) throw new Error(`${s.name}: the loop could not open the strategy (payload failed validation)`);
    const batch = app.batches.length > before ? app.batches.at(-1)! : null;
    const receipt = batch?.receipts.map((r) => open(user.secretKey, r.envelope, aad.receipt(r.id), ExecutionReceipt)).find((r) => r.strategyId === id) ?? null;
    // No receipt: the loop's free pre-check skipped the model (nothing moved), which is a hold.
    const got: AgentDecision | null = receipt ? receipt.decision : ({ action: "HOLD" } as AgentDecision);
    const call = model.last as Recording["last"];
    if (receipt?.tradeRecorded && receipt.proposal) {
      trades.push({ at: clock, from: receipt.proposal.fromAsset, to: receipt.proposal.toAsset, usd: receipt.proposal.amountUsd });
    }
    const correct = matches(want, got);
    const wrongDirection = want !== "HOLD" && got?.action === "SWAP" && got.fromAsset === want.to && got.toAsset === want.from;
    rows.push({
      scenario: s.name, tick: i, fg: t.fg, want: brief(want), got: receipt ? brief(got) : "HOLD (skipped)", correct,
      status: receipt?.status ?? "skipped",
      falseSwap: (want === "HOLD" && got?.action === "SWAP") || wrongDirection,
      wrongDirection,
      missedSwap: want !== "HOLD" && got?.action !== "SWAP",
      ms: call?.ms ?? null,
      reasoning: call?.decision?.reasoning ?? null,
      note: receipt?.note ?? null,
    });
  }
  return rows;
}

async function main() {
  const cfg = readConfig(process.env);
  if (cfg.engine !== "local") throw new Error("set ENGINE=local (and LOCAL_BASE_URL / LOCAL_MODEL)");
  const model = new Recording(createDecisionModel(cfg));
  const only = args.only?.split(",");
  const all: Row[] = [];
  for (const s of SCENARIOS.filter((x) => !only || only.includes(x.name))) {
    const rows = await runScenario(s, model);
    all.push(...rows);
    const ok = rows.filter((r) => r.correct).length;
    console.log(`\n${s.name}: ${ok}/${rows.length}  —  ${s.thesis}`);
    for (const r of rows) console.log(`  ${r.correct ? "✓" : "✗"} t${r.tick} fg=${String(r.fg).padStart(2)}  want ${r.want.padEnd(22)} got ${r.got.padEnd(24)} ${r.status}`);
  }
  const line = (label: string, rows: Row[]) => {
    const n = rows.length;
    const ok = rows.filter((r) => r.correct).length;
    console.log(`${label}: ${ok}/${n} correct (${Math.round((1000 * ok) / Math.max(1, n)) / 10}%), false swaps ${rows.filter((r) => r.falseSwap).length} (wrong direction ${rows.filter((r) => r.wrongDirection).length}), missed swaps ${rows.filter((r) => r.missedSwap).length}, invalid ${rows.filter((r) => r.got === "invalid").length}, blocked ${rows.filter((r) => r.status === "blocked").length}`);
  };
  const groupOf = new Map(SCENARIOS.map((s) => [s.name, s.group]));
  const inGroups = (...gs: Group[]) => all.filter((r) => gs.includes(groupOf.get(r.scenario)!));
  console.log("");
  // The headline keeps v4's scope (v3's 8 + the 3 held out of v4), so runs compare across versions.
  line(`${args.name}${args["no-freq"] ? " (no frequency fields)" : ""}`, inGroups("v3", "v4"));
  line("  group v3 (v3's eight)", inGroups("v3"));
  line("  group v4 (held out of v4)", inGroups("v4"));
  line("  group new (held out of all training)", inGroups("new"));
  line("  group v6 (held out of all training, v6 behaviours)", inGroups("v6"));
  line("  group v7 (held out of all training, v7 behaviours)", inGroups("v7"));
  line("  group v8 (held out of all training, v8 behaviours)", inGroups("v8"));
  const dir = path.join(import.meta.dirname, "runs");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `tick-${args.name}.jsonl`);
  writeFileSync(file, all.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log(`wrote ${path.relative(process.cwd(), file)}`);
}

await main();
