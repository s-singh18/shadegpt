// Where an LP strategy's position lives. Each chain venue's adapter is the only file that imports
// its SDK (orca.ts, meteora.ts); MainnetLpVenue sends each pool to its own venue. MockLpVenue is an in-memory pool on the same concentrated-liquidity math, for tests
// and for running the whole LP path with no chain (LP_VENUE=mock, the default).
//
// Amounts are human units (whole tokens). Prices are token B per token A.
import { type LpPool, type LpVenueName, amountsForLiquidity, positionValue } from "@shade/shared";

export interface LpSigner {
  secretKey: Uint8Array;
  publicKey: string;
}

export interface LpPoolState {
  address: string;
  price: number;
  /** The pool's active liquidity, human units (L_raw × 10^-(decA+decB)/2). */
  activeLiquidity: number;
  feeRate: number;
  protocolFeeRate: number;
}

export interface LpPositionState {
  /** The position's id: its NFT mint on Orca, its position account on Meteora. */
  mint: string;
  lowerPrice: number;
  upperPrice: number;
  liquidity: number;
  amountA: number;
  amountB: number;
  /** Uncollected fees, collected on close. */
  feesA: number;
  feesB: number;
}

export interface LpBalances {
  /** Token A and token B the wallet holds outside any position. For a SOL pool, native SOL counts as A. */
  a: number;
  b: number;
  /** Native SOL, for fees and rent. */
  sol: number;
}

export type LpTxStatus = "simulated" | "submitted" | "failed";

export interface LpTxResult {
  status: LpTxStatus;
  /** Every transaction signature sent or simulated, in order. */
  signatures: string[];
  /** The transaction reached confirmed (submitted only). */
  settled: boolean;
  note: string | null;
  /** OPEN: the new position's mint. */
  positionMint?: string;
}

export type LpSignatureStatus = "pending" | "confirmed" | "failed" | "unknown";

export interface LpVenue {
  readonly kind: "orca" | "meteora" | "mainnet" | "mock" | "paper";
  pool(pool: LpPool): Promise<LpPoolState>;
  /** The owner's position in this pool, if any (the first, if somehow there are several). */
  position(owner: string, pool: LpPool, price: number): Promise<LpPositionState | null>;
  balances(owner: string, pool: LpPool): Promise<LpBalances>;
  /** Rent the open would spend on accounts that are never refunded (tick arrays), SOL. */
  quoteOpenRent(owner: string, pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }): Promise<number>;
  /** A swap on the same pool: expected output and its price impact against the pool price, bps. */
  quoteSwap(owner: string, pool: LpPool, aToB: boolean, amountIn: number): Promise<{ amountOut: number; impactBps: number }>;
  /** Open the most liquidity that fits the budget in [lower, upper]. */
  open(signer: LpSigner, pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }, slippageBps: number): Promise<LpTxResult>;
  /** Withdraw everything, collect fees, close the position (its rent comes back). */
  close(signer: LpSigner, pool: LpPool, positionMint: string, slippageBps: number): Promise<LpTxResult>;
  swap(signer: LpSigner, pool: LpPool, aToB: boolean, amountIn: number, slippageBps: number): Promise<LpTxResult>;
  signatureStatus(signature: string): Promise<LpSignatureStatus>;
}

/**
 * The mainnet venues behind one LpVenue: each call goes to the venue the pool names (LP_VENUE=orca
 * serves Orca and Meteora pools alike). A signature is a Solana signature whichever venue sent it.
 */
export class MainnetLpVenue implements LpVenue {
  readonly kind = "mainnet" as const;

  constructor(private readonly venues: Record<LpVenueName, LpVenue>) {}

  private of(pool: LpPool): LpVenue {
    return this.venues[pool.venue];
  }

