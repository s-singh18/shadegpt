// One tick of the Shade Agent. Runs on a fixed, jittered schedule for everyone, so traffic never
// reveals any one user's activity. Per tick:
//   1. pull sealed work from the app
//   2. act on copilot approvals the users decided (verify signature → re-quote → re-check → execute)
//   3. evaluate each strategy: drawdown → trade limit → take-profit/stop-loss rules (every tick)
//      → interval gate (with hold backoff) → free pre-check → LLM → quote → guardrails
//      → copilot approval or autopilot execution
//   4. seal receipts, approvals, snapshots and state, and push them back in one batch
// Nothing user-specific is logged. Logs carry counts only.
import {
  APPROVAL_TTL_MS,
  ASSETS,
  type AgentDecision,
  type Asset,
  type Chain,
  type Amounts,
  ApprovalRequest,
  type AttestationReport,
  type AttestationRef,
  type ExecutionReceipt,
  type GuardrailResult,
  type LlmAttestation,
  MemoryDigest,
  NEP413_RECIPIENT,
  type QuoteFacts,
  type ReceiptStatus,
  type ResultsBatch,
  type SignalReading,
  StrategyPayload,
  type TradeProposal,
  type WorkApproval,
  type WorkStrategy,
  aad,
  approvalMessage,
  autopilotNeedsLimit,
  canonicalJson,
  drawdownBreached,
  externalFlowUsd,
  moveBaselineForFlow,
  effectiveMaxTradeUsd,
  emptyResults,
  fromB64,
  fromBaseUnits,
  open,
  openSym,
  portfolioValueUsd,
  proposalHash,
  seal,
  sealSym,
  sha256Hex,
  RecoveryAuth,
  WithdrawRequest,
  signAgentKeyStatement,
  signAgentSolanaDelegateStatement,
  signAgentTradingKeyStatement,
  validateDecision,
  verifyWalletSignature,
  zeroAmounts,
} from "@shade/shared";
import { z } from "zod";
import type { CreditMeter } from "./credits";
import type { AppClient } from "./appClient";
import type { Executor, ExecutionResult } from "./adapters/execution";
import { BalanceUnreadableError, type Market, type Quote } from "./adapters/market";
import type { Signals } from "./adapters/signals";
import type { ActivationOutcome, Activator } from "./adapters/tradingAccount";
import { type WithdrawOutcome, type Withdrawer, withdrawNote, withdrawStatusOf } from "./adapters/withdraw";
import { forEachByKey } from "./concurrency";
import type { EnclaveKeys } from "./enclave/keys";
import { type LpDeps, evaluateLp } from "./lp/evaluate";
import { type PerpDeps, evaluatePerp } from "./perp/evaluate";
import type { DecisionModel } from "./llm/model";
import { shownHoldingUsd } from "./llm/prompt";
import {
  NOTE_HISTORY_LIMIT,
  OUTCOME_HISTORY_LIMIT,
  type Outcome,
  StrategyState,
  TRADE_HISTORY_LIMIT,
  type Trade,
  freshState,
  tradesOn,
  utcDay,
} from "./state";

export { tradesOn };

export interface Deps {
  /**
   * Decides how a Copilot approval's wallet signature is checked, which key signs trades, and which
   * key statements are published. main.ts always sets it from CHAIN; unset (tests) means NEAR.
   */
  chain?: Chain;
  keys: EnclaveKeys;
  report: () => AttestationReport;
  app: AppClient;
  market: Market;
  executor: Executor;
  model: DecisionModel;
  signals: Signals;
  now: () => number;
  /**
   * How many accounts' strategies are evaluated at once (TICK_CONCURRENCY). Strategies on one
   * account always run one after another (concurrency.ts). Unset means 1: the sequential loop.
   */
  concurrency?: number;
  /** Dev: evaluate every strategy at this interval instead of its evalIntervalMin. */
  evalOverrideMs: number | null;
  /** On-chain check that an approval's signing key belongs to the account. null = skip (dev). */
  hasAccessKey: ((accountId: string, publicKey: string) => Promise<boolean>) | null;
  /** Contracts needing a scoped agent key (testnet mode); null in mock/live mode. */
  testnetReceivers: string[] | null;
  /** Adds the user's recovery key to their trading account (testnet); a mock elsewhere. */
  activator: Activator;
  /** Sweeps a trading account back to its owner on the user's signed request (testnet); a mock elsewhere. */
  withdrawer: Withdrawer;
  /** shade_pool's epoch keeper, run once per tick when set. Its outcome is logged, never user data. */
  keeper?: { tick(): Promise<string> } | null;
  /** LP strategies: the venue, the pool stats and the custody mode. Unset: an LP strategy is held with a receipt. */
  lp?: LpDeps | null;
  /** Perp strategies: the venue, the hourly candles and the custody mode. Unset: a perp strategy is held with a receipt. */
  perp?: PerpDeps | null;
  /** The AI allowance; null or unset when it is off. Gates only the model call, never an exit. */
  credits?: CreditMeter | null;
  log: (msg: string) => void;
  /**
   * Results that failed to reach the app, resent on the next tick (our version of a
   * checkpointer's pending writes). RAM only: a restart drops it. Omit to disable retries.
   */
  outbox?: Outbox;
}

/** At most one undelivered batch, merged into the next tick's batch. */
export interface Outbox {
  pending: ResultsBatch | null;
  /** Each pending state's strategy envelope ciphertext: an edit since then discards that state. */
  envelopes?: Record<string, string>;
}

/** Bounds the outbox while the app is unreachable: the oldest receipts are dropped first. */
export const OUTBOX_RECEIPT_LIMIT = 1000;

export interface TickSummary {
  strategies: number;
  unreadable: number;
  evaluated: number;
  receipts: number;
  approvalsCreated: number;
  approvalsHandled: number;
  /** Strategies whose checkpoint was older than the browser's memory digest (possible rollback). */
  staleState: number;
  /** Due evaluations that skipped the model because nothing had moved. */
  skipped: number;
  /** Trading-account activation outcomes, counted per kind. Counts only: never which account. */
  activation: Partial<Record<ActivationOutcome, number>>;
  /** Withdrawal outcomes, counted per kind. Counts only: never which account, never an amount. */
  withdrawals: Partial<Record<WithdrawOutcome, number>>;
  /**
   * Evaluations that threw, counted per error class (Error, TypeError, …). Counts only: the message
   * can carry amounts, so it goes only into the receipt, which is sealed to the owner.
   */
  evalErrors: Record<string, number>;
  /** shade_pool keeper outcome this tick (pool-wide, no user data), when a keeper runs. */
  keeper?: string;
}

interface Opened {
  work: WorkStrategy;
  payload: StrategyPayload;
  state: StrategyState;
  receiptPub: Uint8Array;
  dirty: boolean;
  /** The browser's long-term digest, or null when none was uploaded or it failed to open. */
  memory: MemoryDigest | null;
  /** Set when the checkpoint was older than the digest; repaired, and this evaluation holds. */
  stale: boolean;
}

const AgentApproval = z.object({ approval: ApprovalRequest });

