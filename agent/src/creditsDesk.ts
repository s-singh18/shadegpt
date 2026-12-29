// Answers the browser's questions about its AI allowance, and checks deposits against the chain.
//
// A deposit is proved in one of two ways. The browser seals the opening of the owner's ledger to this
// enclave, and it must open the commitment on chain. Or, if the owner already named this enclave as
// their ledger's delegate, the enclave opens its own copy and the browser sends nothing.
//
// Who may read an account's usage: anyone can seal a request naming any account, our server included.
// So usage goes only to a reply key known to be the owner's: the receipt key in one of the account's
// own strategies, or a key that came with a valid opening. Everyone else gets the public tier table.
import { CREDITS_ACTION, type CreditsReplyPayload, type CreditsRequestPayload, decodeOpening, padCreditsReply } from "@shade/shared";
import { type LedgerState, decryptOpening, ledgerCipher, reserveValue } from "@shade/shared/shadePool";
import { type ShadePoolVenue, namesAgent } from "./adapters/shadePool";
import type { CreditMeter } from "./credits";

export interface DepositSource {
  venue: Pick<ShadePoolVenue, "pool" | "ledger" | "ledgerMany" | "mxeKey">;
  /** This enclave's x25519 secret for the account's ledger. */
  ledgerKeyFor(accountId: string): Uint8Array;
}

type PoolValue = { totalShares: bigint; reserveValue: bigint };

const READ_TIMEOUT_MS = 10_000;
/** How often a status request may make the enclave look for its own copy of a ledger. */
const OWN_COPY_EVERY_MS = 5 * 60_000;
export const SWEEP_MS = 10 * 60_000;

function timed<T>(p: Promise<T>): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, no) => (t = setTimeout(() => no(new Error("chain read timed out")), READ_TIMEOUT_MS)))]).finally(() => clearTimeout(t));
}

export class CreditsDesk {
  private readonly triedOwnCopy = new Map<string, number>();

  constructor(
    private readonly meter: CreditMeter | null,
    private readonly source: DepositSource | null,
    /** Whether a reply key is the receipt key in one of the account's own strategies. */
    private readonly ownsKey: (accountId: string, replyPubKey: string) => boolean,
    private readonly now: () => number = Date.now,
  ) {}

  private async poolValue(): Promise<PoolValue | null> {
    const v = await timed(this.source!.venue.pool());
    return v && { totalShares: v.state.totalShares, reserveValue: reserveValue(v.reserves.base, v.reserves.quote, v.state.price, v.state.baseScale) };
  }

  /** Prove from the copy sealed to this enclave, if the owner names it as their delegate. */
  private async proveOwnCopy(accountId: string, ledger: LedgerState, pool: PoolValue): Promise<boolean> {
    const secret = this.source!.ledgerKeyFor(accountId);
    if (!ledger.funded || ledger.exited || !namesAgent(ledger, secret)) return false;
    try {
      const mxe = await timed(this.source!.venue.mxeKey());
      return this.meter!.prove(accountId, decryptOpening(ledgerCipher(secret, mxe), ledger.agentOpening), ledger, pool);
    } catch {
      return false; // the copy isn't sealed to this key yet
    }
  }

  /** A failed chain read is not a refusal: the browser asks again, and nothing on file changes. */
  private async proveFrom(r: CreditsRequestPayload): Promise<boolean> {
    try {
      const [ledger, pool] = await Promise.all([timed(this.source!.venue.ledger(r.accountId)), this.poolValue()]);
      if (!ledger || !pool || !ledger.funded || ledger.exited) return false;
      return this.meter!.prove(r.accountId, decodeOpening(r.opening), ledger, pool, r.replyPubKey);
    } catch {
      return false;
    }
  }

  private async lookForOwnCopy(accountId: string): Promise<void> {
    if (this.now() - (this.triedOwnCopy.get(accountId) ?? -Infinity) < OWN_COPY_EVERY_MS) return;
    this.triedOwnCopy.set(accountId, this.now());
    try {
      const [ledger, pool] = await Promise.all([timed(this.source!.venue.ledger(accountId)), this.poolValue()]);
      if (ledger && pool) await this.proveOwnCopy(accountId, ledger, pool);
    } catch {
      // try again after OWN_COPY_EVERY_MS
    }
  }

  async answer(r: CreditsRequestPayload): Promise<CreditsReplyPayload> {
    const m = this.meter;
    const base = { v: 1 as const, kind: "credits" as const, requestId: r.requestId };
    if (!m) return padCreditsReply({ ...base, enabled: false, canProve: false, tiers: [], account: null, proved: null, repliedAt: this.now() });

    let proved: boolean | null = null;
    if (r.action === CREDITS_ACTION.prove) proved = this.source ? await this.proveFrom(r) : false;
    const known = m.knowsKey(r.accountId, r.replyPubKey) || this.ownsKey(r.accountId, r.replyPubKey);
    if (known && r.action === CREDITS_ACTION.forget) m.forget(r.accountId);
    else if (known && this.source && !proved && ["none", "changed"].includes(m.deposit(r.accountId).status)) await this.lookForOwnCopy(r.accountId);

    let account: CreditsReplyPayload["account"] = null;
    if (known) {
      const a = m.allowance(r.accountId);
      const d = m.deposit(r.accountId);
      account = { tier: a.tier, dailyUsdMicros: String(a.dailyUsdMicros), usedUsdMicros: String(a.usedUsdMicros), notice: a.notice, deposit: d.status, next: d.next };
    }
    return padCreditsReply({
      ...base,
      enabled: true,
      canProve: !!this.source,
      tiers: m.tiers.map((t) => ({ name: t.name, minLpUsdMicros: String(t.minLpUsdMicros), dailyUsdMicros: String(t.dailyUsdMicros) })),
      account,
      proved,
      repliedAt: this.now(),
    });
  }

  /**
   * Compare every proved deposit with the chain. Unchanged ones are revalued; changed ones are proved
   * again from the enclave's own copy where it has one, and otherwise start their grace period. If the
   * chain can't be read this throws and changes nothing.
   */
  async sweep(): Promise<{ checked: number; changed: number }> {
    if (!this.meter || !this.source) return { checked: 0, changed: 0 };
    const ids = this.meter.depositors();
    if (!ids.length) return { checked: 0, changed: 0 };
    const { venue } = this.source;
    const [pool, ledgers] = await Promise.all([this.poolValue(), timed(venue.ledgerMany ? venue.ledgerMany(ids) : Promise.all(ids.map((id) => venue.ledger(id))))]);
    if (!pool) throw new Error("the pool can't be read");
    for (const [i, id] of ids.entries()) {
      const l = ledgers[i];
      this.meter.observe(id, l && !l.exited ? l.commitment : null);
      if (this.meter.deposit(id).status !== "changed") this.meter.revalue(id, pool);
      else if (l) await this.proveOwnCopy(id, l, pool);
    }
    return { checked: ids.length, changed: ids.filter((id) => this.meter!.deposit(id).status === "changed").length };
  }
}
