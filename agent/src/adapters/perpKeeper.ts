// The liquidation keeper for shade_pool perps (solana/pool, perps.rs). PERP_KEEPER=1 with MARKET=shadepool.
//
// Positions are encrypted on chain. Each one is also sealed to this enclave's keeper key, so the keeper
// can tell which are under water and call `liquidate` for those only. It can't take anything: the circuit
// rechecks each position at the prices stored on chain, leaves a healthy one as it was, and what is left of
// a closed one can only go to its owner. So a wrong or hostile keeper can waste fees, or fail to act, and nothing else.
// Anyone may call `liquidate` too, without being able to see which positions need it.
//
// Every tick:
//   1. read the book and the pool, and the positions when they are due
//   2. open the keeper's copies, in memory only
//   3. price them at the freshest of Hermes and the chain
//   4. if the chain's prices don't show the same positions under water, post fresh ones
//   5. queue liquidations, the largest position first, a few at a time
//
// What a liquidation leaves waits in the position's own account, so that nothing the owner does with their
// balances can block it. Once the pool's epoch settles, the keeper also moves it into those balances
// (`collect`). The owner can do that too, and nobody can send it anywhere else.
//
// Largest first because the cluster runs one computation at a time on a pool, about 3 s each. What a
// late liquidation can lose grows with the position's size, and a flood of tiny positions must not
// delay a large one (solana/pool/scripts/perps-sim.ts measures both).
//
// Logs carry counts of liquidations and failures only. How many accounts hold a position is not public.
import { type BorrowIndexes, type Position, isLiquidatable, valueDown } from "@shade/shared/perps";
import {
  PERP_LEDGER_POOL_OFFSET,
  type PerpBookState,
  type PerpLedgerState,
  decodePerpBook,
  decodePerpLedger,
  indexesAt,
  liquidateIx,
  perpComputeLimitIx,
  applyPerpParamsIx,
  collectIx,
  liquidationMids,
  openKeeperCopy,
  payoutSettled,
  refreshPerpPriceIx,
} from "@shade/shared/shadePerps";
import { ledgerCipher, perpBookAddress, randomComputationOffset, x25519PublicKey } from "@shade/shared/shadePool";
import { accountDiscriminator, solanaAddress } from "@shade/shared";
import type { PythPoster } from "@shade/shared/pythPost";
import { ed25519 } from "@noble/curves/ed25519.js";
import { address, createKeyPairSignerFromPrivateKeyBytes, getBase58Decoder } from "@solana/kit";
import type { PoolPrice } from "./priceSource";
import { type PoolView, RpcShadePoolVenue } from "./shadePool";

export interface PerpAccount {
  address: string;
  state: PerpLedgerState;
}

export interface PerpKeeperVenue {
  /** The pool and its perps book, or null when either doesn't exist. */
  perps(): Promise<{ pool: PoolView; book: PerpBookState } | null>;
  /** Every position account on `pool`. */
  positions(pool: string): Promise<PerpAccount[]>;
  mxeKey(): Promise<Uint8Array>;
  /** Unix seconds, as the chain sees them closely enough for borrow and price age. */
  now(): bigint;
  /** Post fresh prices for every market and copy them into the book. */
  refreshPrices(signerSecret: Uint8Array, view: { pool: PoolView; book: PerpBookState }): Promise<void>;
  /** Put announced parameters in force once their wait is over. */
  applyParams(signerSecret: Uint8Array, pool: PoolView): Promise<void>;
  /** Queue one liquidation check. */
  liquidate(signerSecret: Uint8Array, pool: PoolView, target: PerpAccount): Promise<{ offset: bigint }>;
  /** Queue moving a settled payout into its owner's balances. Null: the owner has a request in flight, so not now. */
  collect(signerSecret: Uint8Array, pool: PoolView, target: PerpAccount): Promise<{ offset: bigint } | null>;
  claimRent(signerSecret: Uint8Array, offset: bigint): Promise<boolean>;
}

export class RpcPerpKeeperVenue extends RpcShadePoolVenue implements PerpKeeperVenue {
  /** Posts every market's price. Null where prices are set another way (localnet). */
  poster: ((feedIds: string[]) => PythPoster) | null = null;

