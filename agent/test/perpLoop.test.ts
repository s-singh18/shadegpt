// A perp strategy through the real tick(): sealed in, decided by the rules on the in-memory venue
// (MockPerpVenue), with receipts, state and the snapshot sealed back. The swap model must never run.
import { randomBytes } from "@noble/hashes/utils.js";
import {
  AccountSnapshot,
  DEFAULT_PERP_CONFIG,
  ExecutionReceipt,
  PerpConfig,
  type ResultsBatch,
  type StrategyPayload,
  type WorkResponse,
  type WorkStrategy,
  aad,
  defaultLevers,
  generateX25519,
  open,
  openSym,
  seal,
  toB64,
} from "@shade/shared";
import { beforeEach, describe, expect, it } from "vitest";
import type { AppClient } from "../src/appClient";
import { MockCandles } from "../src/adapters/candles";
import { MockExecutor } from "../src/adapters/execution";
import { MockMarket } from "../src/adapters/market";
import { MockPerpVenue } from "../src/adapters/perpVenue";
import { MockUsdOracle } from "../src/adapters/usdOracle";
import { MockSignals } from "../src/adapters/signals";
import { MockActivator } from "../src/adapters/tradingAccount";
import { MockWithdrawer } from "../src/adapters/withdraw";
import { readConfig } from "../src/config";
import { buildReport } from "../src/enclave/attestation";
import { type EnclaveKeys, keysFromRoot } from "../src/enclave/keys";
import type { DecisionModel } from "../src/llm/model";
import { type Deps, tick } from "../src/loop";
import { StrategyState } from "../src/state";

const ACCOUNT = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const H = 3_600_000;
/** The decision bar: the hourly candle that opens at 00:00 UTC. */
const D0 = Date.UTC(2026, 11, 27);
/** 1,000 hourly closes rising 0.02% an hour, with a small alternating wiggle so daily σ is not zero. */
const UP = Array.from({ length: 1000 }, (_, k) => 60 * Math.exp(0.0002 * (k - 999)) * (1 + (k % 2 ? 0.004 : -0.004)));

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
  get last() {
    return this.batches.at(-1)!;
  }
}

const noModel: DecisionModel = {
  decide: async () => {
    throw new Error("the swap model must never run for a perp strategy");
  },
};

let keys: EnclaveKeys;
let app: FakeApp;
let venue: MockPerpVenue;
let candles: MockCandles;
let clock: number;
let report: Awaited<ReturnType<typeof buildReport>>;
const user = generateX25519();

const perpWallet = () => keys.solanaPerpWalletFor(ACCOUNT).publicKey;
const receipts = (b: ResultsBatch) => b.receipts.map((r) => open(user.secretKey, r.envelope, aad.receipt(r.id), ExecutionReceipt));
const snapshot = (b: ResultsBatch) => open(user.secretKey, b.snapshots[0]!.envelope, aad.snapshot(ACCOUNT), AccountSnapshot);
const perpState = (id: string) => {
  const ws = app.strategies.find((s) => s.id === id)!;
  // Sealed under the enclave's state key: opened the way the loop opens it, so a field the schema dropped would show here.
  return openSym(keys.stateKey, ws.stateEnvelope!, aad.state(id), StrategyState).perp!;
};

function deps(over: Partial<Deps> = {}): Deps {
  const market = new MockMarket(null, { walk: false, startingUsdc: 0, feeBps: 15 });
  return {
    chain: "solana",
    keys,
    report: () => report,
    app,
    market,
    executor: new MockExecutor(market),
    testnetReceivers: null,
    activator: new MockActivator(),
    withdrawer: new MockWithdrawer(),
    model: noModel,
    signals: new MockSignals(() => clock),
    now: () => clock,
    evalOverrideMs: 0,
    hasAccessKey: null,
    log: () => {},
    perp: { venue, candles, localWallet: true, oracle: new MockUsdOracle(async () => ({ SOL: (await venue.market("SOL-PERP")).price })) },
    ...over,
  };
}

function payload(id: string, perp: PerpConfig = DEFAULT_PERP_CONFIG): StrategyPayload {
  return {
    v: 1,
    strategyId: id,
    accountId: ACCOUNT,
    name: "SOL trend",
    thesis: "Trade SOL-PERP with the trend, with a stop on every position.",
    templateId: "leverage-trader",
    levers: { ...defaultLevers("balanced"), autonomy: "autopilot", maxLifetimeTrades: 1000, evalIntervalMin: 5 },
    perp: PerpConfig.parse(perp),
    receiptPubKey: toB64(user.publicKey),
    createdAt: clock,
  };
}