/** Past this many holds in a row, each further hold doubles the evaluation interval... */
export const HOLD_BACKOFF_AFTER = 5;
/** ...up to this multiple of the strategy's own interval. */
export const HOLD_BACKOFF_MAX = 8;
/** A price move (in %) since the last model run that counts as news: no backoff, no skip. */
export const MATERIAL_MOVE_PCT = 1;
/** A skipping strategy still runs the model at least once per this many (backed-off) intervals. */
export const PRECHECK_FORCE_AFTER = 4;
/** Guardrail refusals in a row after which the agent stands down: each one costs a model call and a quote. */
export const STAND_DOWN_AFTER_BLOCKED = 10;
/** Failed executions in a row after which the agent stands down: on chain, each one can cost gas. */
export const STAND_DOWN_AFTER_FAILED = 3;

export async function tick(d: Deps): Promise<TickSummary> {
  const now = d.now();
  const work = await d.app.getWork();
  const report = d.report();
  const out: ResultsBatch = emptyResults();
  out.enclave = report;
  const summary: TickSummary = {
    strategies: work.strategies.length,
    unreadable: 0,
    evaluated: 0,
    receipts: 0,
    approvalsCreated: 0,
    approvalsHandled: 0,
    staleState: 0,
    skipped: 0,
    activation: {},
    withdrawals: {},
    evalErrors: {},
  };
  // Last tick's batch, if it never reached the app. Taken now; merged into this batch at the end.
  const prev = d.outbox?.pending ?? null;
  const prevEnvelopes = d.outbox?.envelopes ?? {};
  if (d.outbox) {
    d.outbox.pending = null;
    d.outbox.envelopes = {};
  }
  const prevStates = new Map((prev?.states ?? []).map((s) => [s.strategyId, s.envelope]));
  const prevHandled = new Set((prev?.approvalUpdates ?? []).map((u) => u.id));

  /** Strategies the agent paused itself during this tick. */
  const stoodDown = new Set<string>();

  // ---- open every strategy ------------------------------------------------------------------
  const opened = new Map<string, Opened>();
  for (const ws of work.strategies) {
    try {
      const payload = open(d.keys.encSecret, ws.envelope, aad.strategy(ws.id, ws.accountId), StrategyPayload);
      if (payload.strategyId !== ws.id || payload.accountId !== ws.accountId) throw new Error("payload/record mismatch");
      let state = ws.stateEnvelope ? openSym(d.keys.stateKey, ws.stateEnvelope, aad.state(ws.id), StrategyState) : freshState();
      // An undelivered checkpoint from last tick is newer than the app's copy.
      const pending = prevStates.get(ws.id);
      if (pending && prevEnvelopes[ws.id] === ws.envelope.ct) {
        try {
          const p = openSym(d.keys.stateKey, pending, aad.state(ws.id), StrategyState);
          if (!ws.stateEnvelope || (p.epoch === state.epoch && p.seq > state.seq)) state = p;
        } catch {
          // ours, so this shouldn't happen; keep the app's copy
        }
      }
      if (!state.epoch) state.epoch = crypto.randomUUID();
      const memory = openMemory(ws);
      const o: Opened = { work: ws, payload, state, receiptPub: fromB64(payload.receiptPubKey), dirty: false, memory, stale: false };
      if (memory && memory.stateEpoch === state.epoch && memory.lastSeq > state.seq) repairStale(o, memory);
      // Bump the checkpoint now: receipts from this tick carry the seq the state is written with.
      state.seq++;
      opened.set(ws.id, o);
    } catch {
      summary.unreadable++; // sealed to an old enclave key, or tampered with: nothing we can do
    }
  }

  function openMemory(ws: WorkStrategy): MemoryDigest | null {
    if (!ws.memoryEnvelope) return null;
    try {
      const m = open(d.keys.encSecret, ws.memoryEnvelope, aad.memory(ws.id, ws.accountId), MemoryDigest);
      return m.strategyId === ws.id ? m : null;
    } catch {
      return null; // long-term memory is advisory: a bad digest never blocks the strategy
    }
  }

  // The app served a checkpoint older than one the browser has already seen in a receipt: a
  // restored backup, or a rollback. Adopt the browser's counters (they only ever go up), move
  // the seq past it, and hold this evaluation so the receipt explains what happened.
  // Limitations: the app could also replay an old digest, or serve no state at all (which looks
  // like an edit and starts a new epoch). Only an enclave-held monotonic counter would close
  // those. Guardrails never depend on memory, so the worst case is a model with a stale count.
  function repairStale(o: Opened, memory: MemoryDigest): void {
    o.state.seq = memory.lastSeq;
    o.state.lifetimeTrades = Math.max(o.state.lifetimeTrades, memory.lifetime.trades);
    o.stale = true;
    o.dirty = true;
    summary.staleState++;
  }

  // ---- per-tick market data, fetched once per account ---------------------------------------
  // The promise is shared, so strategies evaluated concurrently make one price read, not one each.
  // A failed read is forgotten, so a later caller retries it as the sequential loop did.
  let prices: Promise<Amounts> | null = null;
  const getPrices = () =>
    (prices ??= d.market.prices().catch((e: unknown) => {
      prices = null;
      throw e;
    }));
  const balanceCache = new Map<string, Amounts>();
  /** Reads the batch found unreadable (shade_pool: agent copy not re-sealed yet). Thrown as is. */
  const unreadable = new Map<string, BalanceUnreadableError>();
  const getBalances = async (accountId: string) => {
    const u = unreadable.get(accountId);
    if (u) throw u;
    let b = balanceCache.get(accountId);
    if (!b) {
      b = await d.market.balances(accountId);
      balanceCache.set(accountId, b);
    }
    return b;
  };
  // Every account is read this tick (the snapshot pass alone reads each one), so read them all now
  // in as few RPC calls as the market allows. An account the batch failed is read alone later,
  // and a failed batch just leaves every account to its own read.
  const accountIds = [...new Set([...opened.values()].map((o) => o.work.accountId))];
  if (d.market.balancesMany && accountIds.length) {
    try {
      for (const [id, b] of await d.market.balancesMany(accountIds)) {
        if (b instanceof BalanceUnreadableError) unreadable.set(id, b);
        else if (!(b instanceof Error)) balanceCache.set(id, b);
      }
    } catch {
      // fall back to one read per account
    }
  }

  const attestation = (llm: LlmAttestation | null): AttestationRef => ({
    mode: report.mode,
    measurementHash: report.measurementHash,
    quoteHash: report.quoteHash,
    llm,
  });

  const addReceipt = (o: Opened, r: Omit<ExecutionReceipt, "v" | "id" | "strategyId" | "at" | "stateSeq" | "stateEpoch">) => {
    const id = crypto.randomUUID();
    const receipt: ExecutionReceipt = { v: 1, id, strategyId: o.work.id, at: d.now(), ...r, stateSeq: o.state.seq, stateEpoch: o.state.epoch };
    o.dirty = true; // every receipt's stateSeq must match a checkpoint that is actually written
    out.receipts.push({ id, strategyId: o.work.id, envelope: seal(o.receiptPub, aad.receipt(id), receipt), attestationHash: report.quoteHash });
    summary.receipts++;
  };

  const base_ = (o: Opened, valueUsd: number, signals: SignalReading[] = []) => ({
    decision: null as AgentDecision | null,
    proposal: null as TradeProposal | null,
    quote: null as Quote | null,
    guardrail: null as GuardrailResult | null,
    intentHash: null as string | null,
    signals,
    portfolioValueUsd: valueUsd,
    note: null as string | null,
    attestation: attestation(null),
  });

  const quoteFor = async (o: Opened, from: TradeProposal["fromAsset"], to: TradeProposal["toAsset"], amountUsd: number, px: Amounts): Promise<Quote | null> => {
    if (from === to || !(px[from] > 0) || !(amountUsd > 0)) return null;
    try {
      return await d.market.quote({
        accountId: o.work.accountId,
        fromAsset: from,
        toAsset: to,
        amountIn: amountUsd / px[from],
        slippageBps: o.payload.levers.maxSlippageBps,
        execution: o.payload.levers.execution,
        dry: true,
      });
    } catch {
      return null; // guardrails will refuse with quote_missing
    }
  };

  const facts = (q: Quote | null): QuoteFacts | null =>
    q && { fromAsset: q.fromAsset, toAsset: q.toAsset, amountInUsd: q.amountInUsd, amountOutUsd: q.amountOutUsd, expiresAt: q.expiresAt };

  const execute = async (o: Opened, proposal: TradeProposal, quote: Quote): Promise<ExecutionResult> => {
    // On Solana the agent signs as the vault's delegate; on NEAR with its per-account agent key.
    const signingKey = d.chain === "solana" ? d.keys.solanaDelegateFor(o.work.accountId) : d.keys.agentKeyFor(o.work.accountId);
    const result = await d.executor.execute({ accountId: o.work.accountId, agentKey: signingKey, proposal, quote });
    if (movedBalances(result)) {
      applyFill(o.state, quote);
      balanceCache.delete(o.work.accountId);
    }
    // A simulated trade counts toward the trade limits exactly as a real one would, so a dry run
    // (EXECUTION_ENABLED=0) stops where mainnet would. Only a real fill moves positions.
    if (countsAsTrade(result)) {
      const at = d.now();
      const day = utcDay(at);
      const before = tradesOn(o.state, day);
      recordTrade(o.state, { at, fromAsset: proposal.fromAsset, toAsset: proposal.toAsset, amountUsd: quote.amountInUsd });
      o.state.lifetimeTrades++;
      o.state.tradesToday = before + 1;
      o.state.tradesDay = day;
      o.state.lastTradeAt = at;
      o.state.consecutiveHolds = 0;
      o.state.consecutiveBlocked = 0;
      o.state.consecutiveFailed = 0;
      o.dirty = true;
    } else if (result.status === "failed") {
      o.state.consecutiveFailed++;
      o.dirty = true;
    }
    return result;
  };

  // ---- copilot approvals the user decided ---------------------------------------------------
  for (const wa of work.approvals) {
    // Handled last tick, but the update never reached the app: don't execute it twice.
    if (prevHandled.has(wa.id)) continue;
    const status = await handleApproval(wa);
    // "retry" means market data was unreadable, decided before anything was executed. Push no
    // update: the approval stays open and this tick is simply skipped for it.
    if (status === "retry") continue;
    summary.approvalsHandled++;
    out.approvalUpdates.push({ id: wa.id, status });
  }

  async function handleApproval(wa: WorkApproval): Promise<"executed" | "failed" | "rejected" | "expired" | "retry"> {
    let approval: ApprovalRequest;
    try {
      approval = openSym(d.keys.stateKey, wa.agentEnvelope, aad.approvalAgent(wa.id), AgentApproval).approval;
    } catch {
      return "failed";
    }
    const o = opened.get(wa.strategyId);
    if (!o || approval.accountId !== wa.accountId || approval.strategyId !== wa.strategyId || o.work.accountId !== wa.accountId) return "failed";
    // Read before anything is executed, so bailing out here can never leave a half-done trade.
    let px: Amounts;
    let balances: Amounts;
    try {
      px = await getPrices();
      balances = await getBalances(o.work.accountId);
    } catch {
      return "retry";
    }
    const value = portfolioValueUsd(balances, px);
    const r = { ...base_(o, value), proposal: approval.proposal };

    const p = approval.proposal;
    if (wa.status === "rejected") {
      recordOutcome(o, "rejected", p, "rejected_by_user");
      addReceipt(o, { ...r, status: "rejected", note: "You rejected this trade." });
      return "rejected";
    }
    if (d.now() > approval.expiresAt) {
      recordOutcome(o, "expired", p, "approved_too_late");
      addReceipt(o, { ...r, status: "expired", note: "Approved after the proposal expired." });
      return "expired";
    }

    // The signature must be this account's wallet over exactly this proposal.
    const hash = proposalHash(approval.proposal, approval.id, approval.strategyId);
    let sigOk = false;
    if (wa.signed && hash === approval.proposalHash) {
      sigOk = verifyWalletSignature(
        d.chain ?? "near",
        { message: approvalMessage(approval.id, hash), nonce: fromB64(wa.signed.nonce), recipient: NEP413_RECIPIENT, accountId: wa.accountId },
        wa.signed,
      );
      if (sigOk && d.hasAccessKey) sigOk = await d.hasAccessKey(wa.accountId, wa.signed.publicKey);
    }
    if (!sigOk) {
      recordOutcome(o, "failed", p, "bad_signature");
      addReceipt(o, { ...r, status: "failed", note: "Approval signature did not verify for this account." });
      return "failed";
    }

    // Approved ≠ allowed: everything is checked again against current balances, prices and levers.
    if (o.work.status !== "active" || o.state.pausedReason) {
      recordOutcome(o, "blocked", p, "paused");
      addReceipt(o, { ...r, status: "blocked", note: "Strategy is paused." });
      return "failed";
    }
    const quote = await quoteFor(o, p.fromAsset, p.toAsset, p.amountUsd, px);
    const decision = proposalDecision(p);
    const guardrail = validateDecision(decision, {
      levers: o.payload.levers,
      balances,
      prices: px,
      paused: false,
      dayStartValueUsd: o.state.dayStartValueUsd,
      quote: facts(quote),
      requireQuote: true,
      now: d.now(),
      ...frequency(o, d.now(), p.source !== "llm"),
    });
    if (!guardrail.ok || !guardrail.trade || !quote) {
      recordOutcome(o, "blocked", p, blockReason(guardrail));
      addReceipt(o, { ...r, decision, quote, guardrail, status: "blocked", note: "Approved, but the guardrails refused it at execution time." });
      noteBlocked(o, guardrail, value);
      return "failed";
    }
    const proposal = { ...p, amountIn: guardrail.trade.amountIn };
    const result = await execute(o, proposal, quote);
    if (result.status === "failed") recordOutcome(o, "failed", proposal, result.reason ?? "execution_failed");
    addReceipt(o, {
      ...r,
      decision,
      proposal,
      quote,
      guardrail,
      status: result.status,
      intentHash: result.intentHash,
      note: result.note,
      tradeRecorded: countsAsTrade(result),
    });
    noteFailed(o, result, value);
    return result.status === "failed" ? "failed" : "executed";
  }

  // ---- evaluate strategies ------------------------------------------------------------------
  // Include approvals created last tick that never reached the app: one open proposal at a time.
  const pending = new Set([...work.pendingApprovalStrategyIds, ...(prev?.approvals ?? []).map((a) => a.strategyId)]);
  const today = utcDay(now);

  // Up to d.concurrency accounts at once; one account's strategies in order (see concurrency.ts).
  await forEachByKey(opened.values(), (o) => o.work.accountId, d.concurrency ?? 1, async (o) => {
    try {
      if (o.payload.lp) await evaluateLpStrategy(o);
      else if (o.payload.perp) await evaluatePerpStrategy(o);
      else await evaluate(o);
    } catch (e) {
      if (e instanceof BalanceUnreadableError) {
        // Nothing to evaluate until the balance is readable. Say why once per eval interval, not
        // every tick, and never ask the model about a balance it would see as empty.
        const base = d.evalOverrideMs ?? o.payload.levers.evalIntervalMin * 60_000;
        if (o.state.lastEvalAt !== null && now - o.state.lastEvalAt < base) return;
        addReceipt(o, { ...base_(o, 0), status: "error", note: e.message });
        o.state.lastEvalAt = now;
        o.dirty = true;
        return;
      }
      const kind = e instanceof Error ? e.name : typeof e;
      summary.evalErrors[kind] = (summary.evalErrors[kind] ?? 0) + 1;
      const value = await safeValue(o);
      addReceipt(o, { ...base_(o, value), status: "error", note: evalFailedNote(e) });
      o.state.lastEvalAt = now;
      o.dirty = true;
    }
  });

  async function safeValue(o: Opened): Promise<number> {
    try {
      return portfolioValueUsd(await getBalances(o.work.accountId), await getPrices());
    } catch {
      return 0;
    }
  }

  /** An LP strategy: its own path (lp/evaluate.ts). It never reaches the swap prompt. */
  async function evaluateLpStrategy(o: Opened): Promise<void> {
    if (o.work.status === "paused" || stoodDown.has(o.work.id)) return;
    if (o.state.pausedReason) {
      // Resumed by the user after the agent paused it.
      o.state.pausedReason = null;
      o.state.consecutiveBlocked = 0;
      o.state.consecutiveFailed = 0;
      o.dirty = true;
    }
    const lp = o.payload.lp!;
    if (!d.lp) {
      const base = d.evalOverrideMs ?? o.payload.levers.evalIntervalMin * 60_000;
      if (o.state.lastEvalAt !== null && now - o.state.lastEvalAt < base) return;
      o.state.lastEvalAt = now;
      addReceipt(o, { ...base_(o, 0), status: "error", note: "This agent has no LP venue configured (LP_VENUE); holding." });
      return;
    }
    const pendingBefore = o.state.lp?.pendingSignature ?? null;
    const ran = await evaluateLp(
      {
        accountId: o.work.accountId,
        config: lp,
        thesis: o.payload.thesis,
        state: o.state,
        now,
        intervalMs: d.evalOverrideMs ?? o.payload.levers.evalIntervalMin * 60_000,
        signer: d.keys.solanaLpWalletFor(o.work.accountId),
        addReceipt: (r) => addReceipt(o, { ...base_(o, r.portfolioValueUsd), ...r }),
        standDown: (reason, status, note, value) => standDown(o, reason, status, value, note),
      },
      d.lp,
    );
    if (ran || (o.state.lp?.pendingSignature ?? null) !== pendingBefore) o.dirty = true;
    if (ran) summary.evaluated++;
  }

  /** A perp strategy: its own path (perp/evaluate.ts). It never reaches the swap prompt. */
  async function evaluatePerpStrategy(o: Opened): Promise<void> {
    if (o.work.status === "paused" || stoodDown.has(o.work.id)) return;
    if (o.state.pausedReason) {
      // Resumed by the user after the agent paused it.
      o.state.pausedReason = null;
      o.state.consecutiveBlocked = 0;
      o.state.consecutiveFailed = 0;
      o.dirty = true;
    }
    const perp = o.payload.perp!;
    if (!d.perp) {
      const base = d.evalOverrideMs ?? o.payload.levers.evalIntervalMin * 60_000;
      if (o.state.lastEvalAt !== null && now - o.state.lastEvalAt < base) return;
      o.state.lastEvalAt = now;
      addReceipt(o, { ...base_(o, 0), status: "error", note: "This agent has no perp venue configured (PERP_VENUE); holding." });
      return;
    }
    const pendingBefore = o.state.perp?.pendingSignature ?? null;
    const ran = await evaluatePerp(
      {
        accountId: o.work.accountId,
        config: perp,
        state: o.state,
        now,
        intervalMs: d.evalOverrideMs ?? o.payload.levers.evalIntervalMin * 60_000,
        signer: d.keys.solanaPerpWalletFor(o.work.accountId),
        addReceipt: (r) => addReceipt(o, { ...base_(o, r.portfolioValueUsd), ...r }),
        standDown: (reason, status, note, value) => standDown(o, reason, status, value, note),
      },
      d.perp,
    );
    if (ran || (o.state.perp?.pendingSignature ?? null) !== pendingBefore) o.dirty = true;
    if (ran) summary.evaluated++;
  }

  async function evaluate(o: Opened): Promise<void> {
    const { levers, thesis } = o.payload;
    if (o.work.status === "paused") return;
    // Stood down while handling an approval this tick: the app hasn't seen the pause yet, so the
    // pausedReason below must not be read as the user resuming.
    if (stoodDown.has(o.work.id)) return;
    const px = await getPrices();
    const balances = await getBalances(o.work.accountId);
    const value = portfolioValueUsd(balances, px);

    // The agent paused this strategy itself and the user has since resumed it: clear the reason.
    // A resume after a drawdown pause is also a new day baseline.
    let baselineReset = false;
    if (o.state.pausedReason) {
      if (o.state.pausedReason === "drawdown") {
        o.state.day = today;
        o.state.dayStartValueUsd = value;
        baselineReset = true;
      }
      o.state.pausedReason = null;
      o.state.consecutiveHolds = 0;
      o.state.consecutiveBlocked = 0;
      o.state.consecutiveFailed = 0;
      o.dirty = true;
    }
    if (o.state.day !== today || o.state.dayStartValueUsd === null || o.state.baselineBalances === null) {
      o.state.day = today;
      o.state.dayStartValueUsd = value;
      baselineReset = true;
      o.dirty = true;
    }
    if (baselineReset) {
      // Fresh baseline: record the balances it was taken at, so the next tick can price the change.
      o.state.baselineBalances = balances;
    } else {
      // A deposit or withdrawal since the baseline was set moves the baseline with the flow, so
      // moving funds never reads as a gain or a loss; a real price move still counts in full.
      const flow = externalFlowUsd(o.state.baselineBalances!, balances, px);
      if (Math.abs(flow) > 1e-6) {
        o.state.dayStartValueUsd = moveBaselineForFlow(o.state.dayStartValueUsd!, flow);
        o.dirty = true;
      }
      o.state.baselineBalances = balances;
    }
    if (drawdownBreached(levers, o.state.dayStartValueUsd, value)) {
      standDown(o, "drawdown", "paused_drawdown", value, `Daily drawdown limit (${levers.maxDailyDrawdownPct}%) reached. Agent paused; resume to continue.`);
      return;
    }
    if (pauseIfComplete(o, value)) return;
    // Autopilot without a lifetime cap (sealed before the browser required one): never evaluate it.
    if (autopilotNeedsLimit(levers)) {
      standDown(o, "blocked", "paused_blocked", value, "Autopilot requires Max lifetime trades. Edit the strategy, set Max lifetime trades, then resume.");
      return;
    }

    // Deterministic exits are free, so they run every tick, not only when the interval is due:
    // a long interval must never delay a stop-loss. One the user or the guardrails already
    // refused waits for the normal schedule, so it is not re-proposed every tick.
    const exit = exitRule(o.state, levers, balances, px);
    const exitNow = exit !== null && !exitRefused(o.state, exit);
    const base = d.evalOverrideMs ?? levers.evalIntervalMin * 60_000;
    const interval = backedOffInterval(o.state, base, px, levers.allowedAssets);
    const due = o.state.lastEvalAt === null || now - o.state.lastEvalAt >= interval;
    if (!due && !exitNow) return;
    if (pending.has(o.work.id)) return; // one open proposal at a time
    o.state.lastEvalAt = now;
    o.dirty = true;
    summary.evaluated++;
    if (o.stale) {
      addReceipt(o, {
        ...base_(o, value),
        status: "error",
        note: "Agent state was older than the memory in your browser (restored backup or rollback). Trade count restored from your memory; held this evaluation.",
      });
      return;
    }

    const signals = await d.signals.gather(levers.signals);
    const r = base_(o, value, signals);

    // Deterministic exits first. They don't need the model's opinion.
    let decision = exit;
    let source: TradeProposal["source"] = decision ? (decision.thesisConditionsMet[0]?.startsWith("take") ? "take_profit" : "stop_loss") : "llm";
    if (!decision) {
      // Free pre-check: an agent already settled into holding, with nothing moved since its last
      // model run, skips the model. No receipt (it would only say "nothing happened"), and it does
      // not count as a hold. It still runs the model every PRECHECK_FORCE_AFTER intervals, so a
      // thesis about time alone is not starved.
      const fp = fingerprint(balances, signals);
      if (
        o.state.consecutiveHolds >= HOLD_BACKOFF_AFTER &&
        o.state.lastEvalFingerprint === fp &&
        !movedMaterially(o.state.lastEvalPrices, px, levers.allowedAssets) &&
        o.state.lastModelAt !== null &&
        now - o.state.lastModelAt < PRECHECK_FORCE_AFTER * interval
      ) {
        summary.skipped++;
        return;
      }
      // Out of AI allowance: hold without the model. Exits above already ran, so a stop still fires.
      const outOfCredits = d.credits?.allowance(o.work.accountId).notice;
      if (d.credits && outOfCredits) {
        summary.skipped++;
        if (d.credits.firstNotice(o.work.id)) addReceipt(o, { ...r, status: "hold", note: `${outOfCredits} The agent holds until then; stop-loss and take-profit still run.` });
        return;
      }
      const llm = await d.model.decide({ thesis, levers, balances, prices: px, signals, state: o.state, memory: o.memory, now });
      if (llm.usage !== undefined) d.credits?.charge(o.work.accountId, llm.usage);
      o.state.lastEvalPrices = { ...px };
      o.state.lastEvalFingerprint = fp;
      o.state.lastModelAt = now;
      r.attestation = attestation(llm.attestation);
      if (!llm.decision) {
        // A response whose signed receipt didn't verify is discarded even if it parsed.
        const unverified = llm.invalid === "unverified";
        recordOutcome(o, "llm_invalid", null, unverified ? "receipt unverified" : "unparseable");
        addReceipt(o, {
          ...r,
          status: "llm_invalid",
          note: unverified ? "Model response's signed receipt did not verify; held." : "Model output was not a valid decision; held.",
        });
        return;
      }
      decision = llm.decision;
      source = "llm";
      recordNote(o.state, now, decision.memoryNote);
    }
    r.decision = decision;

    if (decision.action === "HOLD") {
      r.guardrail = validateDecision(decision, {
        levers,
        balances,
        prices: px,
        paused: false,
        dayStartValueUsd: o.state.dayStartValueUsd,
        quote: null,
        requireQuote: false,
        now,
        ...frequency(o, now, false),
      });
      o.state.consecutiveHolds++;
      const limit = levers.pauseAfterConsecutiveHolds;
      if (limit > 0 && o.state.consecutiveHolds >= limit) {
        standDown(o, "idle", "paused_idle", value, `Held ${o.state.consecutiveHolds} times in a row, so the agent stood down to stop paying to re-decide. Resume to continue.`, r);
        return;
      }
      addReceipt(o, { ...r, status: "hold" });
      return;
    }

    if (source === "llm") decision = wholeHoldingSell(decision, balances, px);
    const quote = decision.fromAsset && decision.toAsset && decision.amountUsd ? await quoteFor(o, decision.fromAsset, decision.toAsset, decision.amountUsd, px) : null;
    const guardrail = validateDecision(decision, {
      levers,
      balances,
      prices: px,
      paused: false,
      dayStartValueUsd: o.state.dayStartValueUsd,
      quote: facts(quote),
      requireQuote: true,
      now: d.now(),
      ...frequency(o, d.now(), source !== "llm"),
    });
    r.quote = quote;
    r.guardrail = guardrail;
    if (!guardrail.ok || !guardrail.trade || !quote) {
      recordOutcome(o, "blocked", decision, blockReason(guardrail));
      addReceipt(o, { ...r, status: "blocked" });
      noteBlocked(o, guardrail, value);
      return;
    }
    const proposal: TradeProposal = { ...guardrail.trade, source, reasoning: decision.reasoning };
    r.proposal = proposal;

    if (levers.autonomy === "copilot") {
      const id = crypto.randomUUID();
      const approval: ApprovalRequest = {
        v: 1,
        id,
        strategyId: o.work.id,
        accountId: o.work.accountId,
        proposal,
        quote,
        guardrail,
        createdAt: now,
        expiresAt: now + APPROVAL_TTL_MS,
        proposalHash: proposalHash(proposal, id, o.work.id),
      };
      out.approvals.push({
        id,
        strategyId: o.work.id,
        userEnvelope: seal(o.receiptPub, aad.approval(id), approval),
        agentEnvelope: sealSym(d.keys.stateKey, aad.approvalAgent(id), { approval }),
        expiresAt: approval.expiresAt,
      });
      summary.approvalsCreated++;
      pending.add(o.work.id);
      addReceipt(o, { ...r, status: "pending_approval", note: "Waiting for your approval." });
      return;
    }

    const result = await execute(o, proposal, quote);
    if (result.status === "failed") recordOutcome(o, "failed", proposal, result.reason ?? "execution_failed");
    addReceipt(o, { ...r, status: result.status as ReceiptStatus, intentHash: result.intentHash, note: result.note, tradeRecorded: countsAsTrade(result) });
    // That trade may have been the last one the strategy allows: stand down now, not next tick.
    if (countsAsTrade(result)) pauseIfComplete(o, await safeValue(o));
    else noteFailed(o, result, value);
  }

  /** The agent pauses the strategy itself, with one receipt saying why. The user resumes it. */
  function standDown(
    o: Opened,
    reason: NonNullable<StrategyState["pausedReason"]>,
    status: ReceiptStatus,
    value: number,
    note: string,
    r: ReturnType<typeof base_> = base_(o, value),
  ): void {
    o.state.pausedReason = reason;
    o.dirty = true;
    stoodDown.add(o.work.id);
    out.strategyStatus.push({ id: o.work.id, status: "paused" });
    addReceipt(o, { ...r, status, note });
  }

  /** The trade-frequency facts the guardrails check. `exit`: a stop-loss / take-profit, exempt from spacing. */
  function frequency(o: Opened, at: number, exit: boolean) {
    return {
      lifetimeTrades: o.state.lifetimeTrades,
      tradesToday: tradesOn(o.state, utcDay(at)),
      lastTradeAt: o.state.lastTradeAt ?? o.state.trades.at(-1)?.at ?? null,
      exit,
    };
  }

  /** Count a guardrail refusal; stand down after STAND_DOWN_AFTER_BLOCKED in a row. */
  function noteBlocked(o: Opened, g: GuardrailResult, value: number): void {
    o.state.consecutiveBlocked++;
    o.dirty = true;
    if (o.state.consecutiveBlocked < STAND_DOWN_AFTER_BLOCKED || o.state.pausedReason) return;
    standDown(
      o,
      "blocked",
      "paused_blocked",
      value,
      `The guardrails refused ${o.state.consecutiveBlocked} proposals in a row (latest: ${blockReason(g)}), so the agent paused to stop paying for trades that can't execute. Adjust the levers or the brief, then resume.`,
    );
  }

  /** Stand down after STAND_DOWN_AFTER_FAILED failed executions in a row (execute() counts them). */
  function noteFailed(o: Opened, result: ExecutionResult, value: number): void {
    if (result.status !== "failed" || o.state.consecutiveFailed < STAND_DOWN_AFTER_FAILED || o.state.pausedReason) return;
    standDown(
      o,
      "failing",
      "paused_failing",
      value,
      `Execution failed ${o.state.consecutiveFailed} times in a row, so the agent paused rather than keep retrying. Check the trading account, then resume.`,
    );
  }

  /** Stand down once the strategy has executed every trade its levers allow. */
  function pauseIfComplete(o: Opened, value: number): boolean {
    const max = o.payload.levers.maxLifetimeTrades;
    if (max === undefined || o.state.lifetimeTrades < max) return false;
    standDown(
      o,
      "complete",
      "paused_complete",
      value,
      `Executed ${o.state.lifetimeTrades} of ${max} allowed trades, so the strategy is complete and paused. Stop-loss and take-profit do not run while paused. To trade again, raise Max lifetime trades, then resume.`,
    );
    return true;
  }

  function recordOutcome(o: Opened, kind: Outcome["kind"], t: { fromAsset: Outcome["fromAsset"]; toAsset: Outcome["toAsset"]; amountUsd: number | null } | null, reason: string): void {
    o.state.outcomes = [
      ...o.state.outcomes,
      { at: d.now(), kind, fromAsset: t?.fromAsset ?? null, toAsset: t?.toAsset ?? null, amountUsd: t?.amountUsd ?? null, reason: reason.slice(0, 40) },
    ].slice(-OUTCOME_HISTORY_LIMIT);
    o.dirty = true;
  }

  // ---- per-account snapshot, agent key, recovery key, and state --------------------------------
  // Each account's recovery-key authorization, sealed to us by the user's browser. One that does
  // not open is treated as absent; the activator then reports no_authorization.
  const recoveryAuths = new Map<string, RecoveryAuth>();
  for (const r of work.recoveryAuths ?? []) {
    try {
      recoveryAuths.set(r.accountId, open(d.keys.encSecret, r.envelope, aad.recovery(r.accountId), RecoveryAuth));
    } catch {
      // sealed to a previous enclave key, or not ours
    }
  }
  const byAccount = new Map<string, Opened[]>();
  for (const o of opened.values()) byAccount.set(o.work.accountId, [...(byAccount.get(o.work.accountId) ?? []), o]);
  for (const [accountId, list] of byAccount) {
    const newest = list.reduce((a, b) => (b.payload.createdAt > a.payload.createdAt ? b : a));
    try {
      const px = await getPrices();
      const balances = await getBalances(accountId);
      const snapshot = {
        v: 1 as const,
        accountId,
        at: d.now(),
        balances,
        prices: px,
        valueUsd: portfolioValueUsd(balances, px),
        dayStartValueUsd: newest.state.dayStartValueUsd,
        balanceSource: d.market.balanceSource,
        strategies: list.map((o) => ({
          id: o.work.id,
          paused: o.work.status === "paused" || o.state.pausedReason !== null,
          pausedReason: o.state.pausedReason,
          lastEvalAt: o.state.lastEvalAt,
          lifetimeTrades: o.state.lifetimeTrades,
          ...(o.payload.levers.maxLifetimeTrades !== undefined ? { maxLifetimeTrades: o.payload.levers.maxLifetimeTrades } : {}),
          ...(o.payload.lp && o.state.lp?.summary && o.state.lp.wallet && d.lp
            ? { lp: { summary: o.state.lp.summary, wallet: o.state.lp.wallet, venue: d.lp.venue.kind } }
            : {}),
          ...(o.payload.perp && o.state.perp?.summary && o.state.perp.wallet && d.perp
            ? { perp: { summary: o.state.perp.summary, wallet: o.state.perp.wallet, venue: d.perp.venue.kind } }
            : {}),
        })),
      };
      out.snapshots.push({ accountId, envelope: seal(newest.receiptPub, aad.snapshot(accountId), snapshot) });
    } catch (e) {
      // Market down: keep the last good snapshot (onlyIfAbsent), but seal a dated error snapshot so
      // a new account whose first read fails shows a status instead of waiting on a spinner forever.
      // Balance unreadable (no access, or the agent's copy not re-sealed yet) is different: the last
      // good snapshot is no longer what the agent sees, so this one replaces it, with the reason.
      const unreadableBalance = e instanceof BalanceUnreadableError;
      const errorSnapshot = {
        v: 1 as const,
        accountId,
        at: d.now(),
        balances: zeroAmounts(),
        prices: zeroAmounts(),
        valueUsd: 0,
        dayStartValueUsd: newest.state.dayStartValueUsd,
        balanceSource: d.market.balanceSource,
        strategies: list.map((o) => ({ id: o.work.id, paused: o.work.status === "paused" || o.state.pausedReason !== null, pausedReason: o.state.pausedReason, lastEvalAt: o.state.lastEvalAt })),
        ...(unreadableBalance
          ? { error: "balance_unreadable" as const, errorNote: (e as Error).message.slice(0, 300) }
          : { error: "balances_unavailable" as const }),
      };
      out.snapshots.push({ accountId, envelope: seal(newest.receiptPub, aad.snapshot(accountId), errorSnapshot), onlyIfAbsent: !unreadableBalance });
    }
    // Add the user's recovery key to the trading account once it is funded. Not a trade, so it
    // runs outside the guardrails; the activator itself refuses without the user's signature.
    const outcome = await d.activator.activate(accountId, recoveryAuths.get(accountId) ?? null).catch((): ActivationOutcome => "failed");
    summary.activation[outcome] = (summary.activation[outcome] ?? 0) + 1;
  }

  // ---- key publishing -----------------------------------------------------------------------------
  // Over every account the app knows, NOT only those with a strategy: an owner must be able to name
  // the agent as their vault's delegate the moment the account exists, before building a strategy.
  // The statements are signed by the identity key (not sealed), so they need only an account id.
  for (const accountId of new Set([...byAccount.keys(), ...(work.knownAccounts ?? [])])) {
    out.agentKeys.push(signAgentKeyStatement(d.keys.identitySecret, accountId, d.keys.agentKeyFor(accountId).publicKey));
    // Solana: publish the delegate key for this account's vault (and, for a shade_pool ledger, the
    // x25519 key the owner names beside it), signed by the identity key, so the browser can check
    // both against the attested report before the owner names them on chain.
    if (d.chain === "solana") {
      const ledgerKey = Buffer.from(d.keys.solanaLedgerX25519For(accountId).publicKey).toString("hex");
      out.agentSolanaDelegates.push(signAgentSolanaDelegateStatement(d.keys.identitySecret, accountId, d.keys.solanaDelegateFor(accountId).publicKey, ledgerKey));
    }
    // Testnet mode: publish the full-access key the agent holds on the user's trading account
    // (the implicit account of that key), so the browser can check it against the attested
    // identity key before the user funds it.
    if ((d.testnetReceivers ?? []).length) {
      out.agentTradingKeys.push(signAgentTradingKeyStatement(d.keys.identitySecret, accountId, d.keys.tradingKeyFor(accountId).publicKey));
    }
  }
  // ---- withdrawals ------------------------------------------------------------------------------
  // Its own pass, NOT part of the byAccount loop above: that loop is built from opened strategies,
  // and someone withdrawing has often deleted theirs already. A withdrawal must reach an account
  // with no strategies at all.
  for (const r of work.withdrawRequests ?? []) {
    let req: WithdrawRequest | null = null;
    try {
      req = open(d.keys.encSecret, r.envelope, aad.withdraw(r.accountId), WithdrawRequest);
    } catch {
      // sealed to a previous enclave key, or not ours: treated as absent
    }
    if (!req) {
      // We hold a request we cannot open — sealed to a previous enclave key. Say so, rather than
      // leaving the user watching a withdrawal that will never move. The request id is the one
      // the server recorded, since we cannot read ours.
      summary.withdrawals.unreadable = (summary.withdrawals.unreadable ?? 0) + 1;
      out.withdrawals.push({
        accountId: r.accountId,
        requestId: r.requestId,
        status: "failed",
        note: "This request was sealed to an earlier enclave key and can't be read. Sign a new withdrawal.",
      });
      continue;
    }
    const outcome = await d.withdrawer.sweep(r.accountId, req).catch((): WithdrawOutcome => "failed");
    summary.withdrawals[outcome] = (summary.withdrawals[outcome] ?? 0) + 1;
    out.withdrawals.push({ accountId: r.accountId, requestId: req.requestId, status: withdrawStatusOf(outcome), note: withdrawNote(outcome) });
  }

  for (const o of opened.values()) {
    if (o.dirty) out.states.push({ strategyId: o.work.id, envelope: sealSym(d.keys.stateKey, aad.state(o.work.id), o.state) });
  }

  // Merge last tick's undelivered results. Resending is safe: the app ignores receipts and
  // approvals it already has, and only moves an approval out of approved/rejected once.
  if (prev) {
    const fresh = new Set(out.states.map((s) => s.strategyId));
    out.states.push(...prev.states.filter((s) => !fresh.has(s.strategyId)));
    out.receipts = [...prev.receipts, ...out.receipts].slice(-OUTBOX_RECEIPT_LIMIT);
    out.approvals = [...prev.approvals, ...out.approvals];
    out.approvalUpdates = [...prev.approvalUpdates, ...out.approvalUpdates];
    const statusSet = new Set(out.strategyStatus.map((s) => s.id));
    out.strategyStatus = [...prev.strategyStatus.filter((s) => !statusSet.has(s.id)), ...out.strategyStatus];
  }
  // The pool keeper runs after this tick's trades, so an epoch they joined can settle on time.
  if (d.keeper) summary.keeper = await d.keeper.tick().catch(() => "failed");
  try {
    await d.app.postResults(out);
  } catch (e) {
    if (d.outbox) {
      d.outbox.pending = out;
      d.outbox.envelopes = Object.fromEntries([...opened.values()].map((o) => [o.work.id, o.work.envelope.ct]));
    }
    throw e;
  }
  summary.approvalsCreated = out.approvals.length;
  d.log(
    `tick: ${summary.strategies} strategies (${summary.unreadable} unreadable), ${summary.evaluated} evaluated, ` +
      `${summary.receipts} receipts, ${summary.approvalsCreated} approvals created, ${summary.approvalsHandled} handled` +
      (summary.skipped ? `, ${summary.skipped} skipped (nothing moved)` : "") +
      (summary.staleState ? `, ${summary.staleState} stale checkpoints repaired` : "") +
      activationLog(summary.activation) +
      withdrawalLog(summary.withdrawals) +
      evalErrorLog(summary.evalErrors) +
      (summary.keeper ? `, pool keeper: ${summary.keeper}` : ""),
  );
  return summary;
}

