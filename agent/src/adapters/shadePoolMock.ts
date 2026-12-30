// An in-memory shade_pool for tests and development (CLAUDE.md rule 5). It follows the program's
// rules where the agent depends on them: the same quote math and refusals (stale price, delegate
// key and daily limit, short balance, per-trade cap, dust, reserve), real Rescue encryption of the
// openings and orders under a mock MXE key, commitments that open, and the epoch rules the keeper
// drives. Liquidity moves (`queueProvide`) follow the provide_v2 circuit: shares minted and burned at
// the reserve's value per share, refused (never reduced) on a short balance, a cap, dust, or a
// reserve that can't pay. Balances are kept in per-pool ledgers, as before the hub. It does not model custody transfers, computation accounts or exit mode.
import { solanaAddress } from "@shade/shared";
import {
  DEVNET_APP_POOL_PARAMS,
  type EncryptedLpOrder,
  type EncryptedOrder,
  type LedgerDelegateCaps,
  type PoolState,
  type ShadePoolConfig,
  askBid,
  buyOut,
  ledgerCipher,
  ledgerCommitment,
  quoteProvide,
  sellOut,
} from "@shade/shared/shadePool";
import { type PrivateAccount, ledgerAccount } from "@shade/shared/privateAccount";
import { perpHolds } from "@shade/shared/shadePerps";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import type { PoolView, ShadePoolVenue } from "./shadePool";

interface MockLedger {
  ownerX25519: Uint8Array;
  quote: bigint;
  base: bigint;
  shares: bigint;
  salt: bigint;
  ok: boolean;
  delegate: string | null;
  delegateX25519: Uint8Array;
  /** The key the agent's copy was sealed to at the last MPC step (the program's `agent_key()` then). */
  agentSealedTo: Uint8Array;
  caps: Required<LedgerDelegateCaps>;
  day: bigint;
  tradesToday: number;
  swapEpoch: bigint;
  funded: boolean;
  pendingSince: bigint;
}

const randomU128 = () => BigInt(`0x${Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString("hex")}`);

export class PoolRefusal extends Error {
  constructor(readonly code: string) {
    super(`shade_pool refused: ${code}`);
    this.name = "PoolRefusal";
  }
}

export class MockShadePoolVenue implements ShadePoolVenue {
  readonly mxeSecret = x25519.utils.randomSecretKey();
  readonly ledgers = new Map<string, MockLedger>();
  state: PoolState;
  reserves: { base: bigint; quote: bigint };
  /** Set to make this a pool with perps. */
  perps: PoolView["perps"] = null;
  currentSlot = 1_000n;
  /** What a refresh from any price account reads. */
  oracle: { price: bigint; confBps: number; publishTime: number };
  /** Every swap the pool accepted, for assertions. */
  readonly swaps: { owner: string; signer: string; buyBase: boolean; amount: bigint; ok: boolean }[] = [];
  /** Every liquidity move the pool accepted, for assertions. */
  readonly provides: { owner: string; signer: string; add: boolean; isBase: boolean; amount: bigint; out: bigint; ok: boolean }[] = [];
  /** Shares minted and burned in the open epoch; settle applies the net to `totalShares`. */
  private epochShares = { minted: 0n, burned: 0n };
  /** Set true to have the next swap stay in flight (its callback never lands). */
  stallNext = false;
  private offsets = 0n;

