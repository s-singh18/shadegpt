// An in-memory shade_pool for tests and development (CLAUDE.md rule 5). It follows the program's
// rules where the agent depends on them: the same quote math and refusals (stale price, delegate
// key and daily limit, short balance, per-trade cap, dust, reserve), real Rescue encryption of the
// openings and orders under a mock MXE key, commitments that open, and the epoch rules the keeper
// drives. It does not model custody transfers, computation accounts or exit mode.
import { solanaAddress } from "@shade/shared";
import {
  DEVNET_APP_POOL_PARAMS,
  type EncryptedOrder,
  type LedgerDelegateCaps,
  type LedgerState,
  type PoolState,
  type ShadePoolConfig,
  askBid,
  buyOut,
  ledgerCipher,
  ledgerCommitment,
  sellOut,
} from "@shade/shared/shadePool";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import type { PoolView, ShadePoolVenue } from "./shadePool";

interface MockLedger {
  ownerX25519: Uint8Array;
  quote: bigint;
  base: bigint;
  salt: bigint;
  ok: boolean;
  delegate: string | null;
  delegateX25519: Uint8Array;
  /** The key the agent's copy was sealed to at the last MPC step (the program's `agent_key()` then). */
  agentSealedTo: Uint8Array;
  caps: LedgerDelegateCaps;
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
  currentSlot = 1_000n;
  /** What a refresh from any price account reads. */
  oracle: { price: bigint; confBps: number; publishTime: number };
  /** Every swap the pool accepted, for assertions. */
  readonly swaps: { owner: string; signer: string; buyBase: boolean; amount: bigint; ok: boolean }[] = [];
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
    };
  }

  // ---- test helpers (what the owner does from the browser) ----

  deposit(owner: string, ownerX25519Public: Uint8Array, amounts: { quote?: bigint; base?: bigint }): void {
    const l = this.ledgers.get(owner) ?? {
      ownerX25519: ownerX25519Public,
      quote: 0n,
      base: 0n,
      salt: randomU128(),
      ok: true,
      delegate: null,
      delegateX25519: new Uint8Array(32),
      agentSealedTo: ownerX25519Public,
      caps: { maxInQuote: 0n, maxInBase: 0n, maxTradesPerDay: 0 },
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
    Object.assign(l, { delegate, delegateX25519, caps });
  }

  /** An MPC step re-seals the agent's copy to the ledger's current agent key. */
  private reseal(l: MockLedger): void {
    l.agentSealedTo = l.delegate ? l.delegateX25519 : l.ownerX25519;
  }

  // ---- the venue ----

  async pool(): Promise<PoolView | null> {
    return { address: "MockPoo1111111111111111111111111111111111111", state: { ...this.state }, reserves: { ...this.reserves } };
  }

  async ledger(owner: string): Promise<LedgerState | null> {
    const l = this.ledgers.get(owner);
    if (!l) return null;
    const seal = (to: Uint8Array) => {
      const nonce = globalThis.crypto.getRandomValues(new Uint8Array(16));
      const cts = ledgerCipher(this.mxeSecret, to).encrypt([l.quote, l.base, l.salt, l.ok ? 1n : 0n], nonce);
      return { nonce: BigInt(`0x${Buffer.from(nonce).reverse().toString("hex")}`), ciphertexts: cts.map((c) => Uint8Array.from(c)) };
    };
    return {
      opening: seal(l.ownerX25519),
      agentOpening: seal(l.agentSealedTo),
      commitment: ledgerCommitment(l.quote, l.base, l.salt),
      pool: "MockPoo1111111111111111111111111111111111111",
      owner,
      x25519: l.ownerX25519,
      delegate: l.delegate,
      delegateX25519: l.delegateX25519,
      maxInQuote: l.caps.maxInQuote,
      maxInBase: l.caps.maxInBase,
      maxTradesPerDay: l.caps.maxTradesPerDay,
      day: l.day,
      tradesToday: l.tradesToday,
      swapEpoch: l.swapEpoch,
      funded: l.funded,
      pendingSince: l.pendingSince,
      exited: false,
    };
  }

  async mxeKey(): Promise<Uint8Array> {
    return x25519.getPublicKey(this.mxeSecret);
  }

  async slot(): Promise<bigint> {
    return this.currentSlot;
  }

  async queueSwap(p: { signerSecret: Uint8Array; owner: string; order: EncryptedOrder; priceAccount: string | null }) {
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
    const { ask, bid } = askBid(s, this.reserves.base, this.reserves.quote);
    // The MXE opens the order with its own key and the order's public key.
    const nonce = Buffer.alloc(16);
    let n = p.order.nonce;
    for (let i = 0; i < 16; i++, n >>= 8n) nonce[i] = Number(n & 0xffn);
    const [buy, amount] = ledgerCipher(this.mxeSecret, p.order.pubkey).decrypt(p.order.ciphertexts.map((c) => Array.from(c)), nonce);
    const buyBase = buy === 1n;
    // The circuit: refuse (ok = false, nothing moves) on a short balance, a delegate over its cap,
    // a dust output, or an output the reserve can't pay.
    const out = buyBase ? buyOut(amount!, ask, s.baseScale) : sellOut(amount!, bid, s.baseScale);
    const cap = buyBase ? l.caps.maxInQuote : l.caps.maxInBase;
    const ok =
      (buyBase ? l.quote >= amount! : l.base >= amount!) &&
      (!isDelegate || amount! <= cap) &&
      (amount === 0n || out > 0n) &&
      out <= (buyBase ? this.reserves.base : this.reserves.quote);
    if (ok) {
      if (buyBase) {
        l.quote -= amount!;
        l.base += out;
      } else {
        l.base -= amount!;
        l.quote += out;
      }
    }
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
    this.swaps.push({ owner: p.owner, signer, buyBase, amount: amount!, ok });
    return { signature: `mock-swap-${this.swaps.length}`, offset: ++this.offsets };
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