/** The receipt note for an evaluation that threw: the cause, cut to fit the note's 500 characters. */
export function evalFailedNote(e: unknown): string {
  const msg = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim();
  const note = `Evaluation failed; holding.${msg ? ` ${msg}` : ""}`;
  return note.length > 500 ? `${note.slice(0, 499)}…` : note;
}

/** ", evaluation errors: Error=2 TypeError=1" — counts per error class only, never a message. */
function evalErrorLog(errs: TickSummary["evalErrors"]): string {
  const parts = Object.entries(errs);
  return parts.length ? `, evaluation errors: ${parts.map(([k, n]) => `${k}=${n}`).join(" ")}` : "";
}

/** ", withdrawals: sent_near=1" — counts only. Never an account id, never an amount. */
function withdrawalLog(w: TickSummary["withdrawals"]): string {
  const parts = Object.entries(w).filter(([k, n]) => k !== "no_request" && n);
  return parts.length ? `, withdrawals: ${parts.map(([k, n]) => `${k}=${n}`).join(" ")}` : "";
}

/** ", activation: unfunded=1 added=1" — counts only, and nothing when every account is active. */
function activationLog(a: TickSummary["activation"]): string {
  const parts = Object.entries(a).filter(([k, n]) => k !== "active" && n);
  return parts.length ? `, activation: ${parts.map(([k, n]) => `${k}=${n}`).join(" ")}` : "";
}