  constructor(
    readonly cfg: ShadePoolConfig,
    opts: { price: bigint; reserves?: { base: bigint; quote: bigint }; now?: () => number } = { price: 150_000_000n },
    private readonly now: () => number = opts.now ?? (() => Math.floor(Date.now() / 1000)),
  ) {
    const p = DEVNET_APP_POOL_PARAMS;
    this.oracle = { price: opts.price, confBps: 0, publishTime: this.now() };
    this.reserves = opts.reserves ?? { base: 100n * 1_000_000_000n, quote: 15_000n * 1_000_000n };
    this.state = {
      flowSeeded: true,
      baseMint: cfg.baseMint,
      quoteMint: cfg.quoteMint,
      baseScale: 1_000_000_000n,
      custodyBase: "11111111111111111111111111111112",
      custodyQuote: "11111111111111111111111111111113",
      reserveBase: "11111111111111111111111111111114",
      reserveQuote: "11111111111111111111111111111115",
      lpAuthority: "11111111111111111111111111111116",
      feeBps: p.feeBps,
      epochSlots: p.epochSlots,
      minOrders: p.minOrders,
      stallSlots: p.stallSlots,
      lpExitDelaySlots: p.lpExitDelaySlots,
      maxPriceAgeSecs: p.maxPriceAgeSecs,
      price: opts.price,
      pricePublishTime: BigInt(this.now()),
      quoteScale: 1_000_000n,
      quoteDecimals: 6,
      priceSource: p.priceSource,
      onHub: false,
      expectedFeedId: p.expectedFeedId,
      maxConfBps: p.maxConfBps,
      kConfBps: 0,
      kSkewBps: 0,
      targetBaseBps: p.targetBaseBps,
      maxSpreadBps: p.maxSpreadBps,
      confBps: 0,
      epoch: 0n,
      epochStartSlot: this.currentSlot,
      ordersInEpoch: 0,
      swapsPending: 0,
      settleSince: 0n,
      closing: false,
      lastCallbackSlot: 0n,
      exitMode: false,
      exitModeSlot: 0n,
      // The protocol seeded the whole reserve, at one share per quote unit of value.
      totalShares: (this.reserves.base * opts.price) / 1_000_000_000n + this.reserves.quote,
      protocolShares: (this.reserves.base * opts.price) / 1_000_000_000n + this.reserves.quote,
      shareValueE9: 1_000_000_000n,
      nav: [],
      exitPrice: 0n,
      exitNavSet: false,
      exitReserveValue: 0n,
      exitTotalShares: 0n,
    };
  }

  // ---- test helpers (what the owner does from the browser) ----

  deposit(owner: string, ownerX25519Public: Uint8Array, amounts: { quote?: bigint; base?: bigint }): void {
    const l = this.ledgers.get(owner) ?? {
      ownerX25519: ownerX25519Public,
      quote: 0n,
      base: 0n,
      shares: 0n,
      salt: randomU128(),
      ok: true,
      delegate: null,
      delegateX25519: new Uint8Array(32),
      agentSealedTo: ownerX25519Public,
      caps: { maxInQuote: 0n, maxInBase: 0n, maxTradesPerDay: 0, canProvide: false },
      day: 0n,
      tradesToday: 0,
      swapEpoch: 0n,
      funded: false,
      pendingSince: 0n,
    };
    l.quote += amounts.quote ?? 0n;
    l.base += amounts.base ?? 0n;
    l.salt = randomU128();
    l.funded = true;
    l.ok = true;
    this.reseal(l);
    this.ledgers.set(owner, l);
  }

  setDelegate(owner: string, delegate: string, delegateX25519: Uint8Array, caps: LedgerDelegateCaps): void {
    const l = this.ledgers.get(owner);
    if (!l) throw new Error("no ledger");
    // Like the program: only the key is stored. The agent's copy moves to it at the next MPC step.
    Object.assign(l, { delegate, delegateX25519, caps: { canProvide: false, ...caps } });
  }

  /** Like the program's revoke_delegate: clears the key and caps. The agent's last copy stays sealed to it. */
  revokeDelegate(owner: string): void {
    const l = this.ledgers.get(owner);
    if (!l) throw new Error("no ledger");
    Object.assign(l, { delegate: null, delegateX25519: new Uint8Array(32), caps: { maxInQuote: 0n, maxInBase: 0n, maxTradesPerDay: 0, canProvide: false } });
  }

  /** An MPC step re-seals the agent's copy to the ledger's current agent key. */
  private reseal(l: MockLedger): void {
    l.agentSealedTo = l.delegate ? l.delegateX25519 : l.ownerX25519;
  }

  // ---- the venue ----

  async pool(): Promise<PoolView | null> {
    return { address: "MockPoo1111111111111111111111111111111111111", state: { ...this.state }, reserves: { ...this.reserves }, perps: this.perps };
  }

