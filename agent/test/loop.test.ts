import { ed25519 } from "@noble/curves/ed25519.js";
import { randomBytes } from "@noble/hashes/utils.js";
import {
  type AgentDecision,
  AccountSnapshot,
  ApprovalRequest,
  ASSETS,
  ExecutionReceipt,
  type Levers,
  NEP413_RECIPIENT,
  type ResultsBatch,
  type StrategyPayload,
  type WorkApproval,
  type WorkResponse,
  type WorkStrategy,
  aad,
  approvalMessage,
  openSym,
  sealSym,
  defaultLevers,
  generateX25519,
  nearPublicKey,
  open,
  seal,
  signNep413,
  toB64,
  verifyAgentKeyStatement,
} from "@shade/shared";
import { beforeEach, describe, expect, it } from "vitest";
import type { AppClient } from "../src/appClient";
import { MockExecutor } from "../src/adapters/execution";
import { MockMarket } from "../src/adapters/market";
import { MockSignals } from "../src/adapters/signals";
import { buildReport } from "../src/enclave/attestation";
import { type EnclaveKeys, keysFromRoot } from "../src/enclave/keys";
import { readConfig } from "../src/config";
import { type DecisionModel, MockModel } from "../src/llm/nearai";
import { type Deps, tick } from "../src/loop";
import { buildMessages } from "../src/llm/prompt";
import { StrategyState } from "../src/state";

const ACCOUNT = "alice.near";

class FakeApp implements AppClient {
  strategies: WorkStrategy[] = [];
  approvals: WorkApproval[] = [];
  pending = new Set<string>();
  batches: ResultsBatch[] = [];
  async getWork(): Promise<WorkResponse> {
    return { strategies: this.strategies, approvals: this.approvals, pendingApprovalStrategyIds: [...this.pending] };
  }
  async postResults(b: ResultsBatch): Promise<void> {
    this.batches.push(b);
    this.approvals = [];
    for (const s of b.states) {
      const ws = this.strategies.find((x) => x.id === s.strategyId);
      if (ws) ws.stateEnvelope = s.envelope;
    }
    for (const s of b.strategyStatus) {
      const ws = this.strategies.find((x) => x.id === s.id);
      if (ws) ws.status = s.status;
    }
    for (const a of b.approvals) this.pending.add(a.strategyId);
  }
  get last() {
    return this.batches.at(-1)!;
  }
}

let keys: EnclaveKeys;
let app: FakeApp;
let market: MockMarket;
let clock: number;
const user = generateX25519();
const wallet = ed25519.utils.randomSecretKey();

function deps(model: DecisionModel = new MockModel("swap")): Deps {
  return {
    keys,
    report: () => report,
    app,
    market,
    executor: new MockExecutor(market),
    testnetReceivers: null,
    model,
    signals: new MockSignals(() => clock),
    now: () => clock,
    evalOverrideMs: 0,
    hasAccessKey: null,
    log: () => {},
  };
}
let report: Awaited<ReturnType<typeof buildReport>>;

function addStrategy(levers: Partial<Levers> = {}, accountId = ACCOUNT): string {
  const id = crypto.randomUUID();
  const payload: StrategyPayload = {
    v: 1,
    strategyId: id,
    accountId: ACCOUNT,
    name: "dip buyer",
    thesis: "Buy SOL dips when sentiment is fearful; take profit at 15%.",
    // These tests exercise SOL specifically, unlike the real default which is testnet-only (USDC/NEAR).
    levers: { ...defaultLevers("balanced"), reserveFloorUsdc: 1000, allowedAssets: [...ASSETS], ...levers },
    receiptPubKey: toB64(user.publicKey),
    createdAt: clock,
  };
  app.strategies.push({ id, accountId, status: "active", envelope: seal(keys.encPublic, aad.strategy(id, accountId), payload), stateEnvelope: null });
  return id;
}

const receipts = (b: ResultsBatch) => b.receipts.map((r) => open(user.secretKey, r.envelope, aad.receipt(r.id), ExecutionReceipt));

const fixed = (d: Partial<AgentDecision>): DecisionModel => ({
  decide: async () => ({
    decision: { action: "SWAP", fromAsset: "USDC", toAsset: "SOL", amountUsd: 100, confidence: 0.9, thesisConditionsMet: [], reasoning: "fixed", ...d },
    attestation: { provider: "mock", modelId: "fixed", chatId: null, signature: null, signingAddress: null, signedText: null },
  }),
});

