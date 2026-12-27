// The strategy as the user writes it. This plaintext exists only in the user's browser and inside
// the enclave. Everywhere in between it is a SealedEnvelope (aad = strategy:<id>:<account>).
import { z } from "zod";
import { Levers } from "./levers";
import { LpConfig } from "./lp";
import { ModelId } from "./models";
import { PerpConfig } from "./perpStrategy";
import { isSolanaAddress } from "./solanaSign";

/** Named NEAR account (alice.near, bob.tg) or a 64-hex implicit account. */
export const NearAccountId = z
  .string()
  .min(2)
  .max(64)
  .regex(/^(?:[0-9a-f]{64}|(?:(?:[a-z\d]+[-_])*[a-z\d]+\.)*(?:[a-z\d]+[-_])*[a-z\d]+)$/, "not a NEAR account id");

/** A Solana address: base58 of a 32-byte ed25519 key. */
export const SolanaAccountId = z
  .string()
  .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "not a Solana address")
  .refine(isSolanaAddress, "not a Solana address");

/**
 * An account on either chain. The shape alone proves nothing: who owns the account is settled by
 * the deployment's chain-specific signature check (walletAuth.ts), never by which form matched.
 */
export const AccountId = z.union([NearAccountId, SolanaAccountId]);

/** The job an agent does. Only financial agents run in the enclave today. */
export const AgentType = z.enum(["financial", "security", "content"]);
export type AgentType = z.infer<typeof AgentType>;

export const StrategyPayload = z.object({
  v: z.literal(1),
  strategyId: z.uuid(),
  accountId: AccountId,
  name: z.string().min(1).max(80),
  /** The user's brief: the prompt the agent works from. */
  thesis: z.string().min(10).max(2000),
  /** Optional so strategies sealed before agent types existed still open. Missing means financial. */
  agentType: AgentType.optional(),
  /** The marketplace listing this agent was hired from, if any. */
  templateId: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(),
  levers: Levers,
  /** An LP strategy: manage a concentrated-liquidity position by rules. Absent for swap strategies. */
  lp: LpConfig.optional(),
  /** A perp strategy: trade one perpetual market by rules, with a stop on every position. Absent otherwise. */
  perp: PerpConfig.optional(),
  /**
   * The decision model this agent runs on: a MODEL_CATALOG id. Missing means the agent's default.
   * A plain id here, not the catalog check, so the enclave still opens a strategy whose model was
   * later dropped from the catalog; the agent holds that strategy instead.
   */
  model: ModelId.optional(),
  /** The user's X25519 public key (base64). Receipts, approvals and snapshots are sealed to it. */
  receiptPubKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "32-byte base64 key"),
  createdAt: z.number().int().positive(),
});
export type StrategyPayload = z.infer<typeof StrategyPayload>;

export const StrategyStatus = z.enum(["active", "paused"]);
export type StrategyStatus = z.infer<typeof StrategyStatus>;