  async ledger(owner: string): Promise<PrivateAccount | null> {
    const l = this.ledgers.get(owner);
    if (!l) return null;
    const seal = (to: Uint8Array) => {
      const nonce = globalThis.crypto.getRandomValues(new Uint8Array(16));
      const cts = ledgerCipher(this.mxeSecret, to).encrypt([l.quote, l.base, l.shares, l.salt, l.ok ? 1n : 0n], nonce);
      return { nonce: BigInt(`0x${Buffer.from(nonce).reverse().toString("hex")}`), ciphertexts: cts.map((c) => Uint8Array.from(c)) };
    };
    const ledger = {
      opening: seal(l.ownerX25519),
      agentOpening: seal(l.agentSealedTo),
      commitment: ledgerCommitment(l.quote, l.base, l.shares, l.salt),
      pool: "MockPoo1111111111111111111111111111111111111",
      owner,
      x25519: l.ownerX25519,
      delegate: l.delegate,
      delegateX25519: l.delegateX25519,
      maxInQuote: l.caps.maxInQuote,
      maxInBase: l.caps.maxInBase,
      maxTradesPerDay: l.caps.maxTradesPerDay,
      delegateCanProvide: l.caps.canProvide,
      day: l.day,
      tradesToday: l.tradesToday,
      swapEpoch: l.swapEpoch,
      funded: l.funded,
      pendingSince: l.pendingSince,
      exited: false,
      exitShares: 0n,
    };
    return ledgerAccount(ledger, { address: ledger.pool, state: this.state });
  }

  async mxeKey(): Promise<Uint8Array> {
    return x25519.getPublicKey(this.mxeSecret);
  }

  async slot(): Promise<bigint> {
    return this.currentSlot;
  }

  /**
   * The program's checks before an order is queued (`swap` and `provide` alike): the epoch is open,
   * the price fresh (after an optional refresh), and the signer the owner, or the delegate within
   * its daily count (and, for liquidity, only if the owner allowed it).
   */
  private authorize(p: { signerSecret: Uint8Array; owner: string; order: { pubkey: Uint8Array }; priceAccount: string | null }, liquidity: boolean) {
    const signer = solanaAddress(ed25519.getPublicKey(p.signerSecret));
    const s = this.state;
    if (s.settleSince !== 0n || s.closing) throw new PoolRefusal("Settling");
    if (p.priceAccount) {
      if (BigInt(this.oracle.publishTime) < s.pricePublishTime) throw new PoolRefusal("PriceRegressed");
      s.price = this.oracle.price;
      s.confBps = this.oracle.confBps;
      s.pricePublishTime = BigInt(this.oracle.publishTime);
    }
    if (s.price <= 0n || BigInt(this.now()) - s.pricePublishTime > s.maxPriceAgeSecs) throw new PoolRefusal("StalePrice");
    const l = this.ledgers.get(p.owner);
    if (!l?.funded) throw new PoolRefusal("NotFunded");
    if (l.pendingSince !== 0n) throw new PoolRefusal("Pending");
    const isDelegate = l.delegate !== null && signer === l.delegate;
    if (signer !== p.owner && !isDelegate) throw new PoolRefusal("NotAuthorized");
    if (isDelegate && liquidity && !l.caps.canProvide) throw new PoolRefusal("ProvideNotAllowed");
    const expectedKey = isDelegate ? l.delegateX25519 : l.ownerX25519;
    if (!Buffer.from(p.order.pubkey).equals(Buffer.from(expectedKey))) throw new PoolRefusal("WrongKey");
    if (isDelegate) {
      const day = BigInt(Math.floor(this.now() / 86_400));
      if (l.day !== day) {
        l.day = day;
        l.tradesToday = 0;
      }
      if (l.tradesToday >= l.caps.maxTradesPerDay) throw new PoolRefusal("DailyLimit");
      l.tradesToday += 1;
    }
    return { signer, l, isDelegate };
  }

  /** The MXE opens an order with its own key and the order's public key. */
  private open(order: { pubkey: Uint8Array; nonce: bigint; ciphertexts: Uint8Array[] }): bigint[] {
    const nonce = Buffer.alloc(16);
    let n = order.nonce;
    for (let i = 0; i < 16; i++, n >>= 8n) nonce[i] = Number(n & 0xffn);
    return ledgerCipher(this.mxeSecret, order.pubkey).decrypt(order.ciphertexts.map((c) => Array.from(c)), nonce);
  }

  /** What every MPC step does after the circuit: re-seal, record the epoch, count the order. */
  private land(l: MockLedger, ok: boolean): void {
    const s = this.state;
    l.ok = ok;
    l.salt = randomU128();
    this.reseal(l);
    l.swapEpoch = s.epoch + 1n;
    s.ordersInEpoch += 1;
    if (this.stallNext) {
      this.stallNext = false;
      l.pendingSince = this.currentSlot;
      s.swapsPending += 1;
    }
  }

