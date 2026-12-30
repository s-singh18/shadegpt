// An in-memory perps pool for the liquidation keeper (CLAUDE.md rule 5): real Rescue-sealed keeper copies
// under a mock MXE key, the program's refusals the keeper can meet, and a cluster that lands one
// liquidation at a time, as Arcium does for computations that share accounts. It models no balances: a
// collected payout is only marked as gone.
import { DEVNET_PERP_PARAMS, EMPTY_OI, NO_POSITION, type PerpParams, type Position, borrowIndexFor, isLiquidatable } from "@shade/shared/perps";
import { type PerpBookState, indexesAt, liquidationMids } from "@shade/shared/shadePerps";
import { DEVNET_APP_POOL_PARAMS, type PoolState, ledgerCipher } from "@shade/shared/shadePool";
import { solanaAddress } from "@shade/shared";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import type { PerpAccount, PerpKeeperVenue } from "./perpKeeper";
import { PoolRefusal } from "./shadePoolMock";
import type { PoolView } from "./shadePool";

/** Two field elements in Arcium's packed order (shadePerps.ts `unpackPosition`). */
export const packPosition = (p: Position): bigint[] => [p.size | (p.entryPrice << 64n) | (p.collateral << 128n) | (BigInt(p.market) << 192n) | ((p.isLong ? 1n : 0n) << 200n), p.borrowIndexAtOpen];

export class MockPerpKeeperVenue implements PerpKeeperVenue {
  private readonly mxeSecret = x25519.utils.randomSecretKey();
  readonly accounts = new Map<string, PerpAccount & { position: Position }>();
  readonly pool: PoolView;
  readonly book: PerpBookState;
  /** What a post writes on chain, per market. */
  oracle: bigint[];
  oracleConfBps = 5;
  posts = 0;
  /** Positions closed, in the order they landed. */
  readonly liquidated: string[] = [];
  /** Every address a liquidation was queued for, in order. */
  readonly queued: string[] = [];
  /** Queued and not landed. */
  readonly queue: string[] = [];
  /** Payouts collected, in order. */
  readonly collected: string[] = [];
  /** Owners with a request in flight. */
  readonly busyOwners = new Set<string>();
  claimed = 0;
  currentSlot = 1_000n;
  failNext = 0;

  constructor(
    keeper: { signer: Uint8Array; x25519: Uint8Array },
    public time = 1_800_000_000n,
    mids: bigint[] = [100_000_000n, 100_000_000_000n, 4_000_000_000n],
    params: PerpParams = DEVNET_PERP_PARAMS,
  ) {
    this.oracle = [...mids];
    const state = { ...DEVNET_APP_POOL_PARAMS, price: mids[0]!, confBps: 5, pricePublishTime: time, exitMode: false, epoch: 1n, settleSince: 0n, closing: false, reserveBase: "", reserveQuote: "" } as unknown as PoolState;
    this.pool = { address: "MockPoo1111111111111111111111111111111111111", state, reserves: { base: 0n, quote: 0n }, perps: null };
    this.book = {
      pool: this.pool.address,
      seeded: true,
      seedingSince: 0n,
      keeper: solanaAddress(ed25519.getPublicKey(keeper.signer)),
      keeperX25519: x25519.getPublicKey(keeper.x25519),
      params,
      feedIds: ["01", "02", "03"],
      maxPriceAgeSecs: 60n,
      liqCooldownSlots: 25n,
      startsAt: 0n,
      prices: mids.map((price) => ({ price, confBps: 5, publishTime: time })),
      indexes: { quote: 0n, base: 0n },
      accruedAt: time,
      utilQuoteBps: 0,
      utilBaseBps: 0,
      openCapQuote: 0n,
      holdQuote: 0n,
      holdBase: 0n,
      revealed: params.markets.map(() => EMPTY_OI),
      paused: false,
      next: null,
    };
  }

  now(): bigint {
    return this.time;
  }

