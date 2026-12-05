// The app's store against the real agent loop, in-process. Proves the whole sealed round trip:
// browser seals → app stores → agent opens, decides, seals → browser opens. And that the database
// never holds plaintext.
import { ed25519 } from "@noble/curves/ed25519.js";
import { randomBytes } from "@noble/hashes/utils.js";
import {
  AccountSnapshot,
  ApprovalRequest,
  ExecutionReceipt,
  NEP413_RECIPIENT,
  type StrategyPayload,
  aad,
  approvalMessage,
  defaultLevers,
  generateX25519,
  nearPublicKey,
  open,
  seal,
  signNep413,
  toB64,
} from "@shade/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockExecutor } from "../../agent/src/adapters/execution";
import { MockMarket } from "../../agent/src/adapters/market";
import { MockSignals } from "../../agent/src/adapters/signals";
import { readConfig } from "../../agent/src/config";
import { buildReport } from "../../agent/src/enclave/attestation";
import { keysFromRoot } from "../../agent/src/enclave/keys";
import { MockModel } from "../../agent/src/llm/nearai";
import { type Deps, tick } from "../../agent/src/loop";
import { closeDbForTests, getDb } from "@/lib/server/db";
import { HttpError } from "@/lib/server/http";
import {
  agentWork,
  applyResults,
  decideApproval,
  deleteStrategy,
  getEnclaveReport,
  listApprovals,
  listReceipts,
  getSnapshot,
  saveStrategy,
  setStrategyStatus,
} from "@/lib/server/store";

const ACCOUNT = "alice.near";
const user = generateX25519();
const wallet = ed25519.utils.randomSecretKey();
const keys = keysFromRoot(randomBytes(32));
let deps: Deps;

beforeEach(async () => {
  getDb().prepare("INSERT INTO accounts (account_id, created_at) VALUES (?, ?)").run(ACCOUNT, Date.now());
  const report = await buildReport(readConfig({ NODE_ENV: "test" }), keys);
  const market = new MockMarket(null, { walk: false, startingUsdc: 5000, feeBps: 15 });
  deps = {
    keys,
    report: () => report,
    app: { getWork: async () => agentWork(), postResults: async (b) => applyResults(b) },
    market,
    executor: new MockExecutor(market),
    model: new MockModel("swap"),
    signals: new MockSignals(),
    now: Date.now,
    evalOverrideMs: 0,
    hasAccessKey: null,
    testnetReceivers: null,
    log: () => {},
  };
  // The agent's first push registers the enclave, as on a real boot.
  applyResults({ enclave: report, receipts: [], approvals: [], approvalUpdates: [], states: [], strategyStatus: [], snapshots: [], agentKeys: [], agentFunctionKeys: [] });
});

afterEach(() => closeDbForTests());

function sealStrategy(id = crypto.randomUUID(), accountId = ACCOUNT) {
  const payload: StrategyPayload = {
    v: 1,
    strategyId: id,
    accountId,
    name: "canary-strategy-name",
    thesis: "CANARY-THESIS buy SOL on fear, take profit at 15%",
    levers: { ...defaultLevers("balanced"), reserveFloorUsdc: 1000 },
    receiptPubKey: toB64(user.publicKey),
    createdAt: Date.now(),
  };
  const a = aad.strategy(id, accountId);
  return { id, envelope: seal(keys.encPublic, a, payload), userEnvelope: seal(user.publicKey, a, payload) };
}

describe("store", () => {
  it("refuses envelopes for another account, another record, or an old enclave key", () => {
    const s = sealStrategy();
    expect(() => saveStrategy("mallory.near", s.id, s.envelope, s.userEnvelope)).toThrow(HttpError);
    expect(() => saveStrategy(ACCOUNT, crypto.randomUUID(), s.envelope, s.userEnvelope)).toThrow(HttpError);
    const stale = { ...s.envelope, kid: "0123456789abcdef" };
    expect(() => saveStrategy(ACCOUNT, s.id, stale, s.userEnvelope)).toThrow(/outdated enclave key/);
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    expect(() => setStrategyStatus("mallory.near", s.id, "paused")).toThrow(HttpError);
    expect(() => deleteStrategy("mallory.near", s.id)).toThrow(HttpError);
  });

  it("full copilot round trip through the agent, with no plaintext in the database", async () => {
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    expect(getEnclaveReport()?.report.kid).toBe(keys.kid);

    // Tick 1: the agent proposes.
    await tick(deps);
    const [ap] = listApprovals(ACCOUNT);
    expect(ap?.status).toBe("pending");
    const req = open(user.secretKey, ap!.envelope, aad.approval(ap!.id), ApprovalRequest);
    // Default levers now only allow USDC/NEAR (testnet-friendly), so the mock model picks NEAR.
    expect(req.proposal).toMatchObject({ fromAsset: "USDC", toAsset: "NEAR" });
    const snap = getSnapshot(ACCOUNT)!;
    expect(open(user.secretKey, snap.envelope, aad.snapshot(ACCOUNT), AccountSnapshot).valueUsd).toBeCloseTo(5000);

    // A second tick doesn't stack another proposal while one is pending.
    await tick(deps);
    expect(listApprovals(ACCOUNT)).toHaveLength(1);

    // The user signs; the agent executes on the next tick.
    const nonce = randomBytes(32);
    const signature = signNep413({ message: approvalMessage(req.id, req.proposalHash), nonce, recipient: NEP413_RECIPIENT }, wallet);
    decideApproval(ACCOUNT, ap!.id, "approve", { publicKey: nearPublicKey(ed25519.getPublicKey(wallet)), signature, nonce: toB64(nonce) });
    expect(() => decideApproval(ACCOUNT, ap!.id, "reject", null)).toThrow(/no longer pending/);
    deps.model = new MockModel("hold");
    await tick(deps);
    expect(listApprovals(ACCOUNT)[0]!.status).toBe("executed");
    const statuses = listReceipts(ACCOUNT).map((r) => open(user.secretKey, r.envelope, aad.receipt(r.id), ExecutionReceipt).status);
    expect(statuses).toContain("simulated");
    expect(statuses).toContain("pending_approval");

    // Nothing the user wrote, and no decision, appears anywhere in the database.
    const dump = JSON.stringify(
      ["strategies", "approvals", "receipts", "snapshots", "agent_keys", "enclave"].map((t) => getDb().prepare(`SELECT * FROM ${t}`).all()),
    );
    for (const canary of ["CANARY-THESIS", "canary-strategy-name", "SOL", "USDC", "reasoning", "amountUsd"]) {
      expect(dump).not.toContain(canary);
    }
  });

  it("deleting a strategy removes its approvals and receipts", async () => {
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    await tick(deps);
    expect(listReceipts(ACCOUNT).length).toBeGreaterThan(0);
    deleteStrategy(ACCOUNT, s.id);
    expect(listReceipts(ACCOUNT)).toHaveLength(0);
    expect(listApprovals(ACCOUNT)).toHaveLength(0);
  });
});
