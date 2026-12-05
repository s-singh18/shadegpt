// One tick of the Shade Agent. Runs on a fixed, jittered schedule for everyone, so traffic never
// reveals any one user's activity. Per tick:
//   1. pull sealed work from the app
//   2. act on copilot approvals the users decided (verify signature → re-quote → re-check → execute)
//   3. evaluate each due strategy: drawdown → take-profit/stop-loss rules → LLM → quote → guardrails
//      → copilot approval or autopilot execution
//   4. seal receipts, approvals, snapshots and state, and push them back in one batch
// Nothing user-specific is logged. Logs carry counts only.
import {
  APPROVAL_TTL_MS,
  ASSETS,
  type AgentDecision,
  type Amounts,
  ApprovalRequest,
  type AttestationReport,
  type AttestationRef,
  type ExecutionReceipt,
  type GuardrailResult,
  type LlmAttestation,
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
  drawdownBreached,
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
  signAgentFunctionKeyStatement,
  signAgentKeyStatement,
  validateDecision,
  verifyNep413,
} from "@shade/shared";
import { z } from "zod";
import type { AppClient } from "./appClient";
import type { Executor, ExecutionResult } from "./adapters/execution";
import type { Market, Quote } from "./adapters/market";
import type { Signals } from "./adapters/signals";
import type { EnclaveKeys } from "./enclave/keys";
import type { DecisionModel } from "./llm/nearai";
import { StrategyState, TRADE_HISTORY_LIMIT, type Trade, freshState, utcDay } from "./state";

export interface Deps {
  keys: EnclaveKeys;
  report: () => AttestationReport;
  app: AppClient;
  market: Market;
  executor: Executor;
  model: DecisionModel;
  signals: Signals;
  now: () => number;
  /** Dev: evaluate every strategy at this interval instead of its evalIntervalMin. */
  evalOverrideMs: number | null;
  /** On-chain check that an approval's signing key belongs to the account. null = skip (dev). */
  hasAccessKey: ((accountId: string, publicKey: string) => Promise<boolean>) | null;
  /** Contracts needing a scoped agent key (testnet mode); null in mock/live mode. */
  testnetReceivers: string[] | null;
  log: (msg: string) => void;
}

export interface TickSummary {
  strategies: number;
  unreadable: number;
  evaluated: number;
  receipts: number;
  approvalsCreated: number;
  approvalsHandled: number;
}

interface Opened {
  work: WorkStrategy;
  payload: StrategyPayload;
  state: StrategyState;
  receiptPub: Uint8Array;
  dirty: boolean;
}

const AgentApproval = z.object({ approval: ApprovalRequest });