/**
 * A sell of the whole holding, at its exact value. To sell everything, the model copies the holding's
 * `value_usd` from the prompt, which is rounded to the cent: half the time a fraction of a cent above
 * what the holding is worth, and the guardrails then refuse it as more than the balance. A sell of
 * exactly the shown value, when that is above the exact value, is restated at the exact value.
 * Not a clamp: it removes only the prompt's own rounding (under half a cent), and any other amount
 * reaches the guardrails as the model wrote it, so an oversell is still rejected.
 */
export function wholeHoldingSell(decision: AgentDecision, balances: Amounts, px: Amounts): AgentDecision {
  const from = decision.fromAsset;
  if (decision.action !== "SWAP" || !from || from === "USDC" || decision.amountUsd === null) return decision;
  const units = balances[from];
  const price = px[from];
  if (!(units > 0) || !(price > 0)) return decision;
  const exact = units * price;
  return decision.amountUsd === shownHoldingUsd(units, price) && decision.amountUsd > exact ? { ...decision, amountUsd: exact } : decision;
}

function proposalDecision(p: TradeProposal): AgentDecision {
  return { action: "SWAP", fromAsset: p.fromAsset, toAsset: p.toAsset, amountUsd: p.amountUsd, confidence: 1, thesisConditionsMet: [], reasoning: p.reasoning };
}

