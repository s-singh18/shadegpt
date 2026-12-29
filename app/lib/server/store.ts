// Every read and write of user data. Each user-facing query is scoped to the signed-in account.
import {
  MEMORY_DIGEST_MAX_BYTES,
  AgentFunctionKeyStatement,
  AgentKeyStatement,
  AgentSolanaDelegateStatement,
  AgentTradingKeyStatement,
  ApprovalSignature,
  AttestationReport,
  type ResultsBatch,
  SealedEnvelope,
  type StrategyStatus,
  SymEnvelope,
  type WorkResponse,
  aad,
} from "@shade/shared";
import { getDb, tx } from "./db";
import { HttpError } from "./http";

type Row = Record<string, unknown>;
const j = (v: unknown) => JSON.stringify(v);
const p = <T>(s: unknown): T => JSON.parse(s as string) as T;

// ---- enclave -----------------------------------------------------------------------------------

export function getEnclaveReport(): { report: AttestationReport; updatedAt: number } | null {
  const r = getDb().prepare("SELECT report, updated_at FROM enclave WHERE id = 1").get() as Row | undefined;
  return r ? { report: AttestationReport.parse(p(r.report)), updatedAt: r.updated_at as number } : null;
}

/** The enclave's AI usage record. Sealed to the enclave's own key: we keep it and hand it back. */
export function getCreditsState(): SymEnvelope | null {
  const r = getDb().prepare("SELECT envelope FROM agent_credits WHERE id = 1").get() as Row | undefined;
  return r ? SymEnvelope.parse(p(r.envelope)) : null;
}

export function saveCreditsState(envelope: SymEnvelope): void {
  if (envelope.aad !== aad.credits()) throw new HttpError(400, "bad_request", "Envelope is for a different record.");
  getDb()
    .prepare("INSERT INTO agent_credits (id, envelope, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET envelope = excluded.envelope, updated_at = excluded.updated_at")
    .run(j(envelope), Date.now());
}

export function getAgentKey(accountId: string): AgentKeyStatement | null {
  const r = getDb().prepare("SELECT statement FROM agent_keys WHERE account_id = ?").get(accountId) as Row | undefined;
  return r ? AgentKeyStatement.parse(p(r.statement)) : null;
}

/** Testnet mode: the agent's scoped function-call keys for this account, by contract. */
export function getAgentFunctionKeys(accountId: string): AgentFunctionKeyStatement[] {
  const rows = getDb()
    .prepare("SELECT statement FROM agent_function_keys WHERE account_id = ? ORDER BY receiver_id")
    .all(accountId) as Row[];
  return rows.map((r) => AgentFunctionKeyStatement.parse(p(r.statement)));
}

/** Testnet mode: the agent's full-access key, whose implicit account is this account's trading account. */
export function getAgentTradingKey(accountId: string): AgentTradingKeyStatement | null {
  const r = getDb().prepare("SELECT statement FROM agent_trading_keys WHERE account_id = ?").get(accountId) as Row | undefined;
  return r ? AgentTradingKeyStatement.parse(p(r.statement)) : null;
}

/** Solana: the enclave's delegate key for this account's vault. The browser verifies it before use. */
export function getAgentSolanaDelegate(accountId: string): AgentSolanaDelegateStatement | null {
  const r = getDb().prepare("SELECT statement FROM agent_solana_delegates WHERE account_id = ?").get(accountId) as Row | undefined;
  return r ? AgentSolanaDelegateStatement.parse(p(r.statement)) : null;
}

// ---- strategies --------------------------------------------------------------------------------

export interface StrategyRow {
  id: string;
  kid: string;
  status: StrategyStatus;
  userEnvelope: SealedEnvelope;
  createdAt: number;
  updatedAt: number;
}

export function listStrategies(accountId: string): StrategyRow[] {
  const rows = getDb()
    .prepare("SELECT id, kid, status, user_envelope, created_at, updated_at FROM strategies WHERE account_id = ? ORDER BY created_at DESC")
    .all(accountId) as Row[];
  return rows.map((r) => ({
    id: r.id as string,
    kid: r.kid as string,
    status: r.status as StrategyStatus,
    userEnvelope: SealedEnvelope.parse(p(r.user_envelope)),
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  }));
}

