// The app ↔ agent contract. The agent only ever calls out: once per tick it pulls its work
// (GET /api/internal/work) and pushes all results in one batch (POST /api/internal/results).
// The app never calls into the enclave. Everything user-specific in here is sealed.
import { z } from "zod";
import { AgentFunctionKeyStatement, AgentKeyStatement, AgentTradingKeyStatement, AttestationReport } from "./attestation";
import { SealedEnvelope, SymEnvelope } from "./envelope";
import { StrategyStatus } from "./strategy";

export const WorkStrategy = z.object({
  id: z.uuid(),
  accountId: z.string(),
  status: StrategyStatus,
  envelope: SealedEnvelope,
  stateEnvelope: SymEnvelope.nullable(),
  /** The browser's long-term memory digest, sealed to the enclave (aad.memory). */
  memoryEnvelope: SealedEnvelope.nullable().default(null),
});
export type WorkStrategy = z.infer<typeof WorkStrategy>;

export const ApprovalSignature = z.object({
  publicKey: z.string(),
  signature: z.string(),
  /** base64 32-byte NEP-413 nonce */
  nonce: z.string(),
});
export type ApprovalSignature = z.infer<typeof ApprovalSignature>;

/** A copilot approval the user has decided on, waiting for the agent to act. */
export const WorkApproval = z.object({
  id: z.uuid(),
  strategyId: z.uuid(),
  accountId: z.string(),
  status: z.enum(["approved", "rejected"]),
  agentEnvelope: SymEnvelope,
  signed: ApprovalSignature.nullable(),
  expiresAt: z.number(),
});
export type WorkApproval = z.infer<typeof WorkApproval>;

export const WorkResponse = z.object({
  strategies: z.array(WorkStrategy),
  approvals: z.array(WorkApproval),
  /** Strategy ids that already have an undecided approval (don't stack another). */
  pendingApprovalStrategyIds: z.array(z.uuid()),
  /**
   * Testnet mode: each account's recovery-key authorization, sealed to the enclave
   * (aad.recovery). The agent adds a key to a trading account only on one of these.
   */
  recoveryAuths: z.array(z.object({ accountId: z.string(), envelope: SealedEnvelope })).default([]),
});
export type WorkResponse = z.infer<typeof WorkResponse>;

export const ApprovalFinalStatus = z.enum(["executed", "failed", "rejected", "expired"]);

export const ResultsBatch = z.object({
  enclave: AttestationReport.nullable(),
  receipts: z.array(z.object({ id: z.uuid(), strategyId: z.uuid(), envelope: SealedEnvelope, attestationHash: z.string() })),
  approvals: z.array(
    z.object({ id: z.uuid(), strategyId: z.uuid(), userEnvelope: SealedEnvelope, agentEnvelope: SymEnvelope, expiresAt: z.number() }),
  ),
  approvalUpdates: z.array(z.object({ id: z.uuid(), status: ApprovalFinalStatus })),
  states: z.array(z.object({ strategyId: z.uuid(), envelope: SymEnvelope })),
  strategyStatus: z.array(z.object({ id: z.uuid(), status: StrategyStatus })),
  snapshots: z.array(z.object({ accountId: z.string(), envelope: SealedEnvelope })),
  agentKeys: z.array(AgentKeyStatement),
  /** Testnet mode: one scoped function-call key per contract the agent must call. */
  agentFunctionKeys: z.array(AgentFunctionKeyStatement),
  /** Testnet mode: the agent's full-access key per account; its implicit account is the funded trading account. */
  agentTradingKeys: z.array(AgentTradingKeyStatement),
});
export type ResultsBatch = z.infer<typeof ResultsBatch>;

export function emptyResults(): ResultsBatch {
  return { enclave: null, receipts: [], approvals: [], approvalUpdates: [], states: [], strategyStatus: [], snapshots: [], agentKeys: [], agentFunctionKeys: [], agentTradingKeys: [] };
}

/** NEP-413 recipient for every signature this app asks for. */
export const NEP413_RECIPIENT = "shadenet";
