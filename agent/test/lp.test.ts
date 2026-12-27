// The LP Manager: its rules, its guardrails in the loop, and the whole path through the real tick()
// on the in-memory pool (MockLpVenue). The swap prompt must never run for an LP strategy.
import { randomBytes } from "@noble/hashes/utils.js";
import {
  AccountSnapshot,
  ExecutionReceipt,
  LP_FEE_RESERVE_SOL,
  LP_POOLS,
  LpConfig,
  LpDecision,
  type ResultsBatch,
  type StrategyPayload,
  type WorkResponse,
  type WorkStrategy,
  aad,
  defaultLevers,
  generateX25519,
  lpPositionRentSol,
  open,
  openSym,
  parseLpDecision,
  seal,
  symmetricRange,
  toB64,
} from "@shade/shared";
import { beforeEach, describe, expect, it } from "vitest";
import type { AppClient } from "../src/appClient";
import { MockExecutor } from "../src/adapters/execution";
import { type LpBalances, MockLpVenue } from "../src/adapters/lpVenue";
import { MockMarket } from "../src/adapters/market";
import { MockPoolStats, statsFromCandles } from "../src/adapters/poolStats";
import { MockSignals } from "../src/adapters/signals";
import { MockActivator } from "../src/adapters/tradingAccount";
import { MockWithdrawer } from "../src/adapters/withdraw";
import { MockUsdOracle } from "../src/adapters/usdOracle";
import { readConfig } from "../src/config";
import { buildReport } from "../src/enclave/attestation";
import { type EnclaveKeys, keysFromRoot } from "../src/enclave/keys";
import type { DecisionModel } from "../src/llm/model";
import { type Deps, tick } from "../src/loop";
import { type PolicyInput, SIZING_MARGIN_SOL, planFromDecision, proposeLpAction, targetWidthPct } from "../src/lp/policy";
import { FnLpModel } from "../src/llm/lpModel";
import { buildLpMessages, lpContext } from "../src/llm/lpPrompt";
import { usdFor } from "../src/lp/evaluate";
import { StrategyState, freshLpState } from "../src/state";

const POOL = LP_POOLS[0]!;
const ACCOUNT = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

const cfg = (over: Partial<LpConfig> = {}): LpConfig =>
  LpConfig.parse({
    venue: "orca",
    pool: POOL.address,
    mode: "run",
    maxPositionUsd: 50,
    rangeWidthPct: 5,
    minRangeWidthPct: 2,
    gateEnter: 1.3,
    gateLeave: 1.0,
    gateLookbackH: 24,
    recentreWaitMin: 60,
    maxRebalancesPerDay: 4,
    maxSwapSlippageBps: 50,
    ...over,
  });

