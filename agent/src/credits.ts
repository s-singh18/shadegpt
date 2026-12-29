// Per-account inference allowance (packages/shared/src/credits.ts), held in enclave memory. Off
// unless AI_CREDITS=1. It gates only model calls: stops, take-profits and liquidation guards are
// code that runs before the model, so running out can never disable them.
//
// NOT YET PERSISTED: a restart gives every account its full day back and forgets deposit proofs.
// Sealing this state, and the browser's proof submission, come next.
import {
  type CreditTier,
  type DepositRecord,
  NO_DEPOSIT,
  type TokenPrice,
  checkCreditTiers,
  eligibleLp,
  recordLedgerChange,
  recordProof,
  tierFor,
  usageCostMicros,
} from "@shade/shared";
import { type Opening, openingMatches, valueOfShares } from "@shade/shared/shadePool";

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface CreditsConfig {
  tiers: readonly CreditTier[];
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
}

export const OUT_OF_CREDITS = "You've used today's AI allowance. It resets at 00:00 UTC; providing more to the pool raises it.";

export class CreditMeter {
  private day = -1;
  private total = 0n;
  private readonly used = new Map<string, bigint>();
  private readonly notified = new Set<string>();
  private readonly deposits = new Map<string, { record: DepositRecord; commitment: string }>();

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
    return { tier: tier.name, dailyUsdMicros: tier.dailyUsdMicros, usedUsdMicros: used, allowed: used < tier.dailyUsdMicros && this.total < this.cfg.globalDailyUsdMicros };
  }

  /** After a call, at its real cost. Calls already in flight can pass the limit by their own cost. */
  charge(accountId: string, usage: TokenUsage | null | undefined): void {
    this.roll();
    const cost = usageCostMicros(usage ?? this.cfg.fallbackUsage, this.cfg.price);
    this.used.set(accountId, (this.used.get(accountId) ?? 0n) + cost);
    this.total += cost;
  }

  /** True the first time today for this key: one receipt a day instead of one per tick. */
  firstNotice(key: string): boolean {
    this.roll();
    if (this.notified.has(key)) return false;
    this.notified.add(key);
    return true;
  }

  /**
   * A deposit proof: counted only if the opening opens the commitment read from chain for this
   * account's own ledger. The caller reads `ledger` and `pool` from chain, never from the request.
   */
  prove(accountId: string, opening: Opening, ledger: { owner: string; commitment: Uint8Array }, pool: { totalShares: bigint; reserveValue: bigint }): boolean {
    if (ledger.owner !== accountId || !openingMatches(opening, ledger.commitment)) return false;
    const record = this.deposits.get(accountId)?.record ?? NO_DEPOSIT;
    this.deposits.set(accountId, {
      record: recordProof(record, valueOfShares(opening.shares, pool.totalShares, pool.reserveValue), this.now()),
      commitment: Buffer.from(ledger.commitment).toString("hex"),
    });
    return true;
  }

  /** The commitment now on chain: a change starts the grace period. */
  observe(accountId: string, commitment: Uint8Array): void {
    const d = this.deposits.get(accountId);
    if (d && d.commitment !== Buffer.from(commitment).toString("hex")) this.deposits.set(accountId, { ...d, record: recordLedgerChange(d.record, this.now()) });
  }
}

/** An OpenAI-style usage block, or null when the provider left it out. */
export const usageOf = (c: { usage?: { prompt_tokens?: number; completion_tokens?: number } | null }): TokenUsage | null =>
  c.usage && typeof c.usage.prompt_tokens === "number" && typeof c.usage.completion_tokens === "number"
    ? { promptTokens: c.usage.prompt_tokens, completionTokens: c.usage.completion_tokens }
    : null;
