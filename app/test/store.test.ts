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
  buildDigest,
  defaultLevers,
  emptyResults,
  generateX25519,
  nearPublicKey,
  open,
  seal,
  sealSym,
  signNep413,
  toB64,
} from "@shade/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockExecutor } from "../../agent/src/adapters/execution";
import { MockMarket } from "../../agent/src/adapters/market";
import { MockSignals } from "../../agent/src/adapters/signals";
import { MockActivator } from "../../agent/src/adapters/tradingAccount";
import { MockWithdrawer } from "../../agent/src/adapters/withdraw";
import { readConfig } from "../../agent/src/config";
import { buildReport } from "../../agent/src/enclave/attestation";
import { keysFromRoot } from "../../agent/src/enclave/keys";
import { MockModel } from "../../agent/src/llm/model";
import { type Deps, tick } from "../../agent/src/loop";
import { closeDbForTests, getDb } from "@/lib/server/db";
import { HttpError } from "@/lib/server/http";
import {
  RECEIPT_RETENTION_MS,
  ackReceipts,
  agentWork,
  applyResults,
  forgetStrategyMemory,
  clearApprovalHistory,
  restartStrategy,
  pruneReceipts,
  saveStrategyMemory,
  decideApproval,
  deleteStrategy,
  getEnclaveReport,
  listApprovals,
  listReceipts,
  getAgentSolanaDelegate,
  getRecoveryAuthKid,
  getSnapshot,
  saveRecoveryAuth,
  saveWithdrawRequest,
  getWithdrawStatus,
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
    app: { getWork: async () => agentWork(), postResults: async (b) => void applyResults(b) },
    market,
    executor: new MockExecutor(market),
    model: new MockModel("swap"),
    signals: new MockSignals(),
    now: Date.now,
    evalOverrideMs: 0,
    hasAccessKey: null,
    testnetReceivers: null,
    activator: new MockActivator(),
    withdrawer: new MockWithdrawer(),
    log: () => {},
  };
  // The agent's first push registers the enclave, as on a real boot.
  applyResults({ enclave: report, receipts: [], approvals: [], approvalUpdates: [], states: [], strategyStatus: [], snapshots: [], agentKeys: [], agentFunctionKeys: [], agentTradingKeys: [], withdrawals: [], agentSolanaDelegates: [] });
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
    // The short asset names are quoted. The dump is mostly base64 ciphertext, and a bare three-letter
    // canary collides with random base64 about one run in thirteen; a quote character never appears in
    // base64, so quoting removes the false positives without weakening the check — a leak would write
    // these as JSON strings.
    for (const canary of ["CANARY-THESIS", "canary-strategy-name", '"SOL"', '"USDC"', "reasoning", "amountUsd"]) {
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

  it("stores one sealed memory digest per strategy, for the agent only", async () => {
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    const digest = buildDigest(s.id, [], Date.now());
    const env = seal(keys.encPublic, aad.memory(s.id, ACCOUNT), digest);
    expect(() => saveStrategyMemory("mallory.near", s.id, env)).toThrow(HttpError);
    expect(() => saveStrategyMemory(ACCOUNT, s.id, { ...env, aad: aad.memory(crypto.randomUUID(), ACCOUNT) })).toThrow(/different strategy/);
    expect(() => saveStrategyMemory(ACCOUNT, s.id, { ...env, kid: "0123456789abcdef" })).toThrow(/outdated enclave key/);
    expect(() => saveStrategyMemory(ACCOUNT, s.id, { ...env, ct: "A".repeat(20_000) })).toThrow(/too large/);
    saveStrategyMemory(ACCOUNT, s.id, env);
    saveStrategyMemory(ACCOUNT, s.id, env); // overwritten, never appended
    expect(agentWork().strategies[0]!.memoryEnvelope).toEqual(env);
    forgetStrategyMemory(ACCOUNT, s.id);
    expect(agentWork().strategies[0]!.memoryEnvelope).toBeNull();
    // Forget pauses the agent so it can't rebuild what was just cleared; the user resumes it.
    expect(agentWork().strategies[0]!.status).toBe("paused");
  });

  it("a rejection is handled once: one receipt, then it leaves the agent's work", async () => {
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    await tick(deps);
    const [ap] = listApprovals(ACCOUNT);
    decideApproval(ACCOUNT, ap!.id, "reject", null);
    deps.model = new MockModel("hold");
    for (let i = 0; i < 3; i++) await tick(deps);
    const statuses = listReceipts(ACCOUNT).map((r) => open(user.secretKey, r.envelope, aad.receipt(r.id), ExecutionReceipt).status);
    expect(statuses.filter((st) => st === "rejected")).toHaveLength(1);
    expect(agentWork().approvals).toHaveLength(0);
    // The user still sees it as rejected.
    expect(listApprovals(ACCOUNT).find((a) => a.id === ap!.id)?.status).toBe("rejected");
  });

  it("clears finished approvals, keeps pending ones, and only for the caller's own agent", async () => {
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    await tick(deps);
    const [ap] = listApprovals(ACCOUNT);
    expect(ap?.status).toBe("pending");
    decideApproval(ACCOUNT, ap!.id, "reject", null);
    await tick(deps); // the agent proposes again; the new one is pending
    expect(listApprovals(ACCOUNT).map((a) => a.status).sort()).toEqual(["pending", "rejected"]);
    expect(clearApprovalHistory("mallory.near", s.id)).toBe(0);
    expect(clearApprovalHistory(ACCOUNT, s.id)).toBe(1);
    expect(listApprovals(ACCOUNT).map((a) => a.status)).toEqual(["pending"]);
  });

  it("Restart wipes memory, approvals and receipts, pauses, and keeps the brief", async () => {
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    await tick(deps);
    expect(listApprovals(ACCOUNT)).toHaveLength(1);
    expect(listReceipts(ACCOUNT).length).toBeGreaterThan(0);
    expect(() => restartStrategy("mallory.near", s.id)).toThrow(HttpError);
    restartStrategy(ACCOUNT, s.id);
    expect(listApprovals(ACCOUNT)).toHaveLength(0);
    expect(listReceipts(ACCOUNT)).toHaveLength(0);
    const w = agentWork().strategies[0]!;
    expect(w.status).toBe("paused");
    expect(w.stateEnvelope).toBeNull();
    expect(w.envelope).toEqual(s.envelope); // brief and levers untouched
  });

  it("Forget clears the enclave's checkpoint too, and beats the tick already in flight", () => {
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    const stateEnv = sealSym(keys.stateKey, aad.state(s.id), { v: 1, seq: 4 });
    const batch = (envelope: typeof stateEnv) => ({
      enclave: null,
      receipts: [],
      approvals: [],
      approvalUpdates: [],
      states: [{ strategyId: s.id, envelope }],
      strategyStatus: [],
      snapshots: [],
      agentKeys: [],
      agentFunctionKeys: [],
      agentTradingKeys: [],
      withdrawals: [],
      agentSolanaDelegates: [],
    });
    applyResults(batch(stateEnv));
    expect(agentWork().strategies[0]!.stateEnvelope).toEqual(stateEnv);

    // The tick in flight read that checkpoint; the user presses Forget before it reports back.
    forgetStrategyMemory(ACCOUNT, s.id);
    applyResults(batch(stateEnv));
    expect(agentWork().strategies[0]!.stateEnvelope).toBeNull();

    // Serving the cleared state lifts the barrier, so the next tick's checkpoint is kept.
    const fresh = sealSym(keys.stateKey, aad.state(s.id), { v: 1, seq: 1 });
    applyResults(batch(fresh));
    expect(agentWork().strategies[0]!.stateEnvelope).toEqual(fresh);
  });

  it("relays one sealed recovery authorization per account, only for accounts with a strategy", () => {
    const env = seal(keys.encPublic, aad.recovery(ACCOUNT), { anything: "sealed" });
    expect(() => saveRecoveryAuth(ACCOUNT, { ...env, aad: aad.recovery("mallory.near") })).toThrow(/different account/);
    expect(() => saveRecoveryAuth(ACCOUNT, { ...env, kid: "0123456789abcdef" })).toThrow(/outdated enclave key/);
    expect(() => saveRecoveryAuth(ACCOUNT, { ...env, ct: "A".repeat(5_000) })).toThrow(/too large/);
    saveRecoveryAuth(ACCOUNT, env);
    saveRecoveryAuth(ACCOUNT, env); // overwritten, never appended
    expect(getRecoveryAuthKid(ACCOUNT)).toBe(env.kid);
    // No strategy yet: the agent has no reason to see it.
    expect(agentWork().recoveryAuths).toEqual([]);
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    expect(agentWork().recoveryAuths).toEqual([{ accountId: ACCOUNT, envelope: env }]);
  });

  it("relays a withdrawal request even for an account with no strategy, and retires it when done", () => {
    const env = seal(keys.encPublic, aad.withdraw(ACCOUNT), { anything: "sealed" });
    const requestId = "11111111-2222-4333-8444-555555555555";
    expect(() => saveWithdrawRequest(ACCOUNT, requestId, { ...env, aad: aad.withdraw("mallory.near") })).toThrow(/different account/);
    expect(() => saveWithdrawRequest(ACCOUNT, requestId, { ...env, kid: "0123456789abcdef" })).toThrow(/outdated enclave key/);
    expect(() => saveWithdrawRequest(ACCOUNT, requestId, { ...env, ct: "A".repeat(5_000) })).toThrow(/too large/);

    saveWithdrawRequest(ACCOUNT, requestId, env);
    saveWithdrawRequest(ACCOUNT, requestId, env); // overwritten, never appended
    // Unlike a recovery authorization, this must reach the agent with no strategy on the account:
    // someone withdrawing has often deleted theirs, and that must not strand their funds.
    expect(agentWork().withdrawRequests).toEqual([{ accountId: ACCOUNT, requestId, envelope: env }]);
    expect(getWithdrawStatus(ACCOUNT)).toMatchObject({ requestId, status: "pending" });

    // A report about a request we no longer hold is ignored.
    applyResults({ ...emptyResults(), withdrawals: [{ accountId: ACCOUNT, requestId: "99999999-2222-4333-8444-555555555555", status: "done", note: "" }] });
    expect(getWithdrawStatus(ACCOUNT)).toMatchObject({ status: "pending" });

    applyResults({ ...emptyResults(), withdrawals: [{ accountId: ACCOUNT, requestId, status: "pending", note: "Sent your USDC back." }] });
    expect(getWithdrawStatus(ACCOUNT)).toMatchObject({ status: "pending", note: "Sent your USDC back." });

    applyResults({ ...emptyResults(), withdrawals: [{ accountId: ACCOUNT, requestId, status: "done", note: "Withdrawal complete." }] });
    expect(getWithdrawStatus(ACCOUNT)).toBeNull();
    expect(agentWork().withdrawRequests).toEqual([]);
  });

  it("prunes only receipts the owner's browser acknowledged, after the retention window", async () => {
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    deps.model = new MockModel("hold");
    await tick(deps);
    await tick(deps);
    const [a, b] = listReceipts(ACCOUNT);
    expect(ackReceipts("mallory.near", [a!.id, b!.id])).toBe(0);
    expect(ackReceipts(ACCOUNT, [a!.id])).toBe(1);
    expect(ackReceipts(ACCOUNT, [a!.id])).toBe(0); // repeats are harmless

    expect(pruneReceipts(Date.now())).toBe(0); // still inside the window
    expect(pruneReceipts(Date.now() + RECEIPT_RETENTION_MS + 1000)).toBe(1);
    expect(listReceipts(ACCOUNT).map((r) => r.id)).toEqual([b!.id]);
  });

  it("lists every known account so the agent can publish a delegate before any strategy exists", () => {
    // ACCOUNT was created in beforeEach but has no strategy.
    expect(agentWork().knownAccounts).toEqual([ACCOUNT]);
    expect(agentWork().strategies).toEqual([]);
  });

  it("an error snapshot (onlyIfAbsent) fills in for a new account but never overwrites a good one", () => {
    const good = seal(keys.encPublic, aad.snapshot(ACCOUNT), { any: "good" });
    const err = seal(keys.encPublic, aad.snapshot(ACCOUNT), { any: "error" });
    // No snapshot yet: the error snapshot fills in.
    applyResults({ ...emptyResults(), snapshots: [{ accountId: ACCOUNT, envelope: err, onlyIfAbsent: true }] });
    expect(getSnapshot(ACCOUNT)!.envelope).toEqual(err);
    // A good snapshot overwrites it.
    applyResults({ ...emptyResults(), snapshots: [{ accountId: ACCOUNT, envelope: good }] });
    expect(getSnapshot(ACCOUNT)!.envelope).toEqual(good);
    // A later error snapshot does NOT overwrite the good one.
    applyResults({ ...emptyResults(), snapshots: [{ accountId: ACCOUNT, envelope: err, onlyIfAbsent: true }] });
    expect(getSnapshot(ACCOUNT)!.envelope).toEqual(good);
  });

  it("keeps the enclave's latest Solana delegate statement per account", () => {
    expect(getAgentSolanaDelegate(ACCOUNT)).toBeNull();
    const delegate = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    const stmt = { accountId: ACCOUNT, delegate, signature: toB64(randomBytes(64)) };
    applyResults({ ...emptyResults(), agentSolanaDelegates: [stmt] });
    expect(getAgentSolanaDelegate(ACCOUNT)).toEqual(stmt);
    const next = { ...stmt, delegate: "51iACfQPTY354hyL4z8ythieAw1TLhEPMG16aad3ivEv" };
    applyResults({ ...emptyResults(), agentSolanaDelegates: [next] });
    expect(getAgentSolanaDelegate(ACCOUNT)).toEqual(next);
  });

  it("applying the same batch twice is harmless", async () => {
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    let batch: Parameters<typeof applyResults>[0] | null = null;
    await tick({ ...deps, app: { getWork: async () => agentWork(), postResults: async (b) => void (batch = b) } });
    applyResults(batch!);
    applyResults(batch!);
    expect(listReceipts(ACCOUNT)).toHaveLength(1);
    expect(listApprovals(ACCOUNT)).toHaveLength(1);
  });
});