describe("proposeLpAction", () => {
  const stats = (gateRatio: number) => ({ price: 60, volumeB: 0, varianceSum: 0.0009, bars: 288, gateRatio, dailySigma: 0.03, volume24hB: 0 });
  const base = (over: Partial<PolicyInput> = {}): PolicyInput => ({
    config: cfg(),
    pool: POOL,
    price: 60,
    stats: stats(1.5),
    position: null,
    balances: { a: 0.5, b: 30, sol: 0.5 },
    usd: { a: 60, b: 1 },
    state: freshLpState(),
    localWallet: true,
    now: 1_000_000,
    ...over,
  });
  const position = (lower: number, upper: number) => ({ mint: "m", lowerPrice: lower, upperPrice: upper, liquidity: 100, amountA: 0.2, amountB: 12, feesA: 0, feesB: 0.5 });

  it("holds while the gate is closed, and on a missing signal", () => {
    expect(proposeLpAction(base({ stats: stats(1.2) })).code).toBe("gate_closed");
    expect(proposeLpAction(base({ stats: null })).code).toBe("no_stats");
    expect(proposeLpAction(base({ state: { ...freshLpState(), pendingSignature: "s" } })).code).toBe("pending");
  });

  it("opens under the cap, keeps the fee reserve, and plans the swap to the range's ratio", () => {
    const p = proposeLpAction(base({ balances: { a: 2, b: 0, sol: 2 } })); // $120 of SOL, no USDC
    expect(p.action.kind).toBe("OPEN");
    expect(p.action.valueUsd).toBeLessThanOrEqual(50);
    expect(p.action.valueUsd).toBeGreaterThan(45);
    expect(p.swap).toMatchObject({ aToB: true });
    expect(p.action.solLeftAfter).toBeGreaterThanOrEqual(0.015);
    expect(p.budget!.b).toBeGreaterThan(20);
    expect(p.action.upperPrice! / 60).toBeCloseTo(1.05, 9);
  });

  it("an unfunded wallet holds and says so", () => {
    expect(proposeLpAction(base({ balances: { a: 0.01, b: 0, sol: 0.01 } })).code).toBe("unfunded");
  });

  it("in a position: holds in range and between the two gate levels, closes below the leave level", () => {
    const pos = position(57, 63);
    expect(proposeLpAction(base({ position: pos, stats: stats(1.1) })).code).toBe("in_range");
    expect(proposeLpAction(base({ position: pos, stats: stats(0.9) })).action.kind).toBe("CLOSE");
  });

  it("recentres only after the wait, and not past the daily limit", () => {
    const pos = position(50, 55); // price 60 is above the range
    const now = 10_000_000;
    const waiting = proposeLpAction(base({ position: pos, now, state: { ...freshLpState(), outOfRangeSince: now - 30 * 60_000 } }));
    expect(waiting.code).toBe("out_waiting");
    const due = proposeLpAction(base({ position: pos, now, state: { ...freshLpState(), outOfRangeSince: now - 61 * 60_000 } }));
    expect(due.action.kind).toBe("REBALANCE");
    const day = new Date(now).toISOString().slice(0, 10);
    const capped = proposeLpAction(base({ position: pos, now, state: { ...freshLpState(), outOfRangeSince: now - 61 * 60_000, rebalancesToday: 4, rebalancesDay: day } }));
    expect(capped.code).toBe("daily_limit");
  });

  it("exit mode closes whatever the gate says", () => {
    const p = proposeLpAction(base({ config: cfg({ mode: "exit" }), position: position(57, 63), stats: null }));
    expect(p.action.kind).toBe("CLOSE");
    expect(proposeLpAction(base({ config: cfg({ mode: "exit" }) })).code).toBe("exit_done");
  });

  describe("stepping out to the deposit's mix", () => {
    // Deposited 0.5 SOL + 30 USDC. The price fell to 54 and left the range, so the position is all SOL.
    const fell = (over: Partial<PolicyInput> = {}) =>
      base({
        price: 54,
        usd: { a: 54, b: 1 },
        stats: stats(0.8),
        balances: { a: 0.3, b: 0, sol: 0.3 },
        position: { mint: "m", lowerPrice: 57, upperPrice: 63, liquidity: 100, amountA: 0.6, amountB: 0, feesA: 0, feesB: 0.5 },
        state: { ...freshLpState(), holdA: 0.5, holdB: 30 },
        ...over,
      });

    it("a gate close swaps back to the share of SOL the deposit would hold at today's price", () => {
      const p = proposeLpAction(fell());
      expect(p.code).toBe("gate_left");
      expect(p.action.kind).toBe("CLOSE");
      // After the close: 0.9 SOL + 0.5 USDC = $49.10. Holding the deposit is 27/57 SOL by value now.
      const targetA = (27 / 57) * (49.1 / 54);
      expect(p.swap).toEqual({ aToB: true, amountIn: expect.closeTo(0.9 - targetA, 9) });
      expect(p.action.swapUsd).toBeCloseTo((0.9 - targetA) * 54, 9);
      expect(p.action.solLeftAfter).toBeCloseTo(targetA, 9);
      expect(p.action.reason).toMatch(/Then swapping \$\d+\.\d\d of SOL to USDC, back to the deposit's mix\./);
      expect(p.withoutSwap).toMatchObject({ swap: null, action: { kind: "CLOSE", swapUsd: 0, solLeftAfter: expect.closeTo(0.9, 9) } });
    });

    it("never spends into the fee reserve, even when the deposit held no SOL", () => {
      const p = proposeLpAction(fell({ state: { ...freshLpState(), holdA: 0, holdB: 50 } }));
      expect(p.action.solLeftAfter).toBeCloseTo(LP_FEE_RESERVE_SOL + SIZING_MARGIN_SOL, 9);
    });

    it("no swap with exitMix keep, on the user's exit, before the deposit is known, or for a few cents", () => {
      expect(proposeLpAction(fell({ config: cfg({ exitMix: "keep" }) })).swap).toBeNull();
      const exit = proposeLpAction(fell({ config: cfg({ mode: "exit" }) }));
      expect([exit.code, exit.swap]).toEqual(["exit", null]);
      expect(proposeLpAction(fell({ state: freshLpState() })).swap).toBeNull();
      // Already at the deposit's mix (within $0.50): nothing to swap.
      const atMix = proposeLpAction(fell({ balances: { a: 0, b: 24, sol: 0 }, position: { mint: "m", lowerPrice: 50, upperPrice: 63, liquidity: 100, amountA: 0.4, amountB: 0, feesA: 0, feesB: 0 } }));
      expect(atMix.action.kind).toBe("CLOSE");
      expect(atMix.swap).toBeNull();
    });
  });

  it("a σ-sized range stays between the minimum and four times the fixed width", () => {
    expect(targetWidthPct(cfg({ sigmaK: 2 }), stats(1.5))).toBeCloseTo(6, 9);
    expect(targetWidthPct(cfg({ sigmaK: 0.25 }), stats(1.5))).toBe(2);
    expect(targetWidthPct(cfg({ sigmaK: 10 }), { ...stats(1.5), dailySigma: 0.5 })).toBe(20);
  });
});

describe("pool stats and prices", () => {
  it("fees/LVR from candles matches the shared formula, and a thin window is no reading", () => {
    const t0 = 1_800_000_000;
    const candles = Array.from({ length: 300 }, (_, i) => [t0 + i * 300, 60, 60, 60, i % 2 ? 60.06 : 60, 100_000]);
    const s = statsFromCandles(candles, { address: POOL.address, price: 60, activeLiquidity: 14_000_000, feeRate: 0.0004, protocolFeeRate: 0.13 }, 24);
    expect(s).not.toBeNull();
    expect(s!.volumeB).toBe(288 * 100_000);
    expect(s!.gateRatio).toBeGreaterThan(0);
    expect(statsFromCandles(candles.slice(0, 100), { address: POOL.address, price: 60, activeLiquidity: 1, feeRate: 0.0004, protocolFeeRate: 0.13 }, 24)).toBeNull();
  });

  it("prices a SOL/USDC pool from its own price, and a SOL/X pool from Pyth's SOL", () => {
    // The pool's own price, whatever the oracle says: sizing must match the pool (the oracle check is a guardrail).
    expect(usdFor(POOL, 60, { SOL: 165 })).toEqual({ a: 60, b: 1 });
    expect(usdFor(POOL, 60, {})).toEqual({ a: 60, b: 1 });
    expect(usdFor({ ...POOL, symbolA: "SOL", symbolB: "ZEC" }, 0.2, { SOL: 60 })).toEqual({ a: 60, b: 300 });
    expect(usdFor({ ...POOL, symbolA: "SOL", symbolB: "ZEC" }, 0.2, {})).toBeNull();
  });
});

// ---- the whole path through tick() ---------------------------------------------------------------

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
    throw new Error("the swap model must never run for an LP strategy");
  },
};