export function saveStrategy(accountId: string, id: string, envelope: SealedEnvelope, userEnvelope: SealedEnvelope): void {
  // The envelope must be sealed to the current enclave for this exact record, or the agent would
  // refuse it later anyway. Better to tell the user now.
  const enclave = getEnclaveReport();
  if (!enclave) throw new HttpError(503, "unavailable", "The agent enclave hasn't reported in yet.");
  if (envelope.kid !== enclave.report.kid) throw new HttpError(409, "conflict", "Sealed to an outdated enclave key. Reload and try again.");
  if (envelope.aad !== aad.strategy(id, accountId)) throw new HttpError(400, "bad_request", "Envelope is bound to a different strategy or account.");
  if (userEnvelope.aad !== aad.strategy(id, accountId)) throw new HttpError(400, "bad_request", "User copy is bound to a different strategy.");
  const now = Date.now();
  tx((db) => {
    const existing = db.prepare("SELECT account_id FROM strategies WHERE id = ?").get(id) as Row | undefined;
    if (existing && existing.account_id !== accountId) throw new HttpError(404, "not_found", "No such strategy.");
    if (existing) {
      // An edit: new envelope, and the agent's state starts fresh with it.
      db.prepare("UPDATE strategies SET kid = ?, envelope = ?, user_envelope = ?, state = NULL, updated_at = ? WHERE id = ?").run(
        envelope.kid,
        j(envelope),
        j(userEnvelope),
        now,
        id,
      );
      db.prepare("UPDATE approvals SET status = 'expired', updated_at = ? WHERE strategy_id = ? AND status = 'pending'").run(now, id);
    } else {
      const count = (db.prepare("SELECT COUNT(*) AS n FROM strategies WHERE account_id = ?").get(accountId) as Row).n as number;
      if (count >= 10) throw new HttpError(409, "conflict", "Up to 10 strategies per account.");
      db.prepare(
        "INSERT INTO strategies (id, account_id, kid, envelope, user_envelope, state, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 'active', ?, ?)",
      ).run(id, accountId, envelope.kid, j(envelope), j(userEnvelope), now, now);
    }
  });
}

export function setStrategyStatus(accountId: string, id: string, status: StrategyStatus): void {
  const r = getDb().prepare("UPDATE strategies SET status = ?, updated_at = ? WHERE id = ? AND account_id = ?").run(status, Date.now(), id, accountId);
  if (r.changes !== 1) throw new HttpError(404, "not_found", "No such strategy.");
}

/** Deletes the strategy and, by cascade, its approvals and receipts. */
export function deleteStrategy(accountId: string, id: string): void {
  const r = getDb().prepare("DELETE FROM strategies WHERE id = ? AND account_id = ?").run(id, accountId);
  if (r.changes !== 1) throw new HttpError(404, "not_found", "No such strategy.");
}

/**
 * Store the user's recovery-key authorization for their trading account, sealed to the current
 * enclave. One per account, overwritten in place. The server can't open it; the agent re-checks
 * the signature inside, so a blob we made up would be ignored.
 */
export function saveRecoveryAuth(accountId: string, envelope: SealedEnvelope): void {
  const enclave = getEnclaveReport();
  if (!enclave) throw new HttpError(503, "unavailable", "The agent enclave hasn't reported in yet.");
  if (envelope.kid !== enclave.report.kid) throw new HttpError(409, "conflict", "Sealed to an outdated enclave key. Reload and try again.");
  if (envelope.aad !== aad.recovery(accountId)) throw new HttpError(400, "bad_request", "Authorization is bound to a different account.");
  if (envelope.ct.length > 2000) throw new HttpError(413, "too_large", "Authorization too large.");
  getDb()
    .prepare("INSERT INTO recovery_auths (account_id, kid, envelope, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET kid = excluded.kid, envelope = excluded.envelope, updated_at = excluded.updated_at")
    .run(accountId, envelope.kid, j(envelope), Date.now());
}

/**
 * The user's signed request to send their trading account back to them. Stored exactly like a
 * recovery authorization: we hold the ciphertext, relay it, and record the status the agent
 * reports. The destination is inside the signature, so there is nothing here for us to point
 * somewhere else, and nothing we could forge.
 */