  now(): bigint {
    return BigInt(Math.floor(Date.now() / 1000));
  }

  async perps() {
    const pool = await this.pool();
    return pool?.perps ? { pool, book: pool.perps } : null;
  }

  async positions(pool: string): Promise<PerpAccount[]> {
    const found = await this.rpc
      .getProgramAccounts(address(this.cfg.programId), {
        encoding: "base64",
        commitment: "confirmed",
        filters: [
          { memcmp: { offset: 0n, bytes: getBase58Decoder().decode(accountDiscriminator("PerpLedger")) as never, encoding: "base58" } },
          { memcmp: { offset: BigInt(PERP_LEDGER_POOL_OFFSET), bytes: pool as never, encoding: "base58" } },
        ],
      })
      .send();
    return found.map((a) => ({ address: String(a.pubkey), state: decodePerpLedger(Buffer.from(a.account.data[0], "base64")) }));
  }

  async refreshPrices(signerSecret: Uint8Array, { pool, book }: { pool: PoolView; book: PerpBookState }): Promise<void> {
    if (!this.poster) throw new Error("no price poster is configured");
    const { accounts } = await this.poster(book.feedIds).post(signerSecret);
    await this.send(signerSecret, await Promise.all(accounts.map((priceUpdate, market) => refreshPerpPriceIx({ programId: this.cfg.programId, pool: pool.address, priceUpdate, market }))));
  }

  async applyParams(signerSecret: Uint8Array, pool: PoolView): Promise<void> {
    const { reserveBase, reserveQuote } = pool.state;
    await this.send(signerSecret, [await applyPerpParamsIx({ programId: this.cfg.programId, pool: pool.address, reserveBase, reserveQuote })]);
  }

  async liquidate(signerSecret: Uint8Array, pool: PoolView, target: PerpAccount) {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(signerSecret);
    const offset = randomComputationOffset();
    const { reserveBase, reserveQuote } = pool.state;
    await this.send(signerSecret, [perpComputeLimitIx(), await liquidateIx({ cfg: this.cfg, payer: signer.address, pool: pool.address, owner: target.state.owner, perpLedger: target.address, reserveBase, reserveQuote, offset })]);
    return { offset };
  }

  async collect(signerSecret: Uint8Array, pool: PoolView, target: PerpAccount) {
    const account = await this.ledger(target.state.owner);
    if (!account?.hub || account.pendingSince !== 0n) return null;
    const signer = await createKeyPairSignerFromPrivateKeyBytes(signerSecret);
    const offset = randomComputationOffset();
    await this.send(signerSecret, [perpComputeLimitIx(), await collectIx({ cfg: this.cfg, payer: signer.address, owner: target.state.owner, pool: pool.address, poolState: pool.state, balances: account.hub, perpLedger: target.address, offset })]);
    return { offset };
  }
}

export interface LiquidationKeeperOptions {
  /** False: report what would be liquidated, and send nothing (EXECUTION_ENABLED=0). */
  executionEnabled: boolean;
  /** Off-chain prices for the book's feeds, in order, to act on a move before the chain has seen it. Null: the chain's only. */
  feed?: ((feedIds: string[]) => Promise<PoolPrice[]>) | null;
  /** Liquidations in flight at once. They run one at a time, so this only keeps the queue from emptying. */
  maxInFlight?: number;
  /** How often every position is read again when nothing is happening. */
  positionsEveryMs?: number;
  /** Before a position is checked again, and between price posts. */
  retryMs?: number;
  /** A liquidation in flight for longer than this no longer holds up the others. */
  stuckSlots?: bigint;
  slot?: () => Promise<bigint>;
  clock?: () => number;
}

export type PerpKeeperStatus = "ok" | "no-perps" | "exit-mode" | "not-keeper" | "settling" | "stale-prices" | "failed";

/** Counts only: safe to log. */
export interface PerpKeeperReport {
  status: PerpKeeperStatus;
  /** Liquidations queued this tick (or that would have been, with execution off). */
  sent: number;
  /** Under water and still waiting their turn. */
  waiting: number;
  /** Position accounts sealed to another key, asked to be sealed to this one. */
  resealed: number;
  /** Payouts sent on to their owners' balances. */
  collected: number;
  failed: number;
}

