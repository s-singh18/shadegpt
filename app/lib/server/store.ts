// Every read and write of user data. Each user-facing query is scoped to the signed-in account.
import {
  AgentFunctionKeyStatement,
  AgentKeyStatement,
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

// ---- receipts, snapshots ---------------------------------------------------------------------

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

function expireApprovals(): void {
  getDb().prepare("UPDATE approvals SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at < ?").run(Date.now(), Date.now());
}

// ---- agent side ------------------------------------------------------------------------------

export function agentWork(): WorkResponse {
  expireApprovals();
  const db = getDb();
  const strategies = (db.prepare("SELECT id, account_id, status, envelope, state FROM strategies").all() as Row[]).map((r) => ({
    id: r.id as string,
    accountId: r.account_id as string,
    status: r.status as StrategyStatus,
    envelope: SealedEnvelope.parse(p(r.envelope)),
    stateEnvelope: r.state ? SymEnvelope.parse(p(r.state)) : null,
  }));
  const approvals = (
    db.prepare("SELECT id, strategy_id, account_id, status, agent_envelope, signed, expires_at FROM approvals WHERE status IN ('approved','rejected')").all() as Row[]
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
  return { strategies, approvals, pendingApprovalStrategyIds: pending };
}

export function applyResults(b: ResultsBatch): void {
  const now = Date.now();
  tx((db) => {
    if (b.enclave) {
      db.prepare("INSERT INTO enclave (id, report, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET report = excluded.report, updated_at = excluded.updated_at").run(
        j(b.enclave),
        now,
      );
    }
    const accountOf = db.prepare("SELECT account_id FROM strategies WHERE id = ?");
    const owner = (strategyId: string) => (accountOf.get(strategyId) as Row | undefined)?.account_id as string | undefined;

    for (const s of b.states) db.prepare("UPDATE strategies SET state = ? WHERE id = ?").run(j(s.envelope), s.strategyId);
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
      db.prepare("UPDATE approvals SET status = ?, updated_at = ? WHERE id = ? AND status IN ('approved','rejected')").run(u.status, now, u.id);
    }
    for (const s of b.snapshots) {
      db.prepare(
        "INSERT INTO snapshots (account_id, envelope, updated_at) VALUES (?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET envelope = excluded.envelope, updated_at = excluded.updated_at",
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
  });
}
