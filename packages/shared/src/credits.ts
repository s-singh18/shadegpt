// AI credit tiers: how much inference an account may use a day, from what it provides to the pool.
// Paid for by us, not from pool fees (decided 2026-12-29). Runs in the enclave, which is the only
// place that sees both the proved deposit and the usage; the server gets neither.
//
// A deposit is proved by opening the ledger's on-chain commitment (shadePool.ts `openingMatches`),
// so no circuit is involved. All money here is integer micro-USD.

export const DAY_MS = 86_400_000;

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

/** Add a verified proof. Keeps the last proof from before the window, which still covers its start. */
export function recordProof(r: DepositRecord, lpUsdMicros: bigint, now: number): DepositRecord {
  const proofs = [...r.proofs, { at: now, lpUsdMicros }];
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

/** USD per 1M tokens, as providers list it. */
export interface TokenPrice {
  in: number;
  out: number;
}

/** Micro-USD for a call, rounded up. $1 per 1M tokens is exactly 1 micro-USD per token. */
export const usageCostMicros = (u: { promptTokens: number; completionTokens: number }, p: TokenPrice): bigint =>
  BigInt(Math.ceil(u.promptTokens * p.in + u.completionTokens * p.out));