  async queueSwap(p: { signerSecret: Uint8Array; owner: string; order: EncryptedOrder; priceAccount: string | null }) {
    const { signer, l, isDelegate } = this.authorize(p, false);
    const s = this.state;
    const { ask, bid } = askBid(s, this.reserves.base, this.reserves.quote);
    const free = perpHolds(this.perps, this.reserves, s)?.free ?? this.reserves;
    const [buy, amount] = this.open(p.order);
    const buyBase = buy === 1n;
    // The circuit: refuse (ok = false, nothing moves) on a short balance, a delegate over its cap,
    // a dust output, or an output the reserve can't pay.
    const out = buyBase ? buyOut(amount!, ask, s.baseScale) : sellOut(amount!, bid, s.baseScale);
    const cap = buyBase ? l.caps.maxInQuote : l.caps.maxInBase;
    const ok =
      (buyBase ? l.quote >= amount! : l.base >= amount!) &&
      (!isDelegate || amount! <= cap) &&
      (amount === 0n || out > 0n) &&
      out <= (buyBase ? free.base : free.quote);
    if (ok) {
      if (buyBase) {
        l.quote -= amount!;
        l.base += out;
      } else {
        l.base -= amount!;
        l.quote += out;
      }
    }
    this.land(l, ok);
    this.swaps.push({ owner: p.owner, signer, buyBase, amount: amount!, ok });
    return { signature: `mock-swap-${this.swaps.length}`, offset: ++this.offsets };
  }

  async queueProvide(p: { signerSecret: Uint8Array; owner: string; order: EncryptedLpOrder; priceAccount: string | null }) {
    const { signer, l, isDelegate } = this.authorize(p, true);
    const s = this.state;
    if (s.totalShares === 0n) throw new PoolRefusal("NoReserve");
    const [addBit, baseBit, amount] = this.open(p.order);
    const order = { add: addBit === 1n, isBase: baseBit === 1n, amount: amount! };
    const q = quoteProvide(s, this.reserves, order, perpHolds(this.perps, this.reserves, s));
    // The circuit's refusals: not covered, over the delegate's cap (on the asset that moves), dust.
    const covered = order.add ? order.amount <= (order.isBase ? l.base : l.quote) : order.amount <= l.shares;
    const moved = order.add ? order.amount : (q?.out ?? 0n);
    const cap = order.isBase ? l.caps.maxInBase : l.caps.maxInQuote;
    const ok = q !== null && covered && (!isDelegate || moved <= cap);
    if (ok) {
      if (order.add) {
        if (order.isBase) l.base -= order.amount;
        else l.quote -= order.amount;
        l.shares += q.out;
        this.epochShares.minted += q.out;
      } else {
        l.shares -= order.amount;
        if (order.isBase) l.base += q.out;
        else l.quote += q.out;
        this.epochShares.burned += order.amount;
      }
    }
    this.land(l, ok);
    this.provides.push({ owner: p.owner, signer, ...order, out: ok ? q.out : 0n, ok });
    return { signature: `mock-provide-${this.provides.length}`, offset: ++this.offsets };
  }

  async settle(_signerSecret: Uint8Array) {
    const s = this.state;
    if (s.settleSince !== 0n) throw new PoolRefusal("Settling");
    if (s.flowSeeded) {
      const due = s.ordersInEpoch >= Math.max(s.minOrders, 1) && this.currentSlot >= s.epochStartSlot + s.epochSlots;
      if (!due) throw new PoolRefusal("EpochNotReady");
      if (s.swapsPending > 0) {
        s.closing = true;
        return { signature: "mock-close", offset: null };
      }
      s.epoch += 1n;
      // The revealed net share change; the mock doesn't move custody against the reserve.
      s.totalShares += this.epochShares.minted - this.epochShares.burned;
      this.epochShares = { minted: 0n, burned: 0n };
    }
    s.flowSeeded = true;
    s.closing = false;
    s.ordersInEpoch = 0;
    s.epochStartSlot = this.currentSlot;
    return { signature: "mock-settle", offset: ++this.offsets };
  }

  async claimRent(): Promise<boolean> {
    return true;
  }
}