export function saveWithdrawRequest(accountId: string, requestId: string, envelope: SealedEnvelope): void {
  const enclave = getEnclaveReport();
  if (!enclave) throw new HttpError(503, "unavailable", "The agent enclave hasn't reported in yet.");
  if (envelope.kid !== enclave.report.kid) throw new HttpError(409, "conflict", "Sealed to an outdated enclave key. Reload and try again.");
  if (envelope.aad !== aad.withdraw(accountId)) throw new HttpError(400, "bad_request", "Request is bound to a different account.");
  if (envelope.ct.length > 2000) throw new HttpError(413, "too_large", "Request too large.");
  getDb()
    .prepare(
      "INSERT INTO withdraw_requests (account_id, request_id, kid, envelope, status, note, updated_at) VALUES (?, ?, ?, ?, 'pending', '', ?) " +
        "ON CONFLICT(account_id) DO UPDATE SET request_id = excluded.request_id, kid = excluded.kid, envelope = excluded.envelope, status = 'pending', note = '', updated_at = excluded.updated_at",
    )
    .run(accountId, requestId, envelope.kid, j(envelope), Date.now());
}

/** How the account's withdrawal is going, for the UI. Null once it is done and the row is gone. */
export function getWithdrawStatus(accountId: string): { requestId: string; status: string; note: string; updatedAt: number } | null {
  const r = getDb().prepare("SELECT request_id, status, note, updated_at FROM withdraw_requests WHERE account_id = ?").get(accountId) as Row | undefined;
  return r ? { requestId: r.request_id as string, status: r.status as string, note: r.note as string, updatedAt: r.updated_at as number } : null;
}

/** The enclave key the account's recovery authorization is sealed to, so the browser can tell when to re-sign. */
export function getRecoveryAuthKid(accountId: string): string | null {
  const r = getDb().prepare("SELECT kid FROM recovery_auths WHERE account_id = ?").get(accountId) as Row | undefined;
  return r ? (r.kid as string) : null;
}

/**
 * Store the browser's long-term memory digest for a strategy, sealed to the current enclave.
 * One blob per strategy, overwritten in place, so it never grows. The server can't read it.
 */
export function saveStrategyMemory(accountId: string, id: string, envelope: SealedEnvelope): void {
  const enclave = getEnclaveReport();
  if (!enclave) throw new HttpError(503, "unavailable", "The agent enclave hasn't reported in yet.");
  if (envelope.kid !== enclave.report.kid) throw new HttpError(409, "conflict", "Sealed to an outdated enclave key. Reload and try again.");
  if (envelope.aad !== aad.memory(id, accountId)) throw new HttpError(400, "bad_request", "Memory is bound to a different strategy or account.");
  // Sealing adds a fixed overhead plus base64's 4/3 to the digest's own cap.
  if (envelope.ct.length > Math.ceil((MEMORY_DIGEST_MAX_BYTES + 64) * 1.4)) throw new HttpError(413, "too_large", "Memory digest too large.");
  const r = getDb().prepare("UPDATE strategies SET memory = ? WHERE id = ? AND account_id = ?").run(j(envelope), id, accountId);
  if (r.changes !== 1) throw new HttpError(404, "not_found", "No such strategy.");
}

/**
 * Forget everything this agent remembers: the browser's long-term digest AND the enclave's
 * short-term checkpoint. A null `state` is what an edit leaves behind, so the agent opens a
 * fresh one (new epoch, zero trade counters) on its next tick.
 *
 * `state_cleared_at` is a one-shot barrier against the tick already in flight: that tick read the
 * old checkpoint before this call and would write it straight back. `receiveResults` refuses a
 * state write while the barrier is set, and `agentWork` lifts it as it serves the cleared state,
 * so the next tick's write lands normally. A tick that spans a whole serve-and-clear cycle could
 * still slip through; the user would press Forget again.
 *
 * It also pauses the strategy, in the same statement. A running agent would otherwise re-brief
 * itself from the old thesis within seconds and rebuild the memory just cleared. Forget leaves a
 * clean slate on the existing brief and levers; the user presses Resume to start it again.
 */
export function forgetStrategyMemory(accountId: string, id: string): void {
  const r = getDb()
    .prepare("UPDATE strategies SET memory = NULL, state = NULL, state_cleared_at = ?, status = 'paused', updated_at = ? WHERE id = ? AND account_id = ?")
    .run(Date.now(), Date.now(), id, accountId);
  if (r.changes !== 1) throw new HttpError(404, "not_found", "No such strategy.");
}

/**
 * Restart: Forget plus a clean ledger. Drops the memory digest, the enclave checkpoint, every approval
 * and every receipt this agent has on the server, and leaves the brief, levers and name alone. Like
 * Forget it pauses the agent, so the old thesis can't rebuild the memory before the user resumes.
 */
