// AI credit tiers: how much inference an account may use a day, from what it provides to the pool.
// Paid for by us, not from pool fees (decided 2026-12-29). Runs in the enclave, which is the only
// place that sees both the proved deposit and the usage; the server gets neither.
//
// A deposit is proved by opening the ledger's on-chain commitment (shadePool.ts `openingMatches`),
// so no circuit is involved. All money here is integer micro-USD.

import { z } from "zod";

export const DAY_MS = 86_400_000;
/** A proof this soon after the ledger changed continues the last one. Any later and the clock restarts. */
export const PROOF_GAP_MS = 3_600_000;

export interface CreditTier {
  name: string;
  /** Minimum value of the account's pool shares. */
  minLpUsdMicros: bigint;
  dailyUsdMicros: bigint;
}

/** Placeholders until Sohil sets them. Ascending by minimum; the first is what everyone gets. */
export const DEFAULT_CREDIT_TIERS: readonly CreditTier[] = [
  { name: "Free", minLpUsdMicros: 0n, dailyUsdMicros: 20_000n },
  { name: "Bronze", minLpUsdMicros: 100_000_000n, dailyUsdMicros: 30_000n },
  { name: "Silver", minLpUsdMicros: 1_000_000_000n, dailyUsdMicros: 150_000n },
  { name: "Gold", minLpUsdMicros: 10_000_000_000n, dailyUsdMicros: 1_000_000n },
];

export function checkCreditTiers(tiers: readonly CreditTier[]): string | null {
  if (tiers[0]?.minLpUsdMicros !== 0n) return "the first tier must start at a deposit of 0";
  for (let i = 1; i < tiers.length; i++) {
    if (tiers[i]!.minLpUsdMicros <= tiers[i - 1]!.minLpUsdMicros) return "tiers must ascend by deposit";
    if (tiers[i]!.dailyUsdMicros < tiers[i - 1]!.dailyUsdMicros) return "a bigger deposit can't get a smaller allowance";
  }
  return null;
}

export const tierFor = (lpUsdMicros: bigint, tiers: readonly CreditTier[] = DEFAULT_CREDIT_TIERS): CreditTier =>
  [...tiers].reverse().find((t) => lpUsdMicros >= t.minLpUsdMicros) ?? tiers[0]!;

/** What the enclave remembers of an account's proved deposits. */
export interface DepositRecord {
  /** Oldest first. */
  proofs: { at: number; lpUsdMicros: bigint }[];
  /** When the ledger was first seen to differ from the last proof; null while it matches. */
  changedAt: number | null;
}
export const NO_DEPOSIT: DepositRecord = { proofs: [], changedAt: null };

/**
 * Add a verified proof. Keeps the last proof from before the window, which still covers its start.
 * If the ledger went unproved for longer than PROOF_GAP_MS, the older proofs say nothing about that
 * time, so the 24 h start again: otherwise one brief deposit a day would hold a tier.
 */
export function recordProof(r: DepositRecord, lpUsdMicros: bigint, now: number): DepositRecord {
  const gap = r.changedAt !== null && now - r.changedAt > PROOF_GAP_MS;
  const proofs = [...(gap ? [] : r.proofs), { at: now, lpUsdMicros }];
  while (proofs.length > 1 && proofs[1]!.at <= now - DAY_MS) proofs.shift();
  return { proofs, changedAt: null };
}

/** The ledger no longer matches the last proof: the old tier holds for a day, then lapses. */
export const recordLedgerChange = (r: DepositRecord, now: number): DepositRecord => (r.changedAt === null ? { ...r, changedAt: now } : r);

/**
 * The deposit that counts: the lowest proved over the last 24 h, and nothing until a proof is 24 h
 * old. So depositing, claiming and withdrawing earns nothing, and a withdrawal counts at once.
 */
export function eligibleLp(r: DepositRecord, now: number): bigint {
  if (r.changedAt !== null && now - r.changedAt >= DAY_MS) return 0n;
  const start = now - DAY_MS;
  let covering = -1;
  r.proofs.forEach((p, i) => {
    if (p.at <= start) covering = i;
  });
  if (covering < 0) return 0n;
  return r.proofs.slice(covering).reduce((m, p) => (p.lpUsdMicros < m ? p.lpUsdMicros : m), r.proofs[covering]!.lpUsdMicros);
}