  pool(pool: LpPool) {
    return this.of(pool).pool(pool);
  }
  position(owner: string, pool: LpPool, price: number) {
    return this.of(pool).position(owner, pool, price);
  }
  balances(owner: string, pool: LpPool) {
    return this.of(pool).balances(owner, pool);
  }
  quoteOpenRent(owner: string, pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }) {
    return this.of(pool).quoteOpenRent(owner, pool, lower, upper, budget);
  }
  quoteSwap(owner: string, pool: LpPool, aToB: boolean, amountIn: number) {
    return this.of(pool).quoteSwap(owner, pool, aToB, amountIn);
  }
  open(signer: LpSigner, pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }, slippageBps: number) {
    return this.of(pool).open(signer, pool, lower, upper, budget, slippageBps);
  }
  close(signer: LpSigner, pool: LpPool, positionMint: string, slippageBps: number) {
    return this.of(pool).close(signer, pool, positionMint, slippageBps);
  }
  swap(signer: LpSigner, pool: LpPool, aToB: boolean, amountIn: number, slippageBps: number) {
    return this.of(pool).swap(signer, pool, aToB, amountIn, slippageBps);
  }
  signatureStatus(signature: string) {
    return this.venues.orca.signatureStatus(signature);
  }
}

interface MockPosition {
  owner: string;
  pool: string;
  mint: string;
  lower: number;
  upper: number;
  liquidity: number;
  feesA: number;
  feesB: number;
}

/**
 * An in-memory pool. Prices move only when told (setPrice, or trade() which also earns fees), so
 * tests are exact. `defaultBalances` funds any wallet the first time it is read, like a dev faucet.
 * Every action settles at once. No chain, no keys used: positions are sample data.
 */
export class MockLpVenue implements LpVenue {
  readonly kind = "mock" as const;
  private prices = new Map<string, number>();
  private wallets = new Map<string, LpBalances>();
  private positions: MockPosition[] = [];
  private seq = 0;
  /** Each next action fails instead of running (tests). */
  failNext: ("open" | "close" | "swap")[] = [];

  constructor(
    private readonly opts: {
      price?: number;
      activeLiquidity?: number;
      defaultBalances?: LpBalances;
      /** Price impact a swap takes, bps, on top of the pool fee. */
      impactBps?: number;
      /** A price that moves with time (dev runs); setPrice overrides it. */
      pricePath?: (now: number) => number;
      /** Volume traded per day, token B: in-range positions earn their share as time passes. */
      volumePerDayB?: number;
      now?: () => number;
    } = {},
  ) {}

  private lastAccrual = new Map<string, number>();

  /** Time-based fees for a dev run: each position's share of volumePerDayB since it was last read. */
  private accrue(pool: LpPool): void {
    if (!this.opts.volumePerDayB) return;
    const now = (this.opts.now ?? Date.now)();
    const last = this.lastAccrual.get(pool.address) ?? now;
    this.lastAccrual.set(pool.address, now);
    if (now > last) this.trade(pool, (this.opts.volumePerDayB * (now - last)) / 86_400_000);
  }

  setPrice(pool: LpPool, price: number): void {
    this.prices.set(pool.address, price);
  }

  /** Volume trades through the pool at the current price: in-range positions earn their share. */
  trade(pool: LpPool, volumeB: number): void {
    const P = this.priceOf(pool);
    const L = this.opts.activeLiquidity ?? 1e6;
    for (const p of this.positions) {
      if (p.pool !== pool.address || P < p.lower || P > p.upper) continue;
      p.feesB += pool.feeRate * 0.87 * volumeB * (p.liquidity / (L + p.liquidity));
    }
  }

  fund(owner: string, b: LpBalances): void {
    this.wallets.set(owner, { ...b });
  }

  private priceOf(pool: LpPool): number {
    return this.prices.get(pool.address) ?? this.opts.pricePath?.((this.opts.now ?? Date.now)()) ?? this.opts.price ?? 60;
  }

  private wallet(owner: string): LpBalances {
    let w = this.wallets.get(owner);
    if (!w) {
      w = { ...(this.opts.defaultBalances ?? { a: 0, b: 0, sol: 0 }) };
      this.wallets.set(owner, w);
    }
    return w;
  }

  private sig(): string {
    this.seq++;
    return `mock-sig-${this.seq}`;
  }

  async pool(pool: LpPool): Promise<LpPoolState> {
    return { address: pool.address, price: this.priceOf(pool), activeLiquidity: this.opts.activeLiquidity ?? 1e6, feeRate: pool.feeRate, protocolFeeRate: 0.13 };
  }

  async position(owner: string, pool: LpPool, price: number): Promise<LpPositionState | null> {
    this.accrue(pool);
    const p = this.positions.find((x) => x.owner === owner && x.pool === pool.address);
    if (!p) return null;
    const { a, b } = amountsForLiquidity(p.liquidity, price, p.lower, p.upper);
    return { mint: p.mint, lowerPrice: p.lower, upperPrice: p.upper, liquidity: p.liquidity, amountA: a, amountB: b, feesA: p.feesA, feesB: p.feesB };
  }