export async function tick(d: Deps): Promise<TickSummary> {
  const now = d.now();
  const work = await d.app.getWork();
  const report = d.report();
  const out: ResultsBatch = emptyResults();
  out.enclave = report;
  const summary: TickSummary = { strategies: work.strategies.length, unreadable: 0, evaluated: 0, receipts: 0, approvalsCreated: 0, approvalsHandled: 0 };

  // ---- open every strategy ------------------------------------------------------------------
  const opened = new Map<string, Opened>();
  for (const ws of work.strategies) {
    try {
      const payload = open(d.keys.encSecret, ws.envelope, aad.strategy(ws.id, ws.accountId), StrategyPayload);
      if (payload.strategyId !== ws.id || payload.accountId !== ws.accountId) throw new Error("payload/record mismatch");
      const state = ws.stateEnvelope ? openSym(d.keys.stateKey, ws.stateEnvelope, aad.state(ws.id), StrategyState) : freshState();
      opened.set(ws.id, { work: ws, payload, state, receiptPub: fromB64(payload.receiptPubKey), dirty: false });
    } catch {
      summary.unreadable++; // sealed to an old enclave key, or tampered with: nothing we can do
    }
  }

  // ---- per-tick market data, fetched once per account ---------------------------------------
  let prices: Amounts | null = null;
  const getPrices = async () => (prices ??= await d.market.prices());
  const balanceCache = new Map<string, Amounts>();
  const getBalances = async (accountId: string) => {
    let b = balanceCache.get(accountId);
    if (!b) {
      b = await d.market.balances(accountId);
      balanceCache.set(accountId, b);
    }
    return b;
  };

  const attestation = (llm: LlmAttestation | null): AttestationRef => ({
    mode: report.mode,
    measurementHash: report.measurementHash,
    quoteHash: report.quoteHash,
    llm,
  });

  const addReceipt = (o: Opened, r: Omit<ExecutionReceipt, "v" | "id" | "strategyId" | "at">) => {
    const id = crypto.randomUUID();
    const receipt: ExecutionReceipt = { v: 1, id, strategyId: o.work.id, at: d.now(), ...r };
    out.receipts.push({ id, strategyId: o.work.id, envelope: seal(o.receiptPub, aad.receipt(id), receipt), attestationHash: report.quoteHash });
    summary.receipts++;
  };

  const base = (o: Opened, valueUsd: number, signals: SignalReading[] = []) => ({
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
    const result = await d.executor.execute({ accountId: o.work.accountId, agentKey: d.keys.agentKeyFor(o.work.accountId), proposal, quote });
    if (result.settled || result.status === "submitted") {
      applyFill(o.state, quote);
      recordTrade(o.state, { at: d.now(), fromAsset: proposal.fromAsset, toAsset: proposal.toAsset, amountUsd: quote.amountInUsd });
      o.dirty = true;
      balanceCache.delete(o.work.accountId);
    }
    return result;
  };

  // ---- copilot approvals the user decided ---------------------------------------------------
  for (const wa of work.approvals) {
    summary.approvalsHandled++;
    out.approvalUpdates.push({ id: wa.id, status: await handleApproval(wa) });
  }

  async function handleApproval(wa: WorkApproval): Promise<"executed" | "failed" | "rejected" | "expired"> {
    let approval: ApprovalRequest;
    try {
      approval = openSym(d.keys.stateKey, wa.agentEnvelope, aad.approvalAgent(wa.id), AgentApproval).approval;
    } catch {
      return "failed";
    }
    const o = opened.get(wa.strategyId);
    if (!o || approval.accountId !== wa.accountId || approval.strategyId !== wa.strategyId || o.work.accountId !== wa.accountId) return "failed";
    const px = await getPrices();
    const balances = await getBalances(o.work.accountId);
    const value = portfolioValueUsd(balances, px);
    const r = { ...base(o, value), proposal: approval.proposal };

    if (wa.status === "rejected") {
      addReceipt(o, { ...r, status: "rejected", note: "You rejected this trade." });
      return "rejected";
    }
    if (d.now() > approval.expiresAt) {
      addReceipt(o, { ...r, status: "expired", note: "Approved after the proposal expired." });
      return "expired";
    }

    // The signature must be this account's wallet over exactly this proposal.
    const hash = proposalHash(approval.proposal, approval.id, approval.strategyId);
    let sigOk = false;
    if (wa.signed && hash === approval.proposalHash) {
      sigOk = verifyNep413(
        { message: approvalMessage(approval.id, hash), nonce: fromB64(wa.signed.nonce), recipient: NEP413_RECIPIENT },
        wa.signed,
      );
      if (sigOk && d.hasAccessKey) sigOk = await d.hasAccessKey(wa.accountId, wa.signed.publicKey);
    }
    if (!sigOk) {
      addReceipt(o, { ...r, status: "failed", note: "Approval signature did not verify for this account." });
      return "failed";
    }

    // Approved ≠ allowed: everything is checked again against current balances, prices and levers.
    if (o.work.status !== "active" || o.state.pausedReason) {
      addReceipt(o, { ...r, status: "blocked", note: "Strategy is paused." });
      return "failed";
    }
    const p = approval.proposal;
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
    });
    if (!guardrail.ok || !guardrail.trade || !quote) {
      addReceipt(o, { ...r, decision, quote, guardrail, status: "blocked", note: "Approved, but the guardrails refused it at execution time." });
      return "failed";
    }
    const proposal = { ...p, amountIn: guardrail.trade.amountIn };
    const result = await execute(o, proposal, quote);
    addReceipt(o, { ...r, decision, proposal, quote, guardrail, status: result.status, intentHash: result.intentHash, note: result.note });
    return result.status === "failed" ? "failed" : "executed";
  }

  // ---- evaluate strategies ------------------------------------------------------------------
  const pending = new Set(work.pendingApprovalStrategyIds);
  const today = utcDay(now);

  for (const o of opened.values()) {
    try {
      await evaluate(o);
    } catch {
      const value = await safeValue(o);
      addReceipt(o, { ...base(o, value), status: "error", note: "Evaluation failed; holding." });
      o.state.lastEvalAt = now;
      o.dirty = true;
    }
  }

  async function safeValue(o: Opened): Promise<number> {
    try {
      return portfolioValueUsd(await getBalances(o.work.accountId), await getPrices());
    } catch {
      return 0;
    }
  }

  async function evaluate(o: Opened): Promise<void> {
    const { levers, thesis } = o.payload;
    if (o.work.status === "paused") return;
    const px = await getPrices();
    const balances = await getBalances(o.work.accountId);
    const value = portfolioValueUsd(balances, px);

    // The user resumed after a drawdown pause: that resume is a new baseline.
    if (o.state.pausedReason === "drawdown") {
      o.state.pausedReason = null;
      o.state.day = today;
      o.state.dayStartValueUsd = value;
      o.dirty = true;
    }
    if (o.state.day !== today || o.state.dayStartValueUsd === null) {
      o.state.day = today;
      o.state.dayStartValueUsd = value;
      o.dirty = true;
    }
    if (drawdownBreached(levers, o.state.dayStartValueUsd, value)) {
      o.state.pausedReason = "drawdown";
      o.dirty = true;
      out.strategyStatus.push({ id: o.work.id, status: "paused" });
      addReceipt(o, { ...base(o, value), status: "paused_drawdown", note: `Daily drawdown limit (${levers.maxDailyDrawdownPct}%) reached. Agent paused; resume to continue.` });
      return;
    }

    const interval = d.evalOverrideMs ?? levers.evalIntervalMin * 60_000;
    if (o.state.lastEvalAt !== null && now - o.state.lastEvalAt < interval) return;
    if (pending.has(o.work.id)) return; // one open proposal at a time
    o.state.lastEvalAt = now;
    o.dirty = true;
    summary.evaluated++;

    const signals = await d.signals.gather(levers.signals);
    const r = base(o, value, signals);

    // Deterministic exits first. They don't need the model's opinion.
    let decision = exitRule(o.state, levers, balances, px);
    let source: TradeProposal["source"] = decision ? (decision.thesisConditionsMet[0]?.startsWith("take") ? "take_profit" : "stop_loss") : "llm";
    if (!decision) {
      const llm = await d.model.decide({ thesis, levers, balances, prices: px, signals, state: o.state, now });
      r.attestation = attestation(llm.attestation);
      if (!llm.decision) {
        addReceipt(o, { ...r, status: "llm_invalid", note: "Model output was not a valid decision; held." });
        return;
      }
      decision = llm.decision;
      source = "llm";
    }
    r.decision = decision;

    if (decision.action === "HOLD") {
      r.guardrail = validateDecision(decision, { levers, balances, prices: px, paused: false, dayStartValueUsd: o.state.dayStartValueUsd, quote: null, requireQuote: false, now });
      addReceipt(o, { ...r, status: "hold" });
      return;
    }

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
    });
    r.quote = quote;
    r.guardrail = guardrail;
    if (!guardrail.ok || !guardrail.trade || !quote) {
      addReceipt(o, { ...r, status: "blocked" });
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
    addReceipt(o, { ...r, status: result.status as ReceiptStatus, intentHash: result.intentHash, note: result.note });
  }

  // ---- per-account snapshot, agent key, and state -------------------------------------------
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
        })),
      };
      out.snapshots.push({ accountId, envelope: seal(newest.receiptPub, aad.snapshot(accountId), snapshot) });
    } catch {
      // market down: the dashboard keeps the last snapshot
    }
    out.agentKeys.push(signAgentKeyStatement(d.keys.identitySecret, accountId, d.keys.agentKeyFor(accountId).publicKey));
    // Testnet mode: also publish the scoped key for each contract the agent must call, so the
    // user can register them. One key per contract: a FunctionCall key permits one receiver_id.
    for (const receiverId of d.testnetReceivers ?? []) {
      out.agentFunctionKeys.push(
        signAgentFunctionKeyStatement(d.keys.identitySecret, accountId, receiverId, d.keys.agentKeyForReceiver(accountId, receiverId).publicKey),
      );
    }
  }
  for (const o of opened.values()) {
    if (o.dirty) out.states.push({ strategyId: o.work.id, envelope: sealSym(d.keys.stateKey, aad.state(o.work.id), o.state) });
  }

  await d.app.postResults(out);
  summary.approvalsCreated = out.approvals.length;
  d.log(
    `tick: ${summary.strategies} strategies (${summary.unreadable} unreadable), ${summary.evaluated} evaluated, ` +
      `${summary.receipts} receipts, ${summary.approvalsCreated} approvals created, ${summary.approvalsHandled} handled`,
  );
  return summary;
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