export function restartStrategy(accountId: string, id: string): void {
  tx((db) => {
    forgetStrategyMemory(accountId, id);
    db.prepare("DELETE FROM approvals WHERE strategy_id = ? AND account_id = ?").run(id, accountId);
    db.prepare("DELETE FROM receipts WHERE strategy_id = ? AND account_id = ?").run(id, accountId);
  });
}

// ---- receipts, snapshots ---------------------------------------------------------------------

/** How long the server keeps a receipt after the user's browser has archived it. */
export const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** The browser archived these receipts locally. Only the caller's own rows are touched. */
export function ackReceipts(accountId: string, ids: string[]): number {
  if (ids.length === 0) return 0;
  const now = Date.now();
  return tx((db) => {
    const stmt = db.prepare("UPDATE receipts SET acked_at = ? WHERE id = ? AND account_id = ? AND acked_at IS NULL");
    let n = 0;
    for (const id of ids) n += Number(stmt.run(now, id, accountId).changes);
    return n;
  });
}

/** Delete receipts the browser archived, once they're older than the retention window. */
export function pruneReceipts(now = Date.now(), db = getDb()): number {
  return Number(db.prepare("DELETE FROM receipts WHERE acked_at IS NOT NULL AND created_at < ?").run(now - RECEIPT_RETENTION_MS).changes);
}