  async balances(owner: string): Promise<LpBalances> {
    return { ...this.wallet(owner) };
  }

  async quoteOpenRent(): Promise<number> {
    return 0;
  }

  async quoteSwap(_owner: string, pool: LpPool, aToB: boolean, amountIn: number): Promise<{ amountOut: number; impactBps: number }> {
    const P = this.priceOf(pool);
    const impact = this.opts.impactBps ?? 1;
    const keep = 1 - pool.feeRate - impact / 10_000;
    return { amountOut: (aToB ? amountIn * P : amountIn / P) * keep, impactBps: impact };
  }

  async open(signer: LpSigner, pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }): Promise<LpTxResult> {
    if (this.failNext[0] === "open") {
      this.failNext.shift();
      return { status: "failed", signatures: [], settled: false, note: "mock: open failed" };
    }
    const w = this.wallet(signer.publicKey);
    const P = this.priceOf(pool);
    const a = Math.min(budget.a, w.a);
    const b = Math.min(budget.b, w.b);
    // The most liquidity both amounts allow.
    const per = amountsForLiquidity(1, P, lower, upper);
    const L = Math.min(per.a > 1e-15 ? a / per.a : Infinity, per.b > 1e-15 ? b / per.b : Infinity);
    if (!(L > 0) || !Number.isFinite(L)) return { status: "failed", signatures: [], settled: false, note: "mock: nothing to deposit" };
    const used = amountsForLiquidity(L, P, lower, upper);
    w.a -= used.a;
    w.b -= used.b;
    if (pool.symbolA === "SOL") w.sol = w.a;
    const mint = `mock-position-${this.seq + 1}`;
    this.positions.push({ owner: signer.publicKey, pool: pool.address, mint, lower, upper, liquidity: L, feesA: 0, feesB: 0 });
    return { status: "submitted", signatures: [this.sig()], settled: true, note: null, positionMint: mint };
  }

  async close(signer: LpSigner, pool: LpPool, positionMint: string): Promise<LpTxResult> {
    if (this.failNext[0] === "close") {
      this.failNext.shift();
      return { status: "failed", signatures: [], settled: false, note: "mock: close failed" };
    }
    const i = this.positions.findIndex((x) => x.owner === signer.publicKey && x.mint === positionMint);
    if (i < 0) return { status: "failed", signatures: [], settled: false, note: "mock: no such position" };
    const p = this.positions[i]!;
    const { a, b } = amountsForLiquidity(p.liquidity, this.priceOf(pool), p.lower, p.upper);
    const w = this.wallet(signer.publicKey);
    w.a += a + p.feesA;
    w.b += b + p.feesB;
    if (pool.symbolA === "SOL") w.sol = w.a;
    this.positions.splice(i, 1);
    return { status: "submitted", signatures: [this.sig()], settled: true, note: null };
  }

  async swap(signer: LpSigner, pool: LpPool, aToB: boolean, amountIn: number): Promise<LpTxResult> {
    if (this.failNext[0] === "swap") {
      this.failNext.shift();
      return { status: "failed", signatures: [], settled: false, note: "mock: swap failed" };
    }
    const w = this.wallet(signer.publicKey);
    const have = aToB ? w.a : w.b;
    if (amountIn > have + 1e-12) return { status: "failed", signatures: [], settled: false, note: "mock: insufficient balance for the swap" };
    const { amountOut } = await this.quoteSwap(signer.publicKey, pool, aToB, amountIn);
    if (aToB) {
      w.a -= amountIn;
      w.b += amountOut;
    } else {
      w.b -= amountIn;
      w.a += amountOut;
    }
    if (pool.symbolA === "SOL") w.sol = w.a;
    return { status: "submitted", signatures: [this.sig()], settled: true, note: null };
  }

  async signatureStatus(): Promise<LpSignatureStatus> {
    return "confirmed";
  }
}

/** A position's value in token B, with its uncollected fees. */
export function positionValueB(p: LpPositionState, price: number): number {
  return positionValue(p.liquidity, price, p.lowerPrice, p.upperPrice) + p.feesA * price + p.feesB;
}