function addPerpStrategy(): string {
  const id = crypto.randomUUID();
  app.strategies.push({ id, accountId: ACCOUNT, status: "active", envelope: seal(keys.encPublic, aad.strategy(id, ACCOUNT), payload(id)), stateEnvelope: null, memoryEnvelope: null });
  return id;
}

function setConfig(id: string, perp: PerpConfig): void {
  const ws = app.strategies.find((s) => s.id === id)!;
  ws.envelope = seal(keys.encPublic, aad.strategy(id, ACCOUNT), payload(id, perp));
}

beforeEach(async () => {
  keys = keysFromRoot(randomBytes(32));
  report = await buildReport(readConfig({ NODE_ENV: "test" }), keys);
  app = new FakeApp();
  clock = D0 + H + 5 * 60_000; // the decision bar has closed five minutes ago
  venue = new MockPerpVenue({ price: 60, now: () => clock });
  candles = new MockCandles();
  candles.setCloses(UP, D0);
});

describe("perp strategies in tick()", () => {
  it("opens with its stop from the perp wallet, and seals the receipt, the state and the snapshot", async () => {
    const id = addPerpStrategy();
    // Unfunded: one hold receipt saying so, and nothing on the venue.
    await tick(deps());
    expect(receipts(app.last).map((r) => [r.status, r.perp?.action])).toEqual([["hold", "HOLD"]]);
    expect(receipts(app.last)[0]!.note).toMatch(/fund it with USDC/);

    venue.fund(perpWallet(), { usdc: 100, sol: 0.1 });
    clock += 5 * 60_000;
    await tick(deps());
    const [r] = receipts(app.last);
    expect(r).toMatchObject({ status: "submitted", perp: { action: "OPEN", side: "long", engine: "rules" } });
    expect(r!.perp!.stopPrice!).toBeLessThan(r!.perp!.entryPrice!);
    expect(r!.perp!.collateralUsd).toBeLessThanOrEqual(100);

    // On the venue: one long, owned by the perp wallet, with its stop resting on it.
    const [pos, ...more] = await venue.positions(perpWallet(), "SOL-PERP");
    expect(more).toEqual([]);
    expect(pos).toMatchObject({ side: "long", stop: { price: r!.perp!.stopPrice } });

    // The sealed state keeps the perp block (StrategyState carries it), and the snapshot shows it as the mock venue's.
    expect(perpState(id)).toMatchObject({ wallet: perpWallet(), readsAs: perpWallet(), position: { side: "long", stopPrice: r!.perp!.stopPrice } });
    expect(snapshot(app.last).strategies[0]!.perp).toMatchObject({ venue: "mock", wallet: perpWallet(), summary: { side: "long", venue: "mock" } });

    // Exit mode closes it on the next tick, back to USDC in the perp wallet.
    setConfig(id, { ...DEFAULT_PERP_CONFIG, mode: "exit" });
    clock += 60_000;
    await tick(deps());
    expect(receipts(app.last).map((x) => [x.status, x.perp?.action])).toEqual([["submitted", "CLOSE"]]);
    expect(await venue.positions(perpWallet(), "SOL-PERP")).toEqual([]);
    expect(perpState(id).position).toBeNull();
  });

  it("without a perp venue configured, a perp strategy holds with a receipt", async () => {
    addPerpStrategy();
    await tick(deps({ perp: null }));
    expect(receipts(app.last).map((r) => [r.status, r.note])).toEqual([["error", "This agent has no perp venue configured (PERP_VENUE); holding."]]);
  });

  it("a venue that refuses this machine on location pauses the strategy, and it stays paused", async () => {
    const id = addPerpStrategy();
    venue.fund(perpWallet(), { usdc: 100, sol: 0.1 });
    venue.refused = "Jupiter refused this location (HTTP 451). The agent stops and does not route around it.";
    await tick(deps());
    expect(receipts(app.last).map((r) => [r.status, r.note])).toEqual([["paused_blocked", venue.refused]]);
    expect(app.last.strategyStatus).toEqual([{ id, status: "paused" }]);
    expect(await venue.positions(perpWallet(), "SOL-PERP")).toEqual([]);
    clock += 10 * 60_000;
    await tick(deps());
    expect(receipts(app.last)).toEqual([]);
  });
});