export function listReceipts(accountId: string, limit = 50): { id: string; strategyId: string; envelope: SealedEnvelope; attestationHash: string; createdAt: number }[] {
  const rows = getDb()
    .prepare("SELECT id, strategy_id, envelope, attestation_hash, created_at FROM receipts WHERE account_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(accountId, Math.min(200, Math.max(1, limit))) as Row[];
  return rows.map((r) => ({
    id: r.id as string,
    strategyId: r.strategy_id as string,
    envelope: SealedEnvelope.parse(p(r.envelope)),
    attestationHash: r.attestation_hash as string,
    createdAt: r.created_at as number,
  }));
}

export function getSnapshot(accountId: string): { envelope: SealedEnvelope; updatedAt: number } | null {
  const r = getDb().prepare("SELECT envelope, updated_at FROM snapshots WHERE account_id = ?").get(accountId) as Row | undefined;
  return r ? { envelope: SealedEnvelope.parse(p(r.envelope)), updatedAt: r.updated_at as number } : null;
}

// ---- approvals ---------------------------------------------------------------------------------

export type ApprovalStatus = "pending" | "approved" | "rejected" | "executed" | "failed" | "expired";

export function listApprovals(accountId: string): { id: string; strategyId: string; status: ApprovalStatus; envelope: SealedEnvelope; expiresAt: number; createdAt: number }[] {
  expireApprovals();
  const rows = getDb()
    .prepare("SELECT id, strategy_id, status, user_envelope, expires_at, created_at FROM approvals WHERE account_id = ? ORDER BY created_at DESC LIMIT 50")
    .all(accountId) as Row[];
  return rows.map((r) => ({
    id: r.id as string,
    strategyId: r.strategy_id as string,
    status: r.status as ApprovalStatus,
    envelope: SealedEnvelope.parse(p(r.user_envelope)),
    expiresAt: r.expires_at as number,
    createdAt: r.created_at as number,
  }));
}

export function decideApproval(accountId: string, id: string, decision: "approve" | "reject", signed: ApprovalSignature | null): void {
  expireApprovals();
  const now = Date.now();
  const r = getDb()
    .prepare("UPDATE approvals SET status = ?, signed = ?, updated_at = ? WHERE id = ? AND account_id = ? AND status = 'pending'")
    .run(decision === "approve" ? "approved" : "rejected", signed ? j(signed) : null, now, id, accountId);
  if (r.changes !== 1) throw new HttpError(409, "conflict", "This proposal is no longer pending.");
}

/**
 * Clears one agent's approval history: everything no longer waiting on the user. An approved proposal
 * the enclave has yet to execute is kept, since deleting it would drop a trade the user signed.
 */
export function clearApprovalHistory(accountId: string, strategyId: string): number {
  expireApprovals();
  return Number(
    getDb()
      .prepare("DELETE FROM approvals WHERE account_id = ? AND strategy_id = ? AND status IN ('rejected','executed','failed','expired')")
      .run(accountId, strategyId).changes,
  );
}

function expireApprovals(): void {
  getDb().prepare("UPDATE approvals SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at < ?").run(Date.now(), Date.now());
}

// ---- agent side ------------------------------------------------------------------------------

/**
 * Everything the agent needs this tick. With `since` (the cursor it was last served), strategies
 * unchanged since then go as {id, rev} only: the agent opens every strategy every tick, but most
 * don't change between ticks, and their sealed blobs are most of the payload. A cursor ahead of
 * ours (a restored or reset database) gets everything in full.
 */
export function agentWork(since?: number): WorkResponse {
  expireApprovals();
  const db = getDb();
  const cursor = (db.prepare("SELECT value FROM counters WHERE name = 'strategy_rev'").get() as Row).value as number;
  const delta = since !== undefined && Number.isSafeInteger(since) && since >= 0 && since <= cursor;
  const cols = "id, account_id, status, envelope, state, memory, rev FROM strategies";
  const rows = (delta ? db.prepare(`SELECT ${cols} WHERE rev > ?`).all(since) : db.prepare(`SELECT ${cols}`).all()) as Row[];
  const strategies = rows.map((r) => ({
    id: r.id as string,
    accountId: r.account_id as string,
    status: r.status as StrategyStatus,
    envelope: SealedEnvelope.parse(p(r.envelope)),
    stateEnvelope: r.state ? SymEnvelope.parse(p(r.state)) : null,
    memoryEnvelope: r.memory ? SealedEnvelope.parse(p(r.memory)) : null,
    rev: r.rev as number,
  }));
  const unchanged = delta
    ? (db.prepare("SELECT id, rev FROM strategies WHERE rev <= ?").all(since) as Row[]).map((r) => ({ id: r.id as string, rev: r.rev as number }))
    : [];
  // The agent has now been served the cleared state, so a checkpoint it sends back is built on
  // that and may be stored. See forgetStrategyMemory.
  db.prepare("UPDATE strategies SET state_cleared_at = NULL WHERE state_cleared_at IS NOT NULL").run();
  const approvals = (
    db.prepare("SELECT id, strategy_id, account_id, status, agent_envelope, signed, expires_at FROM approvals WHERE status IN ('approved','rejected') AND handled_at IS NULL").all() as Row[]
  ).map((r) => ({
    id: r.id as string,
    strategyId: r.strategy_id as string,
    accountId: r.account_id as string,
    status: r.status as "approved" | "rejected",
    agentEnvelope: SymEnvelope.parse(p(r.agent_envelope)),
    signed: r.signed ? ApprovalSignature.parse(p(r.signed)) : null,
    expiresAt: r.expires_at as number,
  }));
  const pending = (db.prepare("SELECT DISTINCT strategy_id FROM approvals WHERE status = 'pending'").all() as Row[]).map((r) => r.strategy_id as string);
  // Only for accounts the agent works on this tick: it activates no account without a strategy.
  const recoveryAuths = (
    db.prepare("SELECT account_id, envelope FROM recovery_auths WHERE account_id IN (SELECT account_id FROM strategies)").all() as Row[]
  ).map((r) => ({ accountId: r.account_id as string, envelope: SealedEnvelope.parse(p(r.envelope)) }));
  // NOT limited to accounts with strategies, unlike recoveryAuths above: someone withdrawing has
  // often deleted theirs already, and that must not be what strands their funds.
  const withdrawRequests = (db.prepare("SELECT account_id, request_id, envelope FROM withdraw_requests WHERE status != 'done'").all() as Row[]).map((r) => ({
    accountId: r.account_id as string,
    requestId: r.request_id as string,
    envelope: SealedEnvelope.parse(p(r.envelope)),
  }));
  // Every account the app knows, so the agent can publish a delegate/agent key before the account
  // has any strategy (only ids, no strategy data).
  const knownAccounts = (db.prepare("SELECT account_id FROM accounts").all() as Row[]).map((r) => r.account_id as string);
  return { strategies, unchanged, cursor, approvals, pendingApprovalStrategyIds: pending, recoveryAuths, withdrawRequests, knownAccounts };
}

/** Applies one agent batch. Returns how many archived receipts were pruned (a count, for logs). */
export function applyResults(b: ResultsBatch): number {
  const now = Date.now();
  return tx((db) => {
    if (b.enclave) {
      db.prepare("INSERT INTO enclave (id, report, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET report = excluded.report, updated_at = excluded.updated_at").run(
        j(b.enclave),
        now,
      );
    }
    const accountOf = db.prepare("SELECT account_id FROM strategies WHERE id = ?");
    const owner = (strategyId: string) => (accountOf.get(strategyId) as Row | undefined)?.account_id as string | undefined;

    // AND state_cleared_at IS NULL: a Forget since this tick was served wins over its checkpoint.
    for (const s of b.states) db.prepare("UPDATE strategies SET state = ? WHERE id = ? AND state_cleared_at IS NULL").run(j(s.envelope), s.strategyId);
    for (const s of b.strategyStatus) db.prepare("UPDATE strategies SET status = ?, updated_at = ? WHERE id = ?").run(s.status, now, s.id);
    for (const r of b.receipts) {
      const acct = owner(r.strategyId);
      if (!acct) continue; // strategy deleted meanwhile
      db.prepare("INSERT OR IGNORE INTO receipts (id, strategy_id, account_id, envelope, attestation_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        r.id,
        r.strategyId,
        acct,
        j(r.envelope),
        r.attestationHash,
        now,
      );
    }
    for (const a of b.approvals) {
      const acct = owner(a.strategyId);
      if (!acct) continue;
      db.prepare(
        "INSERT OR IGNORE INTO approvals (id, strategy_id, account_id, user_envelope, agent_envelope, signed, status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 'pending', ?, ?, ?)",
      ).run(a.id, a.strategyId, acct, j(a.userEnvelope), j(a.agentEnvelope), a.expiresAt, now, now);
    }
    for (const u of b.approvalUpdates) {
      db.prepare(
        "UPDATE approvals SET status = ?, handled_at = ?, updated_at = ? WHERE id = ? AND status IN ('approved','rejected') AND handled_at IS NULL",
      ).run(u.status, now, now, u.id);
    }
    for (const s of b.snapshots) {
      // An error snapshot (onlyIfAbsent) fills in for a new account but never overwrites a good one.
      db.prepare(
        s.onlyIfAbsent
          ? "INSERT INTO snapshots (account_id, envelope, updated_at) VALUES (?, ?, ?) ON CONFLICT(account_id) DO NOTHING"
          : "INSERT INTO snapshots (account_id, envelope, updated_at) VALUES (?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET envelope = excluded.envelope, updated_at = excluded.updated_at",
      ).run(s.accountId, j(s.envelope), now);
    }
    for (const k of b.agentKeys) {
      db.prepare(
        "INSERT INTO agent_keys (account_id, statement, updated_at) VALUES (?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET statement = excluded.statement, updated_at = excluded.updated_at",
      ).run(k.accountId, j(k), now);
    }
    for (const k of b.agentFunctionKeys) {
      db.prepare(
        "INSERT INTO agent_function_keys (account_id, receiver_id, statement, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id, receiver_id) DO UPDATE SET statement = excluded.statement, updated_at = excluded.updated_at",
      ).run(k.accountId, k.receiverId, j(k), now);
    }
    for (const k of b.agentTradingKeys) {
      db.prepare(
        "INSERT INTO agent_trading_keys (account_id, trading_account_id, statement, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET trading_account_id = excluded.trading_account_id, statement = excluded.statement, updated_at = excluded.updated_at",
      ).run(k.accountId, k.tradingAccountId, j(k), now);
    }
    for (const k of b.agentSolanaDelegates) {
      db.prepare(
        "INSERT INTO agent_solana_delegates (account_id, delegate, statement, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET delegate = excluded.delegate, statement = excluded.statement, updated_at = excluded.updated_at",
      ).run(k.accountId, k.delegate, j(k), now);
    }
    for (const w of b.withdrawals) {
      // `done` retires the request, so the agent is never served it again. Anything else records
      // where it stands, matched on request_id so a report about a superseded request is ignored.
      if (w.status === "done") {
        db.prepare("DELETE FROM withdraw_requests WHERE account_id = ? AND request_id = ?").run(w.accountId, w.requestId);
      } else {
        db.prepare("UPDATE withdraw_requests SET status = ?, note = ?, updated_at = ? WHERE account_id = ? AND request_id = ?").run(
          w.status,
          w.note,
          now,
          w.accountId,
          w.requestId,
        );
      }
    }
    return pruneReceipts(now, db);
  });
}
