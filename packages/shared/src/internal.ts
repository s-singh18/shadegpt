// The app ↔ agent contract. The agent only ever calls out: once per tick it pulls its work
// (GET /api/internal/work) and pushes all results in one batch (POST /api/internal/results).
// The app never calls into the enclave. Everything user-specific in here is sealed.
import { z } from "zod";
import { AgentFunctionKeyStatement, AgentKeyStatement, AgentSolanaDelegateStatement, AgentTradingKeyStatement, AttestationReport } from "./attestation";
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
  /** The row's revision: bumped on every change to it. Lets the app send only what changed. */
  rev: z.number().int().nonnegative().optional(),
});
export type WorkStrategy = z.infer<typeof WorkStrategy>;

/** A strategy unchanged since the agent's cursor: the agent uses its cached copy at this rev. */
export const WorkStrategyRef = z.object({ id: z.uuid(), rev: z.number().int().nonnegative() });
export type WorkStrategyRef = z.infer<typeof WorkStrategyRef>;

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
  /**
   * Every strategy in full, or, when the agent asked with ?since=<cursor>, only those changed
   * since then; the rest are in `unchanged`. Every strategy is in one list or the other, so one
   * in neither was deleted.
   */
  strategies: z.array(WorkStrategy),
  unchanged: z.array(WorkStrategyRef).optional(),
  /** Pass back as ?since= next time. Absent from an app that doesn't serve deltas. */
  cursor: z.number().int().nonnegative().optional(),
  approvals: z.array(WorkApproval),
  /** Strategy ids that already have an undecided approval (don't stack another). */
  pendingApprovalStrategyIds: z.array(z.uuid()),
  /**
   * Testnet mode: each account's recovery-key authorization, sealed to the enclave
   * (aad.recovery). The agent adds a key to a trading account only on one of these.
   */
  recoveryAuths: z.array(z.object({ accountId: z.string(), envelope: SealedEnvelope })).default([]),
  /**
   * Testnet mode: each account's signed withdrawal request, sealed to the enclave (aad.withdraw).
   * Unlike recoveryAuths these are NOT limited to accounts with strategies: someone withdrawing is
   * often someone who has already deleted theirs.
   */
  withdrawRequests: z.array(z.object({ accountId: z.string(), requestId: z.uuid(), envelope: SealedEnvelope })).default([]),
  /**
   * Every account the app knows, so the agent can publish a delegate/agent key the moment the
   * account exists — before it has any strategy — and the owner can name the agent on chain right
   * away. Only account ids cross the wire (no strategy data). Accounts with strategies are included
   * too, so the agent's publishing pass can simply take the union. Defaulted for an older app.
   */
  knownAccounts: z.array(z.string()).default([]),
});
export type WorkResponse = z.infer<typeof WorkResponse>;

export const ApprovalFinalStatus = z.enum(["executed", "failed", "rejected", "expired"]);

/** What the agent reports back about a withdrawal. `done` retires the request. */
export const WithdrawStatus = z.enum(["pending", "done", "failed"]);
export type WithdrawStatus = z.infer<typeof WithdrawStatus>;

/** A note is for the user, so it stays short and carries no account id and no amount. */
export const WithdrawUpdate = z.object({
  accountId: z.string(),
  requestId: z.uuid(),
  status: WithdrawStatus,
  note: z.string().max(160),
});
export type WithdrawUpdate = z.infer<typeof WithdrawUpdate>;

export const ResultsBatch = z.object({
  enclave: AttestationReport.nullable(),
  receipts: z.array(z.object({ id: z.uuid(), strategyId: z.uuid(), envelope: SealedEnvelope, attestationHash: z.string() })),
  approvals: z.array(
    z.object({ id: z.uuid(), strategyId: z.uuid(), userEnvelope: SealedEnvelope, agentEnvelope: SymEnvelope, expiresAt: z.number() }),
  ),
  approvalUpdates: z.array(z.object({ id: z.uuid(), status: ApprovalFinalStatus })),
  states: z.array(z.object({ strategyId: z.uuid(), envelope: SymEnvelope })),
  strategyStatus: z.array(z.object({ id: z.uuid(), status: StrategyStatus })),
  snapshots: z.array(
    z.object({
      accountId: z.string(),
      envelope: SealedEnvelope,
      /**
       * Store this snapshot only if the account has none yet. Set for an error snapshot (the market
       * was down) so a failed read never overwrites the last good snapshot, but a brand-new account
       * still gets a dated status instead of an endless spinner.
       */
      onlyIfAbsent: z.boolean().optional(),
    }),
  ),
  agentKeys: z.array(AgentKeyStatement),
  /** Testnet mode: one scoped function-call key per contract the agent must call. */
  agentFunctionKeys: z.array(AgentFunctionKeyStatement),
  /** Testnet mode: the agent's full-access key per account; its implicit account is the funded trading account. */
  agentTradingKeys: z.array(AgentTradingKeyStatement),
  /** Testnet mode: how each account's withdrawal is going, so the browser can show progress. */
  withdrawals: z.array(WithdrawUpdate).default([]),
  /** Solana: the enclave's delegate key per account, for the owner to name on their vault. */
  agentSolanaDelegates: z.array(AgentSolanaDelegateStatement).default([]),
});
export type ResultsBatch = z.infer<typeof ResultsBatch>;

export function emptyResults(): ResultsBatch {
  return { enclave: null, receipts: [], approvals: [], approvalUpdates: [], states: [], strategyStatus: [], snapshots: [], agentKeys: [], agentFunctionKeys: [], agentTradingKeys: [], withdrawals: [], agentSolanaDelegates: [] };
}

/** NEP-413 recipient for every signature this app asks for. */
export const NEP413_RECIPIENT = "shadegpt";
