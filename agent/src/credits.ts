// Per-account inference allowance (packages/shared/src/credits.ts), held in enclave memory. Off
// unless AI_CREDITS=1. It gates only model calls: stops, take-profits and liquidation guards are
// code that runs before the model, so running out can never disable them.
//
// Survives a restart through creditStore.ts. Deposits are proved and re-checked in creditsDesk.ts.
import {
  type CreditTier,
  DAY_MS,
  type DepositRecord,
  NO_DEPOSIT,
  PROOF_GAP_MS,
  type TokenPrice,
  checkCreditTiers,
  eligibleLp,
  nextTierAt,
  recordLedgerChange,
  recordProof,
  tierFor,
  usageCostMicros,
} from "@shade/shared";
import { type PrivateAccount, sharesProofMatches } from "@shade/shared/privateAccount";
import { type Opening, valueOfShares } from "@shade/shared/shadePool";
import { z } from "zod";

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface CreditsConfig {
  tiers: readonly CreditTier[];
  /** False: only the free tier is on offer, and no deposit is read or asked for. */
  depositTiers: boolean;
  price: TokenPrice;
  /** Every account together, a day. The hard ceiling on what we pay. */
  globalDailyUsdMicros: bigint;
  /** Charged when a provider reports no usage, so a missing field is never a free call. */
  fallbackUsage: TokenUsage;
}

export interface Allowance {
  tier: string;
  dailyUsdMicros: bigint;
  usedUsdMicros: bigint;
  allowed: boolean;
  /** Why not, for the user. Null while allowed. */
  notice: string | null;
}

export const OUT_OF_CREDITS = "You've used today's AI allowance. It resets at 00:00 UTC.";
export const BUDGET_SPENT = "AI is paused for everyone until 00:00 UTC: today's shared budget is used up.";

interface Deposit {
  record: DepositRecord;
  /** Hex, as last proved. */
  commitment: string;
  shares: bigint;
  /** Reply keys that came with a valid opening, which only the owner has: they may read the account's usage. */
  replyKeys: string[];
}
/** The account a proof is about, as read from chain. */
type Proved = Pick<PrivateAccount, "owner" | "commitment"> & Partial<Pick<PrivateAccount, "hub">>;
const MAX_REPLY_KEYS = 5;
const REVALUE_MS = 3_600_000;

const Big = z.string().regex(/^\d+$/).transform(BigInt);
/** The meter as creditStore.ts seals it. */
export const CreditsState = z.object({
  v: z.literal(1),
  day: z.number().int(),
  total: Big,
  used: z.array(z.tuple([z.string(), Big])),
  notified: z.array(z.string()),
  deposits: z.array(
    z.tuple([
      z.string(),
      z.object({
        proofs: z.array(z.object({ at: z.number(), lpUsdMicros: Big })),
        changedAt: z.number().nullable(),
        commitment: z.string(),
        shares: Big,
        replyKeys: z.array(z.string()),
      }),
    ]),
  ),
});
export type CreditsState = z.infer<typeof CreditsState>;