/** Take-profit / stop-loss on positions the agent opened. Deterministic: no model involved. */
export function exitRule(state: StrategyState, levers: StrategyPayload["levers"], balances: Amounts, px: Amounts): AgentDecision | null {
  if (!levers.allowedAssets.includes("USDC")) return null;
  for (const a of ASSETS) {
    if (a === "USDC") continue;
    const pos = state.positions[a];
    const held = Math.min(pos?.units ?? 0, balances[a]);
    if (!pos || pos.units <= 0 || pos.costUsd <= 0 || held <= 0 || !(px[a] > 0)) continue;
    const cost = pos.costUsd * (held / pos.units);
    const mark = held * px[a];
    const pnl = ((mark - cost) / cost) * 100;
    const tp = levers.takeProfitPct !== undefined && pnl >= levers.takeProfitPct;
    const sl = levers.stopLossPct !== undefined && pnl <= -levers.stopLossPct;
    if (!tp && !sl) continue;
    const amountUsd = Math.min(mark, effectiveMaxTradeUsd(levers));
    const label = tp ? `take profit: ${a} up ${pnl.toFixed(1)}%` : `stop loss: ${a} down ${(-pnl).toFixed(1)}%`;
    return { action: "SWAP", fromAsset: a, toAsset: "USDC", amountUsd, confidence: 1, thesisConditionsMet: [label], reasoning: `Deterministic ${label}.` };
  }
  return null;
}