let keys: EnclaveKeys;
let app: FakeApp;
let venue: MockLpVenue;
let stats: MockPoolStats;
/** Pyth's SOL price as a multiple of the pool's (1: they agree); null: no fresh price. */
let oracleSkew: number | null;
let clock: number;
const oracle = new MockUsdOracle(async () => (oracleSkew === null ? {} : { SOL: (await venue.pool(POOL)).price * oracleSkew }));
let report: Awaited<ReturnType<typeof buildReport>>;
const user = generateX25519();

function deps(): Deps {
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
    lp: { venue, stats, oracle, localWallet: true },
  };
}

function setConfig(id: string, lp: LpConfig): void {
  const ws = app.strategies.find((s) => s.id === id)!;
  const payload: StrategyPayload = { ...strategyPayload(id), lp };
  ws.envelope = seal(keys.encPublic, aad.strategy(id, ACCOUNT), payload);
}

function strategyPayload(id: string): StrategyPayload {
  return {
    v: 1,
    strategyId: id,
    accountId: ACCOUNT,
    name: "SOL/USDC guard",
    thesis: "Provide SOL/USDC liquidity while fees beat the arbitrage loss.",
    templateId: "lp-manager",
    levers: { ...defaultLevers("balanced"), autonomy: "autopilot", maxLifetimeTrades: 1000, evalIntervalMin: 5 },
    lp: cfg(),
    receiptPubKey: toB64(user.publicKey),
    createdAt: clock,
  };
}

function addLpStrategy(): string {
  const id = crypto.randomUUID();
  app.strategies.push({ id, accountId: ACCOUNT, status: "active", envelope: seal(keys.encPublic, aad.strategy(id, ACCOUNT), strategyPayload(id)), stateEnvelope: null, memoryEnvelope: null });
  return id;
}

const receipts = (b: ResultsBatch) => b.receipts.map((r) => open(user.secretKey, r.envelope, aad.receipt(r.id), ExecutionReceipt));
const lpState = (id: string) => {
  const ws = app.strategies.find((s) => s.id === id)!;
  // The state is sealed under the enclave's state key: open it the way the loop does.
  return openSym(keys.stateKey, ws.stateEnvelope!, aad.state(id), StrategyState).lp!;
};
const wallet = () => keys.solanaLpWalletFor(ACCOUNT).publicKey;
const funded: LpBalances = { a: 0.5, b: 30, sol: 0.5 };

beforeEach(async () => {
  keys = keysFromRoot(randomBytes(32));
  report = await buildReport(readConfig({ NODE_ENV: "test" }), keys);
  app = new FakeApp();
  venue = new MockLpVenue({ price: 60, activeLiquidity: 14_000_000 });
  stats = new MockPoolStats({ gateRatio: 1.5, dailySigma: 0.03 });
  oracleSkew = 1;
  clock = Date.parse("2026-12-26T12:00:00Z");
});