const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export class CreditMeter {
  private day = -1;
  private total = 0n;
  private readonly used = new Map<string, bigint>();
  private readonly notified = new Set<string>();
  private readonly deposits = new Map<string, Deposit>();
  /** Bumped by every change worth saving. */
  version = 0;

  constructor(
    private readonly cfg: CreditsConfig,
    private readonly now: () => number = Date.now,
  ) {
    const bad = checkCreditTiers(cfg.tiers);
    if (bad) throw new Error(`AI credits: ${bad}`);
  }

  private roll(): void {
    const day = Math.floor(this.now() / 86_400_000);
    if (day === this.day) return;
    this.day = day;
    this.total = 0n;
    this.used.clear();
    this.notified.clear();
  }

  allowance(accountId: string): Allowance {
    this.roll();
    const tier = tierFor(eligibleLp(this.deposits.get(accountId)?.record ?? NO_DEPOSIT, this.now()), this.cfg.tiers);
    const used = this.used.get(accountId) ?? 0n;
    const notice = used >= tier.dailyUsdMicros ? OUT_OF_CREDITS : this.total >= this.cfg.globalDailyUsdMicros ? BUDGET_SPENT : null;
    return { tier: tier.name, dailyUsdMicros: tier.dailyUsdMicros, usedUsdMicros: used, allowed: notice === null, notice };
  }

  /** After a call, at its real cost. Calls already in flight can pass the limit by their own cost. */
  charge(accountId: string, usage: TokenUsage | null | undefined): void {
    this.roll();
    const cost = usageCostMicros(usage ?? this.cfg.fallbackUsage, this.cfg.price);
    this.used.set(accountId, (this.used.get(accountId) ?? 0n) + cost);
    this.total += cost;
    this.version++;
  }

  /** True the first time today for this key: one receipt a day instead of one per tick. */
  firstNotice(key: string): boolean {
    this.roll();
    if (this.notified.has(key)) return false;
    this.notified.add(key);
    this.version++;
    return true;
  }

  /**
   * A deposit proof: counted only if the opening opens the commitment read from chain for this
   * account's own ledger. The caller reads `ledger` and `pool` from chain, never from the request.
   * `replyKey` is the key that came with an opening from the browser.
   */
  prove(accountId: string, opening: Opening, ledger: Proved, pool: { totalShares: bigint; reserveValue: bigint }, replyKey?: string): boolean {
    return sharesProofMatches(ledger, opening) && this.count(accountId, opening.shares, ledger, pool, replyKey);
  }

  /** The same from the enclave's own copy, which only the cluster could have sealed for it. */
  proveCopy(accountId: string, shares: bigint, ledger: Proved, pool: { totalShares: bigint; reserveValue: bigint }): boolean {
    return this.count(accountId, shares, ledger, pool);
  }

  private count(accountId: string, shares: bigint, ledger: Proved, pool: { totalShares: bigint; reserveValue: bigint }, replyKey?: string): boolean {
    if (ledger.owner !== accountId || !ledger.commitment) return false;
    const d = this.deposits.get(accountId);
    const commitment = toHex(ledger.commitment);
    const known = d?.replyKeys ?? [];
    const replyKeys = replyKey && !known.includes(replyKey) ? [...known, replyKey].slice(-MAX_REPLY_KEYS) : known;
    this.deposits.set(accountId, { record: d?.record ?? NO_DEPOSIT, commitment, shares, replyKeys });
    // The same ledger again adds nothing: revalue() already follows its value.
    const unchanged = d && d.commitment === commitment && d.record.changedAt === null;
    if (!unchanged) this.deposits.get(accountId)!.record = recordProof(d?.record ?? NO_DEPOSIT, valueOfShares(shares, pool.totalShares, pool.reserveValue), this.now());
    this.version++;
    return true;
  }

  /** The commitment now on chain (null: no ledger, or one that has exited): a change starts the grace period. */
  observe(accountId: string, commitment: Uint8Array | null): void {
    const d = this.deposits.get(accountId);
    if (!d || d.record.changedAt !== null || (commitment && d.commitment === toHex(commitment))) return;
    d.record = recordLedgerChange(d.record, this.now());
    this.version++;
  }

  /** An unchanged ledger still holds the same shares; what they're worth moves with the pool. At most hourly. */
  revalue(accountId: string, pool: { totalShares: bigint; reserveValue: bigint }): void {
    const d = this.deposits.get(accountId);
    const last = d?.record.proofs.at(-1);
    if (!d || !last || d.record.changedAt !== null || this.now() - last.at < REVALUE_MS) return;
    d.record = recordProof(d.record, valueOfShares(d.shares, pool.totalShares, pool.reserveValue), this.now());
    this.version++;
  }

  /** Accounts with a proof on file. Drops the ones whose grace period has run out: they count for nothing. */
  depositors(): string[] {
    for (const [id, d] of this.deposits) {
      if (d.record.changedAt !== null && this.now() - d.record.changedAt >= DAY_MS + PROOF_GAP_MS) {
        this.deposits.delete(id);
        this.version++;
      }
    }
    return [...this.deposits.keys()];
  }

  deposit(accountId: string): { status: "none" | "waiting" | "counted" | "changed"; next: { tier: string; at: number } | null } {
    const d = this.deposits.get(accountId);
    if (!d) return { status: "none", next: null };
    if (d.record.changedAt !== null) return { status: "changed", next: null };
    const next = nextTierAt(d.record, this.cfg.tiers, this.now());
    return next ? { status: "waiting", next: { tier: next.tier.name, at: next.at } } : { status: "counted", next: null };
  }

  /** Whether this reply key once came with a valid opening of the account's ledger. */
  knowsKey = (accountId: string, replyKey: string): boolean => this.deposits.get(accountId)?.replyKeys.includes(replyKey) ?? false;

  /** Drop the account's deposit. Today's usage stays. */
  forget(accountId: string): void {
    if (this.deposits.delete(accountId)) this.version++;
  }

  get tiers(): readonly CreditTier[] {
    return this.cfg.tiers;
  }

  /** JSON-safe, for sealing. */
  snapshot(): z.input<typeof CreditsState> {
    this.roll();
    return {
      v: 1,
      day: this.day,
      total: String(this.total),
      used: [...this.used].map(([k, v]) => [k, String(v)]),
      notified: [...this.notified],
      deposits: [...this.deposits].map(([k, d]) => [
        k,
        { proofs: d.record.proofs.map((p) => ({ at: p.at, lpUsdMicros: String(p.lpUsdMicros) })), changedAt: d.record.changedAt, commitment: d.commitment, shares: String(d.shares), replyKeys: d.replyKeys },
      ]),
    };
  }

  /** Add what was saved before the restart to whatever has happened since. Call once. */
  restore(s: CreditsState): void {
    this.roll();
    if (s.day === this.day) {
      for (const [k, v] of s.used) this.used.set(k, (this.used.get(k) ?? 0n) + v);
      for (const k of s.notified) this.notified.add(k);
      this.total += s.total;
    }
    for (const [k, { proofs, changedAt, ...rest }] of s.deposits) {
      const since = this.deposits.get(k);
      let record: DepositRecord = { proofs, changedAt };
      for (const p of since?.record.proofs ?? []) record = recordProof(record, p.lpUsdMicros, p.at);
      if (since && since.record.changedAt !== null) record = recordLedgerChange(record, since.record.changedAt);
      this.deposits.set(k, since ? { ...since, record, replyKeys: [...new Set([...rest.replyKeys, ...since.replyKeys])].slice(-MAX_REPLY_KEYS) } : { ...rest, record });
    }
  }
}

/** An OpenAI-style usage block, or null when the provider left it out. */
export const usageOf = (c: { usage?: { prompt_tokens?: number; completion_tokens?: number } | null }): TokenUsage | null =>
  c.usage && typeof c.usage.prompt_tokens === "number" && typeof c.usage.completion_tokens === "number"
    ? { promptTokens: c.usage.prompt_tokens, completionTokens: c.usage.completion_tokens }
    : null;