describe("agentWork: only what changed since the agent's cursor", () => {
  const ids = (xs: { id: string }[] | undefined) => (xs ?? []).map((x) => x.id).sort();
  const stateBatch = (strategyId: string, seq: number) => ({
    ...emptyResults(),
    enclave: null,
    states: [{ strategyId, envelope: sealSym(keys.stateKey, aad.state(strategyId), { v: 1, seq }) }],
  });

  it("sends strategies changed since the cursor in full, the rest as {id, rev}, and a deleted one in neither", () => {
    const [a, b, c] = [sealStrategy(), sealStrategy(), sealStrategy()];
    for (const s of [a, b, c]) saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    const full = agentWork();
    expect(ids(full.strategies)).toEqual(ids([a, b, c]));
    expect(full.unchanged).toEqual([]);
    const cursor = full.cursor!;

    // Nothing changed: no sealed blob goes over the wire.
    const quiet = agentWork(cursor);
    expect(quiet.strategies).toEqual([]);
    expect(ids(quiet.unchanged)).toEqual(ids([a, b, c]));
    expect(quiet.cursor).toBe(cursor);

    applyResults(stateBatch(a.id, 1)); // the agent's checkpoint
    saveStrategyMemory(ACCOUNT, b.id, seal(keys.encPublic, aad.memory(b.id, ACCOUNT), buildDigest(b.id, [], Date.now())));
    deleteStrategy(ACCOUNT, c.id);
    const delta = agentWork(cursor);
    expect(ids(delta.strategies)).toEqual(ids([a, b]));
    expect(delta.unchanged).toEqual([]);
    expect(delta.cursor).toBeGreaterThan(cursor);

    // Setting a status it already has changes nothing, so it moves nothing.
    setStrategyStatus(ACCOUNT, a.id, "active");
    expect(agentWork(delta.cursor).strategies).toEqual([]);
    setStrategyStatus(ACCOUNT, a.id, "paused");
    expect(ids(agentWork(delta.cursor).strategies)).toEqual([a.id]);
  });

  it("a cursor ahead of the app's (restored or reset database) gets everything in full", () => {
    const s = sealStrategy();
    saveStrategy(ACCOUNT, s.id, s.envelope, s.userEnvelope);
    const w = agentWork(agentWork().cursor! + 50);
    expect(ids(w.strategies)).toEqual([s.id]);
    expect(w.unchanged).toEqual([]);
  });

  it("never hands a deleted strategy's revision to the next change", () => {
    const [a, b] = [sealStrategy(), sealStrategy()];
    saveStrategy(ACCOUNT, a.id, a.envelope, a.userEnvelope);
    saveStrategy(ACCOUNT, b.id, b.envelope, b.userEnvelope); // b holds the newest revision
    const cursor = agentWork().cursor!;
    deleteStrategy(ACCOUNT, b.id);
    applyResults(stateBatch(a.id, 1));
    expect(ids(agentWork(cursor).strategies)).toEqual([a.id]);
  });

  it("the agent's cache over deltas: same ticks, and Forget still beats the tick in flight", async () => {
    const { WorkCache } = await import("../../agent/src/workCache");
    const cache = new WorkCache();
    const served: number[] = [];
    deps.app = {
      getWork: () =>
        cache.get(async (since) => {
          const w = agentWork(since ?? undefined);
          served.push(w.strategies.length);
          return w;
        }),
      postResults: async (b) => void applyResults(b),
    };
    deps.model = new MockModel("hold");
    const [a, b] = [sealStrategy(), sealStrategy()];
    saveStrategy(ACCOUNT, a.id, a.envelope, a.userEnvelope);
    saveStrategy(ACCOUNT, b.id, b.envelope, b.userEnvelope);
    expect((await tick(deps)).evaluated).toBe(2); // full fetch
    expect((await tick(deps)).evaluated).toBe(2); // both checkpoints came back in full
    deps.evalOverrideMs = 60 * 60_000; // not due from here: no new checkpoints
    expect((await tick(deps)).strategies).toBe(2); // carries the second tick's two checkpoints
    expect((await tick(deps)).strategies).toBe(2); // nothing changed: only references are sent
    expect(served).toEqual([2, 2, 2, 0]);

    // Forget: the cleared row is sent in full, which is what lifts the barrier.
    forgetStrategyMemory(ACCOUNT, a.id);
    const s = await tick(deps);
    expect(s.strategies).toBe(2);
    expect(served.at(-1)).toBe(1);
    expect(agentWork().strategies.find((x) => x.id === a.id)!.stateEnvelope).toBeNull();
  });
});