/** Seconds a price must still have left when a liquidation is sent. */
const PRICE_MARGIN_SECS = 5n;
const MAX_HOLD_MS = 10 * 60_000;
/** Rent from this many computations is worth claiming even while liquidating: each one locks up SOL. */
const CLAIM_WHILE_BUSY = 10;
/** Payouts moved per tick, so that sending them never holds up the next look at the positions for long. */
const COLLECT_PER_TICK = 4;

interface Known extends PerpAccount {
  /** Null: this keeper can't read it. */
  position: Position | null;
}

/** Copies opened before letting the rest of the agent run: each takes milliseconds of CPU. */
const OPEN_PER_TURN = 10;

export class LiquidationKeeper {
  private readonly signer: string;
  private readonly sealKey: string;
  private known: Known[] = [];
  private cipher: ReturnType<typeof ledgerCipher> | null = null;
  private readAt = 0;
  private refreshedAt = 0;
  private appliedAt = -Infinity;
  /** When each position was last sent, by address. */
  private readonly sentAt = new Map<string, number>();
  /** The same for payouts. */
  private readonly collectedAt = new Map<string, number>();
  private readonly unclaimed: bigint[] = [];
  private busyNow = false;
  private busySince = 0;

  constructor(
    private readonly venue: PerpKeeperVenue,
    private readonly keys: { signer: Uint8Array; x25519: Uint8Array },
    private readonly opts: LiquidationKeeperOptions,
  ) {
    this.signer = solanaAddress(ed25519.getPublicKey(keys.signer));
    this.sealKey = hex(x25519PublicKey(keys.x25519));
  }

  /**
   * Positions are under water, or being closed: the pool's settle should wait (PoolKeeper `hold`). Not for
   * ever, because refunds and LP withdrawals wait for that settle, and one position may never close.
   */
  busy(): boolean {
    return this.busyNow && (this.opts.clock ?? Date.now)() - this.busySince < MAX_HOLD_MS;
  }

  async tick(): Promise<PerpKeeperReport> {
    const report: PerpKeeperReport = { status: "ok", sent: 0, waiting: 0, resealed: 0, collected: 0, failed: 0 };
    let held = false;
    try {
      held = await this.run(report);
    } catch {
      // Chain and price errors can name accounts, so only the fact is reported.
      report.status = "failed";
      held = this.busyNow;
    }
    if (held && !this.busyNow) this.busySince = (this.opts.clock ?? Date.now)();
    this.busyNow = held;
    return report;
  }

  /** Returns whether liquidations are outstanding. */
  private async run(report: PerpKeeperReport): Promise<boolean> {
    const clock = (this.opts.clock ?? Date.now)();
    let view = await this.venue.perps();
    const stop = (status: PerpKeeperStatus) => {
      report.status = status;
      return false;
    };
    if (!view) return stop("no-perps");
    if (view.book.keeper !== this.signer || hex(view.book.keeperX25519) !== this.sealKey) return stop("not-keeper");
    if (view.pool.state.exitMode) {
      // Nothing else runs on the pool, but payouts settled before it stopped can still go to the balances.
      if (view.book.seeded && clock - this.readAt >= this.readEveryMs()) await this.read(view.pool.address, clock);
      await this.collect(view.pool, clock, report);
      return stop("exit-mode");
    }
    // Anyone may apply a change once its day is up; this makes sure someone does.
    if (view.book.next && this.venue.now() >= view.book.next.at && this.opts.executionEnabled && clock - this.appliedAt >= this.retryMs()) {
      this.appliedAt = clock;
      try {
        await this.venue.applyParams(this.keys.signer, view.pool);
        view = (await this.venue.perps()) ?? view;
      } catch {
        report.failed += 1;
      }
    }
    if (!view.book.seeded) return false;

    if (this.busyNow || clock - this.readAt >= this.readEveryMs()) await this.read(view.pool.address, clock);
    const [outstanding] = await Promise.all([this.liquidate(view, clock, report), this.collect(view.pool, clock, report)]);
    return outstanding;
  }