describe("LP strategies in tick()", () => {
  it("the LP wallet is its own key, never the vault delegate", () => {
    expect(keys.solanaLpWalletFor(ACCOUNT).publicKey).not.toBe(keys.solanaDelegateFor(ACCOUNT).publicKey);
    expect(keys.solanaLpWalletFor(ACCOUNT).publicKey).toBe(keys.solanaLpWalletFor(ACCOUNT).publicKey);
  });

  it("an open that needs rent never refunded sizes itself to keep that rent back, and the receipt passes", async () => {
    addLpStrategy();
    // A wallet under the cap: sized from everything it may spend. Two bin arrays' worth of rent.
    const rent = 0.1;
    venue.quoteOpenRent = async () => rent;
    venue.fund(wallet(), { a: 0.6, b: 14, sol: 0.6 });
    await tick(deps());
    const [r] = receipts(app.last);
    expect(r!.status, r!.note ?? "").toBe("submitted");
    expect(r!.lp!.action).toBe("OPEN");
    // What is left in the wallet still pays the fee reserve and the rent.
    const left = await venue.balances(wallet());
    expect(left.a).toBeGreaterThanOrEqual(LP_FEE_RESERVE_SOL + rent);
  });

  it("refuses an open whose rent never refunded is too big a share of the position", async () => {
    addLpStrategy();
    venue.quoteOpenRent = async () => 0.1; // $6 at $60, against a position of about $20
    venue.fund(wallet(), { a: 0.3, b: 5, sol: 0.3 });
    await tick(deps());
    const [r] = receipts(app.last);
    expect(r!.status).toBe("blocked");
    expect(r!.note).toMatch(/never refunded.*% of the position/);
  });

  it("opens when funded and the gate is open, holds quietly in range, recentres after the wait, closes when the gate falls", async () => {
    const id = addLpStrategy();
    // Unfunded: one hold receipt saying so.
    await tick(deps());
    expect(receipts(app.last).map((r) => [r.status, r.lp?.action])).toEqual([["hold", "HOLD"]]);
    expect(receipts(app.last)[0]!.note).toMatch(/fund it/);

    venue.fund(wallet(), funded);
    clock += 5 * 60_000;
    await tick(deps());
    const opened = receipts(app.last);
    expect(opened.map((r) => r.status)).toEqual(["submitted"]);
    expect(opened[0]!.lp).toMatchObject({ action: "OPEN", lowerPrice: expect.closeTo(60 / 1.05, 6), upperPrice: expect.closeTo(63, 6) });
    expect(opened[0]!.lp!.valueUsd).toBeLessThanOrEqual(50);
    expect(lpState(id).positionMint).toMatch(/^mock-position/);
    // The snapshot carries the position, labelled as the mock venue.
    const snap = open(user.secretKey, app.last.snapshots[0]!.envelope, aad.snapshot(ACCOUNT), AccountSnapshot);
    expect(snap.strategies[0]!.lp).toMatchObject({ venue: "mock", wallet: wallet(), summary: { inRange: true } });

    // In range: one hold receipt, then silence while nothing changes.
    clock += 5 * 60_000;
    await tick(deps());
    expect(receipts(app.last).map((r) => r.status)).toEqual(["hold"]);
    clock += 5 * 60_000;
    venue.trade(POOL, 1_000_000);
    await tick(deps());
    expect(receipts(app.last)).toEqual([]);

    // Out of range: waits 60 minutes, then recentres around the new price.
    venue.setPrice(POOL, 66);
    clock += 5 * 60_000;
    await tick(deps());
    expect(receipts(app.last)[0]!.lp!.brief).toMatch(/Out of range for 0 of the 60 min/);
    clock += 61 * 60_000;
    await tick(deps());
    const reb = receipts(app.last)[0]!;
    expect(reb.status).toBe("submitted");
    expect(reb.lp).toMatchObject({ action: "REBALANCE", lowerPrice: expect.closeTo(66 / 1.05, 6) });
    expect(reb.lp!.feesCollectedUsd).toBeGreaterThan(0);

    // The gate falls under the leave level: close.
    stats.reading = { gateRatio: 0.8, dailySigma: 0.03 };
    clock += 5 * 60_000;
    await tick(deps());
    expect(receipts(app.last).map((r) => r.lp?.action)).toEqual(["CLOSE"]);
    expect(await venue.position(wallet(), POOL, 66)).toBeNull();
    expect(lpState(id).positionMint).toBeNull();
  });

  describe("stepping out to the deposit's mix in tick()", () => {
    // Open at 60 with 0.5 SOL + 30 USDC, then the price falls to 54 (under the range: all SOL) and
    // the gate falls under the leave level. A USDC pool is valued at its own price.
    async function openThenFall(id: string) {
      venue.fund(wallet(), funded);
      await tick(deps());
      venue.setPrice(POOL, 54);
      stats.reading = { gateRatio: 0.8, dailySigma: 0.03 };
      clock += 5 * 60_000;
      expect(lpState(id).holdA).toBe(0.5);
    }
    const solShare = async (price: number) => {
      const b = await venue.balances(wallet());
      return (b.a * price) / (b.a * price + b.b);
    };

    it("closes, then swaps back to the deposit's mix at today's price", async () => {
      const id = addLpStrategy();
      await openThenFall(id);
      await tick(deps());
      const r = receipts(app.last)[0]!;
      expect([r.status, r.lp?.action, r.lp?.signatures.length]).toEqual(["submitted", "CLOSE", 2]);
      expect(r.lp!.brief).toMatch(/^Closed the position and swapped \$\d+\.\d\d back to the deposit's mix\. Fees fell/);
      expect(r.lp!.costsUsd).toBeGreaterThan(0);
      expect(await venue.position(wallet(), POOL, 54)).toBeNull();
      // Holding 0.5 SOL + 30 USDC at 54 is 27/57 SOL by value; the swap's fee and impact move it a hair.
      expect(await solShare(54)).toBeCloseTo(27 / 57, 2);
    });

    it("the user's exit closes without the swap", async () => {
      const id = addLpStrategy();
      await openThenFall(id);
      setConfig(id, cfg({ mode: "exit" }));
      await tick(deps());
      const r = receipts(app.last)[0]!;
      expect([r.lp?.action, r.lp?.signatures.length]).toEqual(["CLOSE", 1]);
      expect(await solShare(54)).toBeGreaterThan(0.9);
    });

    it("a swap the limits refuse does not stop the close: it closes without it and says why", async () => {
      venue = new MockLpVenue({ price: 60, activeLiquidity: 14_000_000, impactBps: 80 });
      const id = addLpStrategy();
      venue.fund(wallet(), { a: 0.5, b: 30, sol: 0.5 });
      // The open needs no swap here (the deposit is already at the range's ratio), so the 80 bps impact only matters on the way out.
      await tick(deps());
      expect(receipts(app.last).map((x) => x.lp?.action)).toEqual(["OPEN"]);
      venue.setPrice(POOL, 54);
      stats.reading = { gateRatio: 0.8, dailySigma: 0.03 };
      clock += 5 * 60_000;
      await tick(deps());
      const r = receipts(app.last)[0]!;
      expect([r.status, r.lp?.action, r.lp?.signatures.length]).toEqual(["submitted", "CLOSE", 1]);
      expect(r.note).toMatch(/swap back to the deposit mix was refused.*80 bps/);
      expect(r.lp!.brief).toMatch(/the limits refused the swap back to the deposit's mix/);
      expect(lpState(id).positionMint).toBeNull();
    });

    it("a swap that fails after the close leaves the close done, says so, and is not counted as a failure", async () => {
      const id = addLpStrategy();
      await openThenFall(id);
      venue.failNext = ["swap"];
      await tick(deps());
      const r = receipts(app.last)[0]!;
      expect([r.status, r.lp?.action]).toEqual(["submitted", "CLOSE"]);
      expect(r.note).toMatch(/The swap back to the deposit mix failed: mock: swap failed/);
      expect(r.lp!.brief).toMatch(/the swap back to the deposit's mix failed/);
      expect(lpState(id).positionMint).toBeNull();
      const ws = app.strategies.find((s) => s.id === id)!;
      expect(openSym(keys.stateKey, ws.stateEnvelope!, aad.state(id), StrategyState).consecutiveFailed).toBe(0);
    });

    it("a close not yet confirmed holds the swap back instead of spending tokens that are not there yet", async () => {
      const id = addLpStrategy();
      await openThenFall(id);
      const realClose = venue.close.bind(venue);
      venue.close = async (...args) => ({ ...(await realClose(...args)), settled: false });
      await tick(deps());
      const r = receipts(app.last)[0]!;
      expect([r.status, r.lp?.signatures.length]).toEqual(["submitted", 1]);
      expect(r.note).toMatch(/The steps after the close wait for the close to confirm\./);
      expect(r.lp!.brief).toMatch(/the swap back to the deposit's mix waits for the close to settle/);
      expect(lpState(id).pendingSignature).toMatch(/^mock-sig/);
    });
  });

  it("a rebalance that fails halfway leaves the funds in the wallet, and the next tick opens from there", async () => {
    const id = addLpStrategy();
    venue.fund(wallet(), funded);
    await tick(deps());
    venue.setPrice(POOL, 66);
    clock += 5 * 60_000;
    await tick(deps());
    clock += 61 * 60_000;
    venue.failNext = ["open"];
    await tick(deps());
    const r = receipts(app.last)[0]!;
    expect(r.status).toBe("failed");
    expect(r.lp!.action).toBe("REBALANCE");
    expect(await venue.position(wallet(), POOL, 66)).toBeNull();
    expect((await venue.balances(wallet())).b).toBeGreaterThan(0);
    expect(lpState(id).positionMint).toBeNull();
    clock += 5 * 60_000;
    await tick(deps());
    expect(receipts(app.last).map((x) => [x.status, x.lp?.action])).toEqual([["submitted", "OPEN"]]);
  });

  it("the guardrails refuse a swap whose price impact is over the limit, with the rule in the receipt", async () => {
    venue = new MockLpVenue({ price: 60, activeLiquidity: 14_000_000, impactBps: 80 });
    addLpStrategy();
    venue.fund(wallet(), { a: 1, b: 0, sol: 1 }); // all SOL: the open needs a swap to USDC
    await tick(deps());
    const r = receipts(app.last)[0]!;
    expect(r.status).toBe("blocked");
    expect(r.lpViolations?.map((v) => v.rule)).toEqual(["lp_slippage"]);
    expect(await venue.position(wallet(), POOL, 60)).toBeNull();
  });

  it("the oracle check refuses an open off Pyth's price, and records the deviation", async () => {
    addLpStrategy();
    venue.fund(wallet(), funded);
    oracleSkew = 1.03; // Pyth says $61.80 while the pool says $60
    await tick(deps());
    const r = receipts(app.last)[0]!;
    expect(r.status).toBe("blocked");
    expect(r.lpViolations?.map((v) => v.rule)).toEqual(["lp_oracle_divergence"]);
    expect(r.lp!.oracleDeviationPct).toBeCloseTo((1 / 1.03 - 1) * 100, 6);
    const snap = open(user.secretKey, app.last.snapshots[0]!.envelope, aad.snapshot(ACCOUNT), AccountSnapshot);
    expect(snap.strategies[0]!.lp!.summary.oracleDeviationPct).toBeCloseTo(-2.91, 2);
    expect(await venue.position(wallet(), POOL, 60)).toBeNull();

    oracleSkew = null; // no fresh Pyth price: still refused
    clock += 5 * 60_000;
    await tick(deps());
    expect(receipts(app.last)[0]!.lpViolations?.map((v) => v.rule)).toEqual(["lp_oracle_divergence"]);
    expect(receipts(app.last)[0]!.lp!.oracleDeviationPct).toBeNull();
  });

  it("a close is never refused for the oracle: the gate falls with Pyth down, and the position still closes", async () => {
    const id = addLpStrategy();
    venue.fund(wallet(), funded);
    await tick(deps());
    expect(lpState(id).positionMint).toMatch(/^mock-position/);
    oracleSkew = null;
    stats.reading = { gateRatio: 0.8, dailySigma: 0.03 };
    clock += 5 * 60_000;
    await tick(deps());
    expect(receipts(app.last).map((r) => [r.status, r.lp?.action])).toEqual([["submitted", "CLOSE"]]);
    expect(lpState(id).positionMint).toBeNull();
  });

  it("exit mode closes at once and then holds", async () => {
    const id = addLpStrategy();
    venue.fund(wallet(), funded);
    await tick(deps());
    setConfig(id, cfg({ mode: "exit" }));
    stats.reading = null; // no stats: exit still closes
    clock += 60_000;
    await tick(deps());
    expect(receipts(app.last).map((r) => r.lp?.action)).toEqual(["CLOSE"]);
    clock += 5 * 60_000;
    await tick(deps());
    expect(receipts(app.last).map((r) => r.lp?.brief)).toEqual(["Exit requested and no position is open."]);
  });

  it("a transaction still in flight blocks new actions until it confirms", async () => {
    const id = addLpStrategy();
    venue.fund(wallet(), funded);
    const realOpen = venue.open.bind(venue);
    venue.open = async (...args) => ({ ...(await realOpen(...args)), settled: false });
    let status: "pending" | "confirmed" = "pending";
    venue.signatureStatus = async () => status;
    await tick(deps());
    expect(lpState(id).pendingSignature).toMatch(/^mock-sig/);
    venue.setPrice(POOL, 70);
    clock += 60_000; // inside the 3-minute pending timeout
    await tick(deps());
    expect(receipts(app.last).map((r) => r.lp?.brief)).toEqual(["Waiting for the last transaction to confirm."]);
    status = "confirmed";
    clock += 60_000;
    await tick(deps());
    expect(lpState(id).pendingSignature).toBeNull();
  });

  it("without an LP venue configured, an LP strategy holds with a receipt", async () => {
    addLpStrategy();
    await tick({ ...deps(), lp: null });
    expect(receipts(app.last).map((r) => [r.status, r.note])).toEqual([["error", "This agent has no LP venue configured (LP_VENUE); holding."]]);
  });
});

describe("LP config", () => {
  const env = { NODE_ENV: "test", CHAIN: "solana" };
  it("refuses Orca outside a local dev run on mainnet, and a simulate-as address with execution on", () => {
    expect(() => readConfig({ ...env, LP_VENUE: "orca", SOLANA_CLUSTER: "mainnet-beta", ATTESTATION: "tee" })).toThrow(/ATTESTATION=dev/);
    expect(() => readConfig({ ...env, LP_VENUE: "orca", SOLANA_CLUSTER: "devnet" })).toThrow(/mainnet-beta/);
    expect(() => readConfig({ NODE_ENV: "test", CHAIN: "near", LP_VENUE: "orca", SOLANA_CLUSTER: "mainnet-beta" })).toThrow(/CHAIN=solana/);
    expect(() => readConfig({ ...env, LP_VENUE: "orca", SOLANA_CLUSTER: "mainnet-beta", EXECUTION_ENABLED: "1", LP_SIMULATE_AS: ACCOUNT })).toThrow(/dry run/);
    expect(readConfig({ ...env, LP_VENUE: "orca", SOLANA_CLUSTER: "mainnet-beta", EXECUTION_ENABLED: "1" }).lp.venue).toBe("orca");
    expect(readConfig({ ...env }).lp).toEqual({ venue: "mock", rpcUrl: "https://api.mainnet-beta.solana.com", paperFundUsd: 50, simulateAs: null, priorityFeeMicroLamports: 50_000, engine: "rules", model: null });
  });

  it("LP_ENGINE=model is dev-only, local-only, and never drives real funds", () => {
    expect(() => readConfig({ ...env, LP_ENGINE: "model" })).toThrow(/ENGINE=local/);
    expect(() => readConfig({ ...env, LP_ENGINE: "model", ENGINE: "local", ATTESTATION: "tee" })).toThrow(/dev-only/);
    expect(() => readConfig({ ...env, LP_ENGINE: "model", ENGINE: "local", LP_VENUE: "orca", SOLANA_CLUSTER: "mainnet-beta", EXECUTION_ENABLED: "1" })).toThrow(/never drives real funds/);
    expect(readConfig({ ...env, LP_ENGINE: "model", ENGINE: "local", LP_VENUE: "orca", SOLANA_CLUSTER: "mainnet-beta" }).lp.engine).toBe("model");
  });

  it("SOL/JLP is allowed and priced from Pyth's SOL, with JLP valued through the pool price", () => {
    const jlp = LP_POOLS.find((p) => p.symbolB === "JLP")!;
    expect(jlp.note).toMatch(/Forward test/);
    expect(usdFor(jlp, 15, { SOL: 60, JLP: 4.1 })).toEqual({ a: 60, b: 4 });
  });

  it("LP_VENUE=paper is a dev run on any cluster; LP_SIMULATE_AS is for the Orca dry run only", () => {
    expect(readConfig({ ...env, LP_VENUE: "paper" }).lp).toMatchObject({ venue: "paper", rpcUrl: "https://api.mainnet-beta.solana.com", paperFundUsd: 50 });
    expect(readConfig({ ...env, LP_VENUE: "paper", SOLANA_CLUSTER: "mainnet-beta", LP_RPC_URL: "https://rpc.example", LP_PAPER_FUND_USD: "20" }).lp).toMatchObject({ rpcUrl: "https://rpc.example", paperFundUsd: 20 });
    expect(() => readConfig({ ...env, LP_VENUE: "paper", ATTESTATION: "tee" })).toThrow(/ATTESTATION=dev/);
    expect(() => readConfig({ NODE_ENV: "test", CHAIN: "near", LP_VENUE: "paper" })).toThrow(/CHAIN=solana/);
    expect(() => readConfig({ ...env, LP_VENUE: "paper", LP_PAPER_FUND_USD: "0" })).toThrow(/LP_PAPER_FUND_USD/);
    expect(() => readConfig({ ...env, LP_VENUE: "paper", LP_SIMULATE_AS: ACCOUNT })).toThrow(/LP_VENUE=orca/);
    // Paper never writes: with a real market, EXECUTION_ENABLED=1 is allowed (it applies to the market only).
    expect(readConfig({ ...env, LP_VENUE: "paper", MARKET: "solana", SOLANA_CLUSTER: "mainnet-beta", SOLANA_VAULT_PROGRAM_ID: ACCOUNT, PYTH_API_KEY: "k", EXECUTION_ENABLED: "1" }).lp.venue).toBe("paper");
    // With MARKET=mock, EXECUTION_ENABLED=1 would write nothing at all: still refused.
    expect(() => readConfig({ ...env, LP_VENUE: "paper", EXECUTION_ENABLED: "1" })).toThrow(/needs a real market/);
  });

  it("symmetric ranges match the backtests' convention", () => {
    expect(symmetricRange(60, 5)).toEqual({ lower: 60 / 1.05, upper: 63 });
  });
});

describe("LP model engine (LP_ENGINE=model)", () => {
  const st = (gateRatio: number) => ({ price: 60, volumeB: 0, varianceSum: 0.0009, bars: 288, gateRatio, dailySigma: 0.031, volume24hB: 25_000_000 });
  const input = (over: Partial<PolicyInput> = {}): PolicyInput => ({
    config: cfg(),
    pool: POOL,
    price: 60,
    stats: st(1.5),
    position: null,
    balances: { a: 0.5, b: 30, sol: 0.5 },
    usd: { a: 60, b: 1 },
    state: freshLpState(),
    localWallet: true,
    now: 1_000_000,
    ...over,
  });
  const decision = (action: "HOLD" | "OPEN" | "CLOSE" | "REBALANCE", lo: number | null = null, hi: number | null = null) =>
    LpDecision.parse({ reasoning: "r", action, rangeLowerPct: lo, rangeUpperPct: hi, thesisConditionsMet: ["fees/LVR 1.5 >= 1.2"] });

  it("the prompt shows the numbers the rules read, the limits, and the three lookbacks", () => {
    const ctx = lpContext({ ...input(), thesis: "t", ratios: { 6: 2.1, 24: 1.456, 72: null }, sigma24: 0.031 }) as any;
    expect(ctx.limits).toMatchObject({ max_position_usd: 50, min_range_width_pct: 2, min_fees_over_lvr_to_open: 1.3, min_fees_over_lvr_to_rebalance: 1, min_minutes_out_of_range_before_rebalance: 60 });
    expect(ctx.pool).toMatchObject({ price: 60, fees_over_lvr: { "6h": 2.1, "24h": 1.46, "72h": "unavailable" }, daily_sigma_pct: 3.1, volume_24h_usd: 25_000_000 });
    expect(ctx.position).toBeNull();
    expect(ctx.wallet).toEqual({ SOL: 0.5, USDC: 30, value_usd: 60 });
    const msgs = buildLpMessages({ ...input(), thesis: "Provide while fees beat the loss.", ratios: { 6: 1, 24: 1, 72: 1 }, sigma24: null });
    expect(msgs[1]!.content).toMatch(/^<thesis>\nProvide while fees beat the loss.\n<\/thesis>/);
  });

  it("a position's half-width and time out of range read in the prompt's units", () => {
    const now = 10 * 3_600_000;
    const state = { ...freshLpState(), outOfRangeSince: now - 75 * 60_000 };
    const ctx = lpContext({ ...input({ now, state, price: 66, position: { mint: "m", lowerPrice: 60 / 1.05, upperPrice: 63, liquidity: 100, amountA: 0, amountB: 40, feesA: 0, feesB: 0.4 } }), thesis: "t", ratios: { 6: 1, 24: 1, 72: 1 }, sigma24: null }) as any;
    expect(ctx.position).toMatchObject({ range_half_width_pct: 5, in_range: false, minutes_out_of_range: 75, uncollected_fees_usd: 0.4 });
    expect(ctx.pool.daily_sigma_pct).toBe("unavailable");
    // Loss and fees count from the last entry from flat, so an exit rule cannot fire again on old totals.
    const later = lpContext({ ...input({ now, state: { ...state, feesCollectedUsd: 3, lvrEstimateUsd: 5, feesAtEntryUsd: 2.5, lvrAtEntryUsd: 4.2 }, price: 66, position: { mint: "m", lowerPrice: 60 / 1.05, upperPrice: 63, liquidity: 100, amountA: 0, amountB: 40, feesA: 0, feesB: 0.4 } }), thesis: "t", ratios: { 6: 1, 24: 1, 72: 1 }, sigma24: 0.02 }) as any;
    expect(later.position).toMatchObject({ fees_collected_usd: 0.5, est_arbitrage_loss_usd: 0.8 });
    expect(later.pool.daily_sigma_pct).toBe(2);
  });

  it("a Meteora open keeps the position's rent back on top of the fee reserve", () => {
    const meteora = LP_POOLS.find((p) => p.venue === "meteora")!;
    const config = cfg({ venue: "meteora", pool: meteora.address, rangeWidthPct: 3 });
    // A wallet under the cap, so sizing spends everything it may.
    const plan = planFromDecision(input({ pool: meteora, config, balances: { a: 0.5, b: 10, sol: 0.5 } }), decision("OPEN", 3, 3));
    expect(plan.action.kind).toBe("OPEN");
    expect(plan.action.solLeftAfter).toBeGreaterThanOrEqual(LP_FEE_RESERVE_SOL + lpPositionRentSol(meteora));
    // The same wallet on Orca keeps only the fee reserve back.
    const orca = planFromDecision(input({ balances: { a: 0.5, b: 10, sol: 0.5 } }), decision("OPEN", 3, 3));
    expect(orca.action.solLeftAfter).toBeCloseTo(LP_FEE_RESERVE_SOL + SIZING_MARGIN_SOL, 6);
    expect(plan.action.solLeftAfter).toBeCloseTo(LP_FEE_RESERVE_SOL + SIZING_MARGIN_SOL + lpPositionRentSol(meteora), 6);
  });

  it("maps decisions onto plans with the rules' sizing, and never turns a mismatch into another action", () => {
    const open = planFromDecision(input(), decision("OPEN", 4, 8));
    expect(open.action).toMatchObject({ kind: "OPEN", lowerPrice: expect.closeTo(60 / 1.04, 9), upperPrice: expect.closeTo(64.8, 9) });
    expect(open.action.valueUsd).toBeLessThanOrEqual(50);
    expect(open.code).toBe("model_open");
    expect(planFromDecision(input(), decision("CLOSE")).code).toBe("model_mismatch");
    expect(planFromDecision(input(), decision("REBALANCE", 5, 5)).code).toBe("model_mismatch");
    const pos = { mint: "m", lowerPrice: 57, upperPrice: 63, liquidity: 100, amountA: 0.2, amountB: 12, feesA: 0, feesB: 0.5 };
    expect(planFromDecision(input({ position: pos }), decision("OPEN", 5, 5)).code).toBe("model_mismatch");
    expect(planFromDecision(input({ position: pos }), decision("CLOSE")).action.kind).toBe("CLOSE");
    expect(planFromDecision(input({ position: pos }), decision("HOLD")).action.kind).toBe("HOLD");
  });

  it("parses only well-formed decisions", () => {
    expect(parseLpDecision('{"reasoning":"x","action":"OPEN","rangeLowerPct":5,"rangeUpperPct":5,"thesisConditionsMet":[]}')?.action).toBe("OPEN");
    expect(parseLpDecision('<think>hmm</think>{"reasoning":"x","action":"HOLD","rangeLowerPct":null,"rangeUpperPct":null,"thesisConditionsMet":[]}')?.action).toBe("HOLD");
    expect(parseLpDecision('{"reasoning":"x","action":"OPEN","rangeLowerPct":null,"rangeUpperPct":null,"thesisConditionsMet":[]}')).toBeNull();
    expect(parseLpDecision('{"reasoning":"x","action":"HOLD","rangeLowerPct":5,"rangeUpperPct":5,"thesisConditionsMet":[]}')).toBeNull();
    expect(parseLpDecision('{"reasoning":"x","action":"HOLD","rangeLowerPct":null,"rangeUpperPct":null,"thesisConditionsMet":[],"extra":1}')).toBeNull();
    expect(parseLpDecision("not json")).toBeNull();
  });

  it("in tick(): the model's OPEN still passes the guardrails, its narrow range is refused, and bad output holds", async () => {
    const id = addLpStrategy();
    venue.fund(wallet(), funded);
    const seen: string[] = [];
    let next: () => ReturnType<typeof decision> | null = () => decision("OPEN", 1, 1);
    const model = new FnLpModel((i) => {
      seen.push(i.thesis);
      return next();
    }, "test-lp");
    const d = () => ({ ...deps(), lp: { venue, stats, oracle, localWallet: true, model } });

    // ±1% is under the ±2% minimum: refused, never widened.
    await tick(d());
    const blocked = receipts(app.last)[0]!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.lpViolations!.map((v) => v.rule)).toContain("lp_range_too_narrow");
    expect(blocked.lp).toMatchObject({ engine: "model", model: "test-lp" });
    expect(seen[0]).toMatch(/fees beat the arbitrage loss/);

    next = () => decision("OPEN", 5, 5);
    clock += 5 * 60_000;
    await tick(d());
    expect(receipts(app.last)[0]).toMatchObject({ status: "submitted", lp: { action: "OPEN", engine: "model" } });
    expect(lpState(id).positionMint).toMatch(/^mock-position/);

    next = () => null;
    clock += 5 * 60_000;
    await tick(d());
    expect(receipts(app.last)[0]).toMatchObject({ status: "hold", note: expect.stringMatching(/not a valid LP decision/) });
    expect(lpState(id).positionMint).toMatch(/^mock-position/);
  });
});