beforeEach(async () => {
  keys = keysFromRoot(randomBytes(32));
  report = await buildReport(readConfig({ NODE_ENV: "test" }), keys);
  app = new FakeApp();
  market = new MockMarket(null, { walk: false, startingUsdc: 5000, feeBps: 15 });
  clock = Date.parse("2026-12-03T12:00:00Z");
});

describe("tick", () => {
  it("copilot: proposes, waits for a signed approval, then executes", async () => {
    const id = addStrategy();
    await tick(deps());
    const b1 = app.last;
    expect(b1.approvals).toHaveLength(1);
    expect(receipts(b1).map((r) => r.status)).toEqual(["pending_approval"]);
    expect(await market.balances(ACCOUNT)).toMatchObject({ USDC: 5000, SOL: 0 }); // nothing moved yet

    // Snapshot and agent key are sealed / signed for the user.
    const snap = open(user.secretKey, b1.snapshots[0]!.envelope, aad.snapshot(ACCOUNT), AccountSnapshot);
    expect(snap.valueUsd).toBeCloseTo(5000);
    expect(verifyAgentKeyStatement(b1.agentKeys[0]!, report.identityPubKey, ACCOUNT)).toBe(true);

    // A second tick doesn't stack another proposal.
    await tick(deps());
    expect(app.last.approvals).toHaveLength(0);

    // The user opens the approval and signs its hash with their wallet.
    const a = b1.approvals[0]!;
    const approval = open(user.secretKey, a.userEnvelope, aad.approval(a.id), ApprovalRequest);
    const nonce = randomBytes(32);
    const signature = signNep413({ message: approvalMessage(a.id, approval.proposalHash), nonce, recipient: NEP413_RECIPIENT }, wallet);
    app.approvals = [{ id: a.id, strategyId: id, accountId: ACCOUNT, status: "approved", agentEnvelope: a.agentEnvelope, signed: { publicKey: nearPublicKey(ed25519.getPublicKey(wallet)), signature, nonce: toB64(nonce) }, expiresAt: a.expiresAt }];
    app.pending.delete(id);
    clock += 60_000;
    await tick(deps(new MockModel("hold")));
    expect(app.last.approvalUpdates).toEqual([{ id: a.id, status: "executed" }]);
    expect(receipts(app.last).map((r) => r.status)).toContain("simulated");
    const after = await market.balances(ACCOUNT);
    expect(after.USDC).toBeCloseTo(4900);
    expect(after.SOL).toBeGreaterThan(0);
  });

  it("copilot: refuses an approval signed over a different proposal", async () => {
    const id = addStrategy();
    await tick(deps());
    const a = app.last.approvals[0]!;
    const nonce = randomBytes(32);
    const signature = signNep413({ message: approvalMessage(a.id, "0".repeat(64)), nonce, recipient: NEP413_RECIPIENT }, wallet);
    app.approvals = [{ id: a.id, strategyId: id, accountId: ACCOUNT, status: "approved", agentEnvelope: a.agentEnvelope, signed: { publicKey: nearPublicKey(ed25519.getPublicKey(wallet)), signature, nonce: toB64(nonce) }, expiresAt: a.expiresAt }];
    await tick(deps(new MockModel("hold")));
    expect(app.last.approvalUpdates).toEqual([{ id: a.id, status: "failed" }]);
    expect((await market.balances(ACCOUNT)).SOL).toBe(0);
  });

  it("autopilot: executes inside the levers", async () => {
    addStrategy({ autonomy: "autopilot" });
    await tick(deps());
    expect(receipts(app.last).map((r) => r.status)).toEqual(["simulated"]);
    expect((await market.balances(ACCOUNT)).USDC).toBeCloseTo(4900);
  });

  it("autopilot: the $500 hard cap blocks a bigger LLM proposal", async () => {
    addStrategy({ autonomy: "autopilot", maxTradeUsd: 1000 });
    await tick(deps(fixed({ amountUsd: 900 })));
    const [r] = receipts(app.last);
    expect(r!.status).toBe("blocked");
    expect(r!.guardrail!.violations.map((v) => v.rule)).toContain("autopilot_cap");
    expect((await market.balances(ACCOUNT)).USDC).toBe(5000);
  });

  it("holds when the model returns garbage", async () => {
    addStrategy({ autonomy: "autopilot" });
    await tick(deps(new MockModel("garbage")));
    expect(receipts(app.last).map((r) => r.status)).toEqual(["llm_invalid"]);
  });

  it("pauses on the daily drawdown limit", async () => {
    addStrategy({ autonomy: "autopilot" });
    await tick(deps()); // buys 100 USDC of SOL, sets the day's baseline
    market.setPrice("USDC", 0.9); // portfolio drops ~10%, past the 7% balanced limit
    clock += 60_000;
    await tick(deps());
    expect(app.last.strategyStatus).toEqual([{ id: app.strategies[0]!.id, status: "paused" }]);
    expect(receipts(app.last).map((r) => r.status)).toEqual(["paused_drawdown"]);
    clock += 60_000;
    await tick(deps());
    expect(app.last.receipts).toHaveLength(0); // paused: no evaluation
  });

  it("takes profit deterministically on a position it opened", async () => {
    addStrategy({ autonomy: "autopilot", takeProfitPct: 15 });
    await tick(deps());
    market.setPrice("SOL", 165 * 1.2);
    clock += 60_000;
    await tick(deps(new MockModel("hold")));
    const [r] = receipts(app.last);
    expect(r!.status).toBe("simulated");
    expect(r!.proposal).toMatchObject({ fromAsset: "SOL", toAsset: "USDC", source: "take_profit" });
  });

  it("ignores a strategy sealed for a different account than its record", async () => {
    addStrategy({}, "mallory.near"); // payload says alice, record says mallory
    const s = await tick(deps());
    expect(s.unreadable).toBe(1);
    expect(app.last.receipts).toHaveLength(0);
  });

  it("remembers executed trades and shows them to the model, newest first", async () => {
    const id = addStrategy({ autonomy: "autopilot" });
    await tick(deps(fixed({ fromAsset: "USDC", toAsset: "SOL", amountUsd: 100 })));
    clock += 90_000;
    let seen: StrategyState | null = null;
    const spy: DecisionModel = {
      decide: async (input) => {
        seen = structuredClone(input.state);
        return fixed({ fromAsset: "SOL", toAsset: "USDC", amountUsd: 50 }).decide(input);
      },
    };
    await tick(deps(spy));
    expect(seen!.trades).toMatchObject([{ fromAsset: "USDC", toAsset: "SOL" }]);

    const ws = app.strategies.find((s) => s.id === id)!;
    const state = openSym(keys.stateKey, ws.stateEnvelope!, aad.state(id), StrategyState);
    expect(state.trades.map((t) => `${t.fromAsset}->${t.toAsset}`)).toEqual(["USDC->SOL", "SOL->USDC"]);

    const [, user] = buildMessages({ thesis: "x", levers: defaultLevers(), balances: { USDC: 1, NEAR: 1, ETH: 0, SOL: 0 }, prices: { USDC: 1, NEAR: 2, ETH: 0, SOL: 0 }, signals: [], state, now: clock + 30_000 });
    const ctx = JSON.parse(user!.content.split("<market_context>\n")[1]!.split("\n</market_context>")[0]!);
    expect(ctx.recent_trades.map((t: { from: string; to: string }) => `${t.from}->${t.to}`)).toEqual(["SOL->USDC", "USDC->SOL"]);
    expect(ctx.recent_trades[0].seconds_ago).toBe(30);
  });

  it("does not record a trade that was proposed but not executed", async () => {
    const id = addStrategy(); // copilot: proposes only
    await tick(deps());
    const ws = app.strategies.find((s) => s.id === id)!;
    expect(openSym(keys.stateKey, ws.stateEnvelope!, aad.state(id), StrategyState).trades).toEqual([]);
  });

  it("opens state sealed before trade history existed", async () => {
    const id = addStrategy({ autonomy: "autopilot" });
    const legacy = { v: 1, day: null, dayStartValueUsd: null, pausedReason: null, lastEvalAt: null, positions: {} };
    app.strategies.find((s) => s.id === id)!.stateEnvelope = sealSym(keys.stateKey, aad.state(id), legacy);
    const s = await tick(deps());
    expect(s.unreadable).toBe(0);
    expect(receipts(app.last).map((r) => r.status)).toEqual(["simulated"]);
  });
});
