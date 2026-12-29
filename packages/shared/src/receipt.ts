// What the enclave writes back. Each record is sealed to the user's receiptPubKey before it leaves
// the enclave, so our server stores only ciphertext. Only the user's browser can open it.
import { z } from "zod";
import { Asset } from "./assets";
import { AgentDecision } from "./decision";
import { canonicalJson, sha256Hex } from "./envelope";
import { GuardrailResult, Violation } from "./guardrails";
import { LpPositionSummary, LpReceipt } from "./lp";
import { PerpPositionSummary, PerpReceipt } from "./perpStrategy";

const Amounts = z.object({ USDC: z.number(), NEAR: z.number(), ETH: z.number(), SOL: z.number() });

export const TradeProposal = z.object({
  fromAsset: Asset,
  toAsset: Asset,
  amountUsd: z.number().positive(),
  /** Amount of fromAsset to sell, human units. */
  amountIn: z.number().positive(),
  /** Who proposed it: the LLM, or a deterministic take-profit / stop-loss rule. */
  source: z.enum(["llm", "take_profit", "stop_loss"]),
  reasoning: z.string().max(1200),
});
export type TradeProposal = z.infer<typeof TradeProposal>;

export const QuoteSummary = z.object({
  provider: z.enum(["1click", "mock", "rhea-testnet", "jupiter", "oracle", "shade-pool"]),
  fromAsset: Asset,
  toAsset: Asset,
  /** Smallest units, as the solver quoted them. */
  amountIn: z.string(),
  amountOut: z.string(),
  minAmountOut: z.string(),
  amountInUsd: z.number(),
  amountOutUsd: z.number(),
  slippageToleranceBps: z.number(),
  priceImpactBps: z.number(),
  expiresAt: z.number(),
  /** sha256 of the solver's raw quote response, for matching against later execution. */
  quoteHash: z.string(),
});
export type QuoteSummary = z.infer<typeof QuoteSummary>;

export const LlmAttestation = z.object({
  provider: z.enum(["near-ai", "phala", "local", "mock"]),
  modelId: z.string(),
  chatId: z.string().nullable(),
  /** Per-response signature from the provider: NEAR AI's over request/response hashes, or Phala's ACI receipt signature. */
  signature: z.string().nullable(),
  signingAddress: z.string().nullable(),
  signedText: z.string().nullable(),
  /**
   * The prompt was encrypted to an attested model key (NEAR AI E2EE v4), so the gateway saw only
   * routing metadata. Defaults false so receipts sealed before E2EE still parse.
   */
  encrypted: z.boolean().default(false),
  /** The quote-bound model public key the prompt was encrypted to, hex. */
  modelPubKey: z.string().nullable().default(null),
  /**
   * Phala ACI E2EE version the prompt was field-encrypted under ("2.1" or "2"), to the gateway
   * TEE's attested key. null when not used (NEAR AI, or Phala over pinned TLS only).
   */
  e2eeVersion: z.string().max(10).nullable().default(null),
  /** Who signed the response receipt: the model's own TEE, or the gateway. */
  signatureKind: z.enum(["provider_tee", "gateway"]).nullable().default(null),
  /** Intel TCB status of the attestation report that was accepted. */
  tcbStatus: z.string().max(40).nullable().default(null),
  /** null = not attempted; false = the receipt could not be fetched or did not verify. */
  responseVerified: z.boolean().nullable().default(null),
  // Phala Confidential AI (ACI) only. All default null so receipts sealed before these existed
  // still parse. The prompt reaches Phala's gateway over TLS pinned to its attested keyset, so
  // the gateway TEE sees plaintext; these record which attested gateway that was and whether it
  // reported a verified upstream model TEE.
  /** The gateway's signed receipt id (rcpt-…). */
  receiptId: z.string().max(200).nullable().default(null),
  /** sha256:… digest of the attested gateway keyset the TLS channel was pinned to. */
  keysetDigest: z.string().max(100).nullable().default(null),
  /** sha256:… compose hash measured into the gateway's TDX quote. */
  composeHash: z.string().max(100).nullable().default(null),
  /** The verified upstream session the gateway forwarded the prompt over. */
  upstreamSessionId: z.string().max(200).nullable().default(null),
  /** The receipt recorded upstream.verified with result "verified" and required true. */
  upstreamVerified: z.boolean().nullable().default(null),
});
export type LlmAttestation = z.infer<typeof LlmAttestation>;

export const AttestationRef = z.object({
  mode: z.enum(["tee", "dev"]),
  /** sha256 over the enclave measurements (or "dev" marker). */
  measurementHash: z.string(),
  /** sha256 of the enclave's attestation quote. */
  quoteHash: z.string(),
  llm: LlmAttestation.nullable(),
});
export type AttestationRef = z.infer<typeof AttestationRef>;

export const ReceiptStatus = z.enum([
  "hold", // model said HOLD, nothing to do
  "blocked", // guardrails refused the proposed trade
  "pending_approval", // copilot: waiting for the user
  "rejected", // copilot: the user said no
  "expired", // copilot: nobody approved in time
  "simulated", // execution disabled (dev): would have traded
  "submitted", // intent signed and handed to the solver network
  "failed", // execution was attempted and failed
  "paused_drawdown", // daily drawdown limit hit: agent paused
  "paused_idle", // held pauseAfterConsecutiveHolds times in a row: agent stood down
  "paused_complete", // maxLifetimeTrades reached: agent paused
  "paused_blocked", // guardrails refused too many proposals in a row (or Autopilot has no Max trades): agent paused
  "paused_failing", // too many failed executions in a row: agent paused
  "llm_invalid", // model output didn't parse: held
  "error", // something else failed: held
]);
export type ReceiptStatus = z.infer<typeof ReceiptStatus>;