  /** Put a position on chain, its keeper copy sealed to `sealTo` (the current keeper by default). */
  open(address: string, p: Partial<Position> & { size: bigint; collateral: bigint }, o: { owner?: string; sealTo?: Uint8Array } = {}): void {
    const market = p.market ?? 0;
    const position: Position = { market, isLong: true, entryPrice: this.book.prices[market]!.price, borrowIndexAtOpen: 0n, ...p };
    position.borrowIndexAtOpen = p.borrowIndexAtOpen ?? borrowIndexFor(position, this.book.indexes, this.book.params);
    const keeperKey = o.sealTo ?? this.book.keeperX25519;
    this.accounts.set(address, {
      address,
      position,
      state: {
        opening: { nonce: 0n, ciphertexts: [] }, // the owner's copy, which the keeper can't read
        commitment: new Uint8Array(32),
        epoch: 0n,
        lastCheckSlot: 0n,
        keeperCopy: this.seal(position, keeperKey),
        keeperKey, pool: this.pool.address, owner: o.owner ?? `owner-${address}`, holder: `holder-${address}`, slot: 0,
        used: true,
        liquidatingSince: 0n,
        payoutPending: false,
        payoutEpoch: 0n,
        exited: false,
      },
    });
  }

  private seal(position: Position, to: Uint8Array) {
    const nonce = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const cts = ledgerCipher(this.mxeSecret, to).encrypt(packPosition(position), nonce);
    return { nonce: BigInt(`0x${Buffer.from(nonce).reverse().toString("hex")}`), ciphertexts: cts.map((c) => Uint8Array.from(c)) };
  }

  async perps() {
    return { pool: { ...this.pool, state: { ...this.pool.state } }, book: { ...this.book, prices: this.book.prices.map((p) => ({ ...p })) } };
  }
  async positions(): Promise<PerpAccount[]> {
    return [...this.accounts.values()].map((a) => ({ address: a.address, state: { ...a.state } }));
  }
  async mxeKey(): Promise<Uint8Array> {
    return x25519.getPublicKey(this.mxeSecret);
  }
  async slot(): Promise<bigint> {
    return this.currentSlot;
  }

  async refreshPrices(): Promise<void> {
    this.posts += 1;
    this.book.prices = this.oracle.map((price) => ({ price, confBps: this.oracleConfBps, publishTime: this.time }));
  }

  async applyParams(): Promise<void> {
    const { next } = this.book;
    if (!next || this.time < next.at) throw new PoolRefusal("ParamsNotReady");
    Object.assign(this.book, { params: next.params, maxPriceAgeSecs: next.maxPriceAgeSecs, liqCooldownSlots: next.liqCooldownSlots, next: null });
  }

  async liquidate(_secret: Uint8Array, _pool: PoolView, target: PerpAccount) {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new PoolRefusal("Pending");
    }
    const a = this.accounts.get(target.address)!;
    if (this.pool.state.settleSince !== 0n) throw new PoolRefusal("Settling");
    if (a.state.liquidatingSince !== 0n) throw new PoolRefusal("Pending");
    if (a.state.payoutPending) throw new PoolRefusal("PayoutPending");
    if (!liquidationMids(this.book, this.pool.state, this.time)) throw new PoolRefusal("StalePrice");
    a.state.liquidatingSince = this.currentSlot;
    this.queued.push(a.address);
    this.queue.push(a.address);
    return { offset: BigInt(this.queued.length) };
  }

  /** The cluster finishes the oldest queued check. */
  land(): void {
    const address = this.queue.shift();
    if (!address) return;
    const a = this.accounts.get(address)!;
    const mids = liquidationMids(this.book, this.pool.state, this.time)!;
    if (isLiquidatable(a.position, mids[a.position.market]!, indexesAt(this.book, this.time), this.book.params)) {
      a.position = { ...NO_POSITION, isLong: true }; // a payout, of nothing
      a.state.payoutPending = true;
      a.state.payoutEpoch = this.pool.state.epoch + 1n;
      this.liquidated.push(address);
    }
    a.state.liquidatingSince = 0n;
    a.state.keeperKey = this.book.keeperX25519;
    a.state.keeperCopy = this.seal(a.position, a.state.keeperKey);
  }

  /** The pool's epoch settles. */
  settle(): void {
    this.pool.state.epoch += 1n;
  }

  async collect(_secret: Uint8Array, pool: PoolView, target: PerpAccount) {
    const { state } = this.accounts.get(target.address)!;
    if (this.busyOwners.has(state.owner)) return null;
    if (!state.payoutPending || pool.state.epoch < state.payoutEpoch) throw new PoolRefusal("NoPayout");
    Object.assign(state, { payoutPending: false, used: false });
    this.collected.push(target.address);
    return { offset: 1_000n + BigInt(this.collected.length) };
  }

  async claimRent(): Promise<boolean> {
    this.claimed += 1;
    return true;
  }
}