  /** Move settled payouts into their owners' balances, one per owner at a time: it takes the owner's one request. */
  private async collect(pool: PoolView, clock: number, report: PerpKeeperReport): Promise<void> {
    const due = new Map<string, Known>();
    for (const k of this.known) {
      if (due.size >= COLLECT_PER_TICK) break;
      if (!payoutSettled(k.state, pool.state.epoch) || due.has(k.state.owner)) continue;
      // Again only if the list was read long enough after the last try to show whether that one landed.
      if (this.readAt - (this.collectedAt.get(k.address) ?? -Infinity) < this.retryMs()) continue;
      due.set(k.state.owner, k);
    }
    await Promise.all(
      [...due.values()].map(async (k) => {
        if (this.opts.executionEnabled) {
          this.collectedAt.set(k.address, clock);
          try {
            const sent = await this.venue.collect(this.keys.signer, pool, k);
            if (!sent) return;
            this.unclaimed.push(sent.offset);
          } catch {
            report.failed += 1;
            return;
          }
        }
        report.collected += 1;
      }),
    );
  }

  /** Returns whether liquidations are outstanding. */
  private async liquidate(view: { pool: PoolView; book: PerpBookState }, clock: number, report: PerpKeeperReport): Promise<boolean> {

    const feed = this.opts.feed ? await this.opts.feed(view.book.feedIds).catch(() => null) : null;
    const wanted = this.underWater(view, this.freshest(view, feed));
    // The program refuses to check an account that holds a payout.
    const unreadable = this.known.filter((k) => !k.position && !k.state.payoutPending && k.state.liquidatingSince === 0n);
    const inFlight = await this.inFlight();
    const outstanding = wanted.length > 0 || inFlight > 0;
    report.waiting = wanted.length;
    if (!outstanding && unreadable.length === 0) {
      await this.claim();
      return false;
    }

    // What the chain would decide on is its own stored prices. Post when they miss someone, or are too old.
    let mids = liquidationMids(view.book, view.pool.state, this.venue.now(), PRICE_MARGIN_SECS);
    const missed = () => !mids || wanted.some((k) => !this.isUnder(view, k, mids!));
    if (this.opts.executionEnabled && this.opts.feed && missed() && clock - this.refreshedAt >= this.retryMs()) {
      this.refreshedAt = clock;
      try {
        await this.venue.refreshPrices(this.keys.signer, view);
        view = (await this.venue.perps()) ?? view;
        mids = liquidationMids(view.book, view.pool.state, this.venue.now(), PRICE_MARGIN_SECS);
      } catch {
        report.failed += 1;
      }
    }
    if (!mids) {
      report.status = "stale-prices";
      return outstanding;
    }
    if (view.pool.state.settleSince !== 0n) {
      report.status = "settling";
      return outstanding;
    }

    // Unreadable positions may be under water too, so they go next: a check seals them to this keeper.
    const due = this.underWater(view, mids);
    const room = Math.max(0, (this.opts.maxInFlight ?? 4) - inFlight);
    const batch: Known[] = [];
    for (const k of [...due, ...unreadable]) {
      if (batch.length >= room) break;
      if (clock - (this.sentAt.get(k.address) ?? -Infinity) < this.retryMs()) continue;
      batch.push(k);
    }
    const { pool } = view;
    await Promise.all(
      batch.map(async (k) => {
        if (this.opts.executionEnabled) {
          this.sentAt.set(k.address, clock);
          try {
            this.unclaimed.push((await this.venue.liquidate(this.keys.signer, pool, k)).offset);
          } catch {
            report.failed += 1;
            return;
          }
        }
        if (k.position) report.sent += 1;
        else report.resealed += 1;
      }),
    );
    report.waiting = Math.max(0, Math.max(due.length, wanted.length) - report.sent);
    if (this.unclaimed.length >= CLAIM_WHILE_BUSY) await this.claim();
    return outstanding || batch.length > 0;
  }

  private readEveryMs(): number {
    return this.opts.positionsEveryMs ?? 10_000;
  }

  private retryMs(): number {
    return this.opts.retryMs ?? 5_000;
  }