/** When a proved deposit starts to count for more than it does now, or null if it already counts in full. */
export function nextTierAt(r: DepositRecord, tiers: readonly CreditTier[], now: number): { tier: CreditTier; at: number } | null {
  const last = r.proofs[r.proofs.length - 1];
  if (!last || r.changedAt !== null) return null;
  const tier = tierFor(last.lpUsdMicros, tiers);
  if (tier.minLpUsdMicros <= tierFor(eligibleLp(r, now), tiers).minLpUsdMicros) return null;
  let first = r.proofs.length - 1;
  while (first > 0 && r.proofs[first - 1]!.lpUsdMicros >= tier.minLpUsdMicros) first--;
  return { tier, at: r.proofs[first]!.at + DAY_MS };
}

/** USD per 1M tokens, as providers list it. */
export interface TokenPrice {
  in: number;
  out: number;
}

/** Micro-USD for a call, rounded up. $1 per 1M tokens is exactly 1 micro-USD per token. */
export const usageCostMicros = (u: { promptTokens: number; completionTokens: number }, p: TokenPrice): bigint =>
  BigInt(Math.ceil(u.promptTokens * p.in + u.completionTokens * p.out));

// ── browser ↔ enclave ──
//
// Travels in the same sealed queue as chat (chat.ts), under the same aad, so our server can't tell a
// proof from a chat turn by its row. Sizes are fixed too: the opening is fixed-width hex and the reply
// is padded, because a sealed blob's length would otherwise hint at the amounts inside.

/** 0: how much have I used. 1: here is my deposit. 2: forget my deposit. */
export const CREDITS_ACTION = { status: 0, prove: 1, forget: 2 } as const;

const hex = (n: bigint, bytes: number) => n.toString(16).padStart(bytes * 2, "0");
export const NO_OPENING = "0".repeat(80);
/** quote, base, shares (8 bytes each) and salt (16), big-endian hex: always 80 characters. */
export const encodeOpening = (o: { quote: bigint; base: bigint; shares: bigint; salt: bigint }) => hex(o.quote, 8) + hex(o.base, 8) + hex(o.shares, 8) + hex(o.salt, 16);
export function decodeOpening(s: string): { quote: bigint; base: bigint; shares: bigint; salt: bigint; ok: true } {
  const at = (from: number, to: number) => BigInt(`0x${s.slice(from, to)}`);
  return { quote: at(0, 16), base: at(16, 32), shares: at(32, 48), salt: at(48, 80), ok: true };
}

export const CreditsRequestPayload = z.object({
  v: z.literal(1),
  kind: z.literal("credits"),
  requestId: z.uuid(),
  accountId: z.string().min(2).max(64),
  action: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  /** The opening of the owner's ledger for `prove`; zeros otherwise. */
  opening: z.string().regex(/^[0-9a-f]{80}$/),
  replyPubKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "32-byte base64 key"),
  createdAt: z.number().int().positive(),
});
export type CreditsRequestPayload = z.infer<typeof CreditsRequestPayload>;

const Micros = z.string().regex(/^\d{1,20}$/);
export const CreditsReplyPayload = z.object({
  v: z.literal(1),
  kind: z.literal("credits"),
  requestId: z.uuid(),
  /** False: this agent doesn't meter AI, and the rest is empty. */
  enabled: z.boolean(),
  /** This agent can check a pool deposit on chain. */
  canProve: z.boolean(),
  tiers: z.array(z.object({ name: z.string().max(40), minLpUsdMicros: Micros, dailyUsdMicros: Micros })).max(10),
  /** Null unless the reply key is known to be the account owner's (see agent/src/creditsDesk.ts). */
  account: z
    .object({
      tier: z.string().max(40),
      dailyUsdMicros: Micros,
      usedUsdMicros: Micros,
      /** Why AI is paused, if it is. */
      notice: z.string().max(200).nullable(),
      /** none: no deposit proved. waiting: a higher tier starts at `next.at`. changed: the ledger moved since the last proof. */
      deposit: z.enum(["none", "waiting", "counted", "changed"]),
      next: z.object({ tier: z.string().max(40), at: z.number().int() }).nullable(),
    })
    .nullable(),
  /** For `prove`: whether the opening matched the ledger on chain. Null for anything else. */
  proved: z.boolean().nullable(),
  repliedAt: z.number().int().positive(),
  pad: z.string(),
});
export type CreditsReplyPayload = z.infer<typeof CreditsReplyPayload>;

const REPLY_CHARS = 2_000;
export function padCreditsReply(r: Omit<CreditsReplyPayload, "pad">): CreditsReplyPayload {
  return { ...r, pad: " ".repeat(Math.max(0, REPLY_CHARS - JSON.stringify(r).length)) };
}