/**
 * The interval after HOLD_BACKOFF_AFTER holds in a row: doubled per further hold, capped at
 * HOLD_BACKOFF_MAX times the strategy's own interval, which stays the floor. A material price move
 * since the last model run drops back to the plain interval.
 */
export function backedOffInterval(state: StrategyState, baseMs: number, px: Amounts, allowed: readonly Asset[]): number {
  // A run of guardrail refusals slows evaluation down just as a run of holds does.
  const extra = Math.max(state.consecutiveHolds, state.consecutiveBlocked) - HOLD_BACKOFF_AFTER;
  if (extra <= 0 || movedMaterially(state.lastEvalPrices, px, allowed)) return baseMs;
  return baseMs * Math.min(2 ** extra, HOLD_BACKOFF_MAX);
}

/** Has any allowed asset's price moved MATERIAL_MOVE_PCT or more since the last model run? */
export function movedMaterially(last: Amounts | null, px: Amounts, allowed: readonly Asset[]): boolean {
  if (!last) return true;
  return allowed.some((a) => {
    if (!(last[a] > 0)) return px[a] > 0;
    return (Math.abs(px[a] - last[a]) / last[a]) * 100 >= MATERIAL_MOVE_PCT;
  });
}

/** Balances and signal values, rounded so feed jitter doesn't count as news. Hashed: no amounts kept. */
export function fingerprint(balances: Amounts, signals: SignalReading[]): string {
  const sig = (v: number) => Number(v.toPrecision(3));
  return sha256Hex(
    canonicalJson({
      b: Object.fromEntries(ASSETS.map((a) => [a, Number(balances[a].toFixed(6))])),
      s: signals.map((x) => [x.source, x.ok ? Object.fromEntries(Object.entries(x.values).map(([k, v]) => [k, typeof v === "number" ? sig(v) : v])) : null]),
    }),
  );
}