export const SignalReading = z.object({
  source: z.enum(["fearGreed", "funding", "webhook"]),
  ok: z.boolean(),
  /** Structured numbers only. Raw remote text never reaches the prompt or the receipt. */
  values: z.record(z.string(), z.union([z.number(), z.boolean(), z.string().max(40)])),
  /**
   * True when this reading is sample data (MockSignals), not a real feed. The browser and the
   * prompt label it so a mock reading is never shown or reasoned about as real market data.
   * Defaulted so older sealed receipts, which predate the flag, still open as not-sample.
   */
  sample: z.boolean().optional(),
});
export type SignalReading = z.infer<typeof SignalReading>;

export const ExecutionReceipt = z.object({
  v: z.literal(1),
  id: z.uuid(),
  strategyId: z.uuid(),
  at: z.number(),
  status: ReceiptStatus,
  decision: AgentDecision.nullable(),
  proposal: TradeProposal.nullable(),
  quote: QuoteSummary.nullable(),
  guardrail: GuardrailResult.nullable(),
  /** Hash of the signed intent, once submitted. */
  intentHash: z.string().nullable(),
  signals: z.array(SignalReading),
  portfolioValueUsd: z.number(),
  note: z.string().max(500).nullable(),
  attestation: AttestationRef,
  /**
   * The agent state checkpoint's sequence number after this tick. The browser keeps the highest
   * it has seen and sends it back in its memory digest, so the enclave can detect a stale
   * (rolled-back) checkpoint. Optional so older receipts still open.
   */
  stateSeq: z.number().int().min(0).optional(),
  /** The checkpoint lineage stateSeq belongs to (see StrategyState.epoch in the agent). */
  stateEpoch: z.string().max(36).optional(),
  /** True when this receipt's trade moved balances and entered the agent's trade memory. */
  tradeRecorded: z.boolean().optional(),
  /** LP strategies: the action and its numbers. Swap receipts leave it out. */
  lp: LpReceipt.optional(),
  /** LP strategies: what validateLpAction refused (swap receipts use `guardrail`). */
  lpViolations: z.array(Violation).optional(),
  /** Perp strategies: the action and its numbers. Other receipts leave it out. */
  perp: PerpReceipt.optional(),
  /** Perp strategies: what validatePerpAction refused. */
  perpViolations: z.array(Violation).optional(),
});
export type ExecutionReceipt = z.infer<typeof ExecutionReceipt>;

export const ApprovalRequest = z.object({
  v: z.literal(1),
  id: z.uuid(),
  strategyId: z.uuid(),
  accountId: z.string(),
  proposal: TradeProposal,
  quote: QuoteSummary,
  guardrail: GuardrailResult,
  createdAt: z.number(),
  expiresAt: z.number(),
  /** sha256(canonical proposal): what the user signs to approve. */
  proposalHash: z.string(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;

export function proposalHash(p: TradeProposal, approvalId: string, strategyId: string): string {
  return sha256Hex(canonicalJson({ approvalId, strategyId, proposal: p }));
}

/** The NEP-413 message a wallet signs to approve a copilot trade. */
export function approvalMessage(approvalId: string, hash: string): string {
  return `Approve ShadeGPT.AI trade ${approvalId}\nproposal ${hash}`;
}

export const StrategyHealth = z.object({
  id: z.uuid(),
  paused: z.boolean(),
  pausedReason: z.string().nullable(),
  lastEvalAt: z.number().nullable(),
  /** Trades this run has executed (the agent's own counter, which Max trades checks), and the Max trades lever if set. */
  lifetimeTrades: z.number().int().min(0).optional(),
  maxLifetimeTrades: z.number().int().min(0).optional(),
  /** LP strategies: the position, the wallet that owns it, and which venue (mock is sample data; paper is virtual on live Orca reads). */
  lp: z
    .object({
      summary: LpPositionSummary,
      wallet: z.string().max(44),
      venue: z.enum(["orca", "meteora", "mainnet", "mock", "paper"]),
    })
    .optional(),
  /** Perp strategies: the position, the agent's perp wallet, and which venue (mock is sample data). */
  perp: z
    .object({
      summary: PerpPositionSummary,
      wallet: z.string().max(44),
      venue: z.enum(["jupiter", "mock"]),
    })
    .optional(),
});
export type StrategyHealth = z.infer<typeof StrategyHealth>;

/** Per-account dashboard data, sealed to the user each tick. */
export const AccountSnapshot = z.object({
  v: z.literal(1),
  accountId: z.string(),
  at: z.number(),
  balances: Amounts,
  prices: Amounts,
  valueUsd: z.number(),
  dayStartValueUsd: z.number().nullable(),
  balanceSource: z.enum(["confidential", "intents-public", "testnet-public", "vault-public", "ledger-private", "mock"]),
  strategies: z.array(StrategyHealth),
  /**
   * Set when the agent could not read this account's balances this tick. The numeric fields are
   * then placeholders: the browser shows the error, not stale balances. Absent on a good snapshot;
   * optional so older sealed snapshots still open.
   * - balances_unavailable: the market was down. Sent only if no snapshot exists yet, so a new
   *   account gets a dated status instead of an endless spinner; otherwise the last good one stays.
   * - balance_unreadable: the agent can't read the balance (no access, or its copy not re-sealed
   *   yet). Replaces the last good snapshot, which no longer shows what the agent sees.
   */
  error: z.enum(["balances_unavailable", "balance_unreadable"]).optional(),
  /** With balance_unreadable: why, in words the owner can act on (sealed to the owner). */
  errorNote: z.string().max(300).optional(),
});
export type AccountSnapshot = z.infer<typeof AccountSnapshot>;