  private async read(pool: string, clock: number): Promise<void> {
    const accounts = await this.venue.positions(pool);
    this.cipher ??= ledgerCipher(this.keys.x25519, await this.venue.mxeKey());
    const before = new Map(this.known.map((k) => [k.address, k]));
    const known: Known[] = [];
    let opened = 0;
    for (const a of accounts) {
      if (!a.state.used || a.state.exited) continue;
      const old = before.get(a.address);
      // Every change is sealed again under a new nonce, so the same nonce is the same position.
      const same = old && old.state.keeperCopy.nonce === a.state.keeperCopy.nonce && hex(old.state.keeperKey) === hex(a.state.keeperKey);
      let position = same ? old.position : null;
      if (!same && hex(a.state.keeperKey) === this.sealKey) {
        position = openKeeperCopy(a.state, this.cipher);
        if (++opened % OPEN_PER_TURN === 0) await new Promise((r) => setImmediate(r));
      }
      known.push({ ...a, position });
    }
    this.known = known;
    this.readAt = clock;
    const live = new Set(this.known.map((k) => k.address));
    for (const sent of [this.sentAt, this.collectedAt]) for (const a of sent.keys()) if (!live.has(a)) sent.delete(a);
  }

  /** Liquidations in flight, leaving out any stuck so long that waiting for it would stop the rest. */
  private async inFlight(): Promise<number> {
    const since = this.known.map((k) => k.state.liquidatingSince).filter((s) => s !== 0n);
    if (since.length === 0 || !this.opts.slot) return since.length;
    const oldest = (await this.opts.slot()) - (this.opts.stuckSlots ?? 150n);
    return since.filter((s) => s >= oldest).length;
  }

  /** Per market, the newer of the feed's price and the chain's. */
  private freshest({ pool, book }: { pool: PoolView; book: PerpBookState }, feed: PoolPrice[] | null): bigint[] {
    return book.prices.map((stored, i) => {
      const own = i === 0 && pool.state.pricePublishTime > stored.publishTime ? { price: pool.state.price, publishTime: pool.state.pricePublishTime } : stored;
      const off = feed?.[i];
      return off && BigInt(off.publishTime) > own.publishTime ? off.price : own.price;
    });
  }

  private isUnder({ book }: { book: PerpBookState }, k: Known, mids: bigint[], idx: BorrowIndexes = indexesAt(book, this.venue.now())): boolean {
    const mid = k.position && mids[k.position.market];
    return !!mid && isLiquidatable(k.position!, mid, idx, book.params);
  }

  /** Under water at `mids` and not already being closed, the largest first. */
  private underWater(view: { book: PerpBookState }, mids: bigint[]): Known[] {
    const idx = indexesAt(view.book, this.venue.now());
    const value = (k: Known) => valueDown(k.position!.size, mids[k.position!.market]!);
    return this.known
      .filter((k) => k.state.liquidatingSince === 0n && this.isUnder(view, k, mids, idx))
      .sort((a, b) => (value(a) < value(b) ? 1 : value(a) > value(b) ? -1 : 0));
  }

  /** Claim the oldest few computations' rent back. */
  private async claim(): Promise<void> {
    await Promise.all(
      this.unclaimed.slice(0, 5).map(async (offset) => {
        if (await this.venue.claimRent(this.keys.signer, offset).catch(() => false)) this.unclaimed.splice(this.unclaimed.indexOf(offset), 1);
      }),
    );
  }
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** Run the keeper on its own short loop: the trading tick is far too slow. Returns a stop function. */
export function startPerpKeeper(keeper: Pick<LiquidationKeeper, "tick">, log: (msg: string) => void, intervalMs = 1_500): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let last = "";
  const run = async () => {
    const r = await keeper.tick();
    const line = `perp keeper: ${r.status}, ${r.sent} liquidations sent, ${r.waiting} waiting, ${r.resealed} resealed, ${r.collected} collected, ${r.failed} failed`;
    // Quiet ticks repeat, so only a change is logged.
    if (line !== last) log(line);
    last = line;
    if (!stopped) timer = setTimeout(() => void run(), intervalMs);
  };
  void run();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