/** Has this exit's trade already been refused (blocked, rejected, ...) since the last scheduled evaluation? */
export function exitRefused(state: StrategyState, exit: AgentDecision): boolean {
  if (state.lastEvalAt === null) return false;
  return state.outcomes.some((x) => x.at >= state.lastEvalAt! && x.fromAsset === exit.fromAsset && x.toAsset === exit.toAsset);
}


/** Did this execution move balances? */
function movedBalances(r: ExecutionResult): boolean {
  return r.settled || r.status === "submitted";
}

/** Does this execution count as a trade (trade memory and every trade limit)? Simulated ones do. */
function countsAsTrade(r: ExecutionResult): boolean {
  return movedBalances(r) || r.status === "simulated";
}

/** The short reason code for a guardrail refusal. */
function blockReason(g: GuardrailResult): string {
  return g.violations[0]?.rule ?? "quote_missing";
}

/** Keep the model's carry-over note, if it wrote one. */
export function recordNote(state: StrategyState, at: number, note: string | null | undefined): void {
  const text = note?.trim();
  if (!text) return;
  state.notes = [...state.notes, { at, text: text.slice(0, 280) }].slice(-NOTE_HISTORY_LIMIT);
}

/** Remember an executed trade for the model's context, keeping the newest TRADE_HISTORY_LIMIT. */
export function recordTrade(state: StrategyState, t: Trade): void {
  state.trades = [...state.trades, t].slice(-TRADE_HISTORY_LIMIT);
}

/** Track cost basis for take-profit / stop-loss. */
export function applyFill(state: StrategyState, q: Quote): void {
  const soldUnits = fromBaseUnits(q.fromAsset, q.amountIn);
  const boughtUnits = fromBaseUnits(q.toAsset, q.amountOut);
  if (q.fromAsset !== "USDC") {
    const pos = state.positions[q.fromAsset];
    if (pos && pos.units > 0) {
      const left = Math.max(0, pos.units - soldUnits);
      state.positions[q.fromAsset] = left > 1e-12 ? { units: left, costUsd: pos.costUsd * (left / pos.units) } : undefined;
    }
  }
  if (q.toAsset !== "USDC") {
    const pos = state.positions[q.toAsset] ?? { units: 0, costUsd: 0 };
    state.positions[q.toAsset] = { units: pos.units + boughtUnits, costUsd: pos.costUsd + q.amountInUsd };
  }
}
