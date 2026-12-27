// A paper LP venue: reads are live Orca mainnet, writes are virtual. Nothing is ever signed or
// sent: positions and the wallet live in a JSON file per owner (agent/data/lp-paper/, gitignored),
// so a `tsx watch` restart keeps them. LP_VENUE=paper, and the tournament runner
// (agent/scripts/lp-paper.ts), which runs several strategies side by side.
//
// What is real: the pool price, the swap quote (Orca's own tick-array quote, so the fee and the
// impact are real), the never-refunded rent an open would pay, and the fees, from the pool's own
// fee-growth counter. What is not: the position and the wallet. The app labels the card with a
// PreviewNote.
//
// Fees. Orca's feeGrowthGlobalA/B (Q64.64 per unit of raw liquidity, already net of the protocol
// fee) grows by every fee ÷ the active liquidity at the time. So liquidity in range over an
// interval earns L_raw × ΔfeeGrowthGlobal / 2^64 raw tokens. A $50 position does not dilute the
// pool (millions in active liquidity), so adding it changes nothing. The global counter counts
// only fees earned in range: a position earns it in full when the price was in its range at both
// reads, half when the price crossed a bound between them (an approximation), and nothing when it
// was out at both (it may have come back in between, also unseen). Exact accrual would read
// feeGrowthInside from the two tick accounts' feeGrowthOutside: a later refinement.
import fs from "node:fs";
import path from "node:path";
import { type LpPool, alignTick, amountsForLiquidity, priceToTick, tickToPrice } from "@shade/shared";
import type { LpBalances, LpPoolState, LpPositionState, LpSignatureStatus, LpSigner, LpTxResult, LpVenue } from "./lpVenue";
import { TX_FEE_SOL } from "../lp/evaluate";
import type { OrcaLpVenue } from "./orca";

const NATIVE_MINT = "So11111111111111111111111111111111111111112";
/** SOL a fresh paper wallet gets for fees and rent, on top of the fund. */
export const PAPER_FEE_SOL = 0.05;
const Q64 = 2 ** 64;
const U128 = 1n << 128n;

export interface PaperPoolRead extends LpPoolState {
  feeGrowthA: bigint;
  feeGrowthB: bigint;
  tick: number;
}

/** The live reads a paper venue needs. The real one is Orca on mainnet (orcaPaperReader); tests fake it. */
export interface PaperReader {
  pool(pool: LpPool): Promise<PaperPoolRead>;
  quoteSwap(pool: LpPool, aToB: boolean, amountIn: number): Promise<{ amountOut: number; impactBps: number }>;
  quoteOpenRent(pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }): Promise<number>;
}

/**
 * Orca on mainnet, read-only. Quotes are built for a fixed, well-formed address (a paper owner
 * need not be one): a quote does not depend on who asks. Not the all-ones default address: the
 * SDK reads that as "no funder" and refuses the open quote.
 */
export function orcaPaperReader(orca: OrcaLpVenue, quoteAs = NATIVE_MINT, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): PaperReader {
  // The public mainnet endpoint answers 429 after a couple of quotes in a row: back off and retry.
  const retry = async <T>(f: () => Promise<T>): Promise<T> => {
    for (let i = 0; ; i++) {
      try {
        return await f();
      } catch (e) {
        if (i >= 4 || !/429|Too Many Requests/i.test((e as Error).message)) throw e;
        await sleep(1500 * (i + 1));
      }
    }
  };
  // Rent changes only when a tick array gets created: one quote per range serves every strategy for a while.
  const rent = new Map<string, { at: number; sol: number }>();
  return {
    pool: (pool) => retry(() => orca.poolGrowth(pool)),
    quoteSwap: (pool, aToB, amountIn) => retry(() => orca.quoteSwap(quoteAs, pool, aToB, amountIn)),
    quoteOpenRent: async (pool, lower, upper, budget) => {
      const k = `${pool.address}:${lower.toPrecision(6)}:${upper.toPrecision(6)}`;
      const hit = rent.get(k);
      if (hit && Date.now() - hit.at < 10 * 60_000) return hit.sol;
      const sol = await retry(() => orca.quoteOpenRent(quoteAs, pool, lower, upper, budget));
      rent.set(k, { at: Date.now(), sol });
      return sol;
    },
  };
}

interface PaperPosition {
  pool: string;
  mint: string;
  tickLower: number;
  tickUpper: number;
  lower: number;
  upper: number;
  /** Human units, as everywhere in the LP path. */
  liquidity: number;
  feesA: number;
  feesB: number;
  /** The fee-growth checkpoint (decimal strings: u128) and the tick at the last accrual. */
  fgA: string;
  fgB: string;
  tick: number;
  /** Intervals accrued at half because the price crossed a bound: how approximate the fees are. */
  crossings: number;
}

interface PaperBook {
  v: 1;
  owner: string;
  /** Token balances by mint; native SOL and wSOL are one balance under the native mint. */
  tokens: Record<string, number>;
  positions: PaperPosition[];
  seq: number;
  fundedUsd: number;
  fundedAt: number | null;
}

export interface PaperLpVenueOptions {
  reader: PaperReader;
  /** Folder for the per-owner files; null keeps everything in memory (tests). */
  dir: string | null;
  /** USD a fresh wallet is funded with, split 50/50 between the pool's two tokens at the live price. */
  fundUsd: number;
  /** USD per whole token (Pyth), to fund a pool not quoted in USDC. Undefined: not funded yet. */
  usdOf: (symbol: string) => Promise<number | undefined>;
  /** Pool reads are shared this long, so every strategy in a tick sees one snapshot. Default 10 s. */
  cacheMs?: number;
  now?: () => number;
}

export class PaperLpVenue implements LpVenue {
  readonly kind = "paper" as const;
  private books = new Map<string, PaperBook>();
  private reads = new Map<string, { at: number; read: PaperPoolRead }>();

  constructor(private readonly opts: PaperLpVenueOptions) {
    if (opts.dir) fs.mkdirSync(opts.dir, { recursive: true });
  }

  private get now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private async read(pool: LpPool): Promise<PaperPoolRead> {
    const hit = this.reads.get(pool.address);
    if (hit && this.now - hit.at < (this.opts.cacheMs ?? 10_000)) return hit.read;
    const read = await this.opts.reader.pool(pool);
    this.reads.set(pool.address, { at: this.now, read });
    return read;
  }

  private file(owner: string): string | null {
    return this.opts.dir ? path.join(this.opts.dir, `${owner.replace(/[^A-Za-z0-9_-]/g, "_")}.json`) : null;
  }

  private book(owner: string): PaperBook {
    let b = this.books.get(owner);
    if (b) return b;
    const f = this.file(owner);
    if (f && fs.existsSync(f)) b = JSON.parse(fs.readFileSync(f, "utf8")) as PaperBook;
    b ??= { v: 1, owner, tokens: {}, positions: [], seq: 0, fundedUsd: 0, fundedAt: null };
    this.books.set(owner, b);
    return b;
  }

  private save(b: PaperBook): void {
    const f = this.file(b.owner);
    if (!f) return;
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(b, null, 1));
    fs.renameSync(`${f}.tmp`, f);
  }

  private bal(b: PaperBook, mint: string): number {
    return b.tokens[mint] ?? 0;
  }

  private add(b: PaperBook, mint: string, amount: number): void {
    b.tokens[mint] = Math.max(0, this.bal(b, mint) + amount);
  }

  /** The first read of an owner funds the wallet from fundUsd at the live price, like a faucet. */
  private async fund(b: PaperBook, pool: LpPool, read: PaperPoolRead): Promise<void> {
    if (b.fundedAt !== null) return;
    const usdB = pool.symbolB === "USDC" ? 1 : await this.opts.usdOf(pool.symbolB).catch(() => undefined);
    const usdA = pool.symbolB === "USDC" ? read.price : await this.opts.usdOf(pool.symbolA).catch(() => undefined);
    const a = usdA ? usdA : usdB ? read.price * usdB : undefined;
    const bp = usdB ? usdB : usdA ? usdA / read.price : undefined;
    if (!a || !bp) return; // no USD price yet: try again on the next read
    const half = this.opts.fundUsd / 2;
    this.add(b, pool.mintA, half / a);
    this.add(b, pool.mintB, half / bp);
    this.add(b, NATIVE_MINT, PAPER_FEE_SOL);
    b.fundedUsd = this.opts.fundUsd;
    b.fundedAt = this.now;
    this.save(b);
  }

  /** Bring every position of this owner in this pool up to the latest fee growth. */
  private accrue(b: PaperBook, pool: LpPool, read: PaperPoolRead): void {
    let changed = false;
    for (const p of b.positions) {
      if (p.pool !== pool.address) continue;
      const share = accrualShare(p, read.tick);
      if (share > 0) {
        const lRaw = rawLiquidity(p.liquidity, pool);
        p.feesA += (share * lRaw * Number(growthDelta(BigInt(p.fgA), read.feeGrowthA))) / Q64 / 10 ** pool.decimalsA;
        p.feesB += (share * lRaw * Number(growthDelta(BigInt(p.fgB), read.feeGrowthB))) / Q64 / 10 ** pool.decimalsB;
        if (share < 1) p.crossings++;
      }
      if (p.fgA !== String(read.feeGrowthA) || p.tick !== read.tick) changed = true;
      p.fgA = String(read.feeGrowthA);
      p.fgB = String(read.feeGrowthB);
      p.tick = read.tick;
    }
    if (changed) this.save(b);
  }

  private sig(b: PaperBook): string {
    b.seq++;
    return `paper-${b.seq}`;
  }

  /** Pay one virtual transaction's fee; false when the wallet can't. */
  private payFee(b: PaperBook): boolean {
    if (this.bal(b, NATIVE_MINT) < TX_FEE_SOL) return false;
    this.add(b, NATIVE_MINT, -TX_FEE_SOL);
    return true;
  }

  async pool(pool: LpPool): Promise<LpPoolState> {
    const { feeGrowthA: _a, feeGrowthB: _b, tick: _t, ...state } = await this.read(pool);
    return state;
  }

  async position(owner: string, pool: LpPool, price: number): Promise<LpPositionState | null> {
    const b = this.book(owner);
    const p = b.positions.find((x) => x.pool === pool.address);
    if (!p) return null;
    this.accrue(b, pool, await this.read(pool));
    const { a, b: bb } = amountsForLiquidity(p.liquidity, price, p.lower, p.upper);
    return { mint: p.mint, lowerPrice: p.lower, upperPrice: p.upper, liquidity: p.liquidity, amountA: a, amountB: bb, feesA: p.feesA, feesB: p.feesB };
  }

  async balances(owner: string, pool: LpPool): Promise<LpBalances> {
    const b = this.book(owner);
    await this.fund(b, pool, await this.read(pool));
    return { a: this.bal(b, pool.mintA), b: this.bal(b, pool.mintB), sol: this.bal(b, NATIVE_MINT) };
  }

  async quoteOpenRent(_owner: string, pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }): Promise<number> {
    return this.opts.reader.quoteOpenRent(pool, lower, upper, budget);
  }

  async quoteSwap(_owner: string, pool: LpPool, aToB: boolean, amountIn: number): Promise<{ amountOut: number; impactBps: number }> {
    return this.opts.reader.quoteSwap(pool, aToB, amountIn);
  }

  async open(signer: LpSigner, pool: LpPool, lower: number, upper: number, budget: { a: number; b: number }): Promise<LpTxResult> {
    try {
      if (pool.venue !== "orca") return failed(`paper: trades Orca pools only (${pool.name} is on ${pool.venue})`);
      const b = this.book(signer.publicKey);
      if (b.positions.some((x) => x.pool === pool.address)) return failed("paper: a position in this pool is already open");
      const read = await this.read(pool);
      await this.fund(b, pool, read);
      // Ticks on the pool's spacing, as Orca stores them. Orca rounds each bound to the nearest
      // initializable tick; this widens instead (at most one spacing, 0.04% here), never narrower.
      const tickLower = alignTick(priceToTick(lower, pool.decimalsA, pool.decimalsB), pool.tickSpacing, "lower");
      const upperFloor = priceToTick(upper, pool.decimalsA, pool.decimalsB);
      const upperTick = tickToPrice(upperFloor, pool.decimalsA, pool.decimalsB) < upper ? upperFloor + 1 : upperFloor;
      const tickUpper = alignTick(upperTick, pool.tickSpacing, "upper");
      const lo = tickToPrice(tickLower, pool.decimalsA, pool.decimalsB);
      const hi = tickToPrice(tickUpper, pool.decimalsA, pool.decimalsB);
      const rent = await this.opts.reader.quoteOpenRent(pool, lo, hi, budget).catch(() => 0);
      const solIsA = pool.mintA === NATIVE_MINT;
      // SOL that must stay for this transaction's fee and the never-refunded rent.
      const keep = TX_FEE_SOL + rent;
      const a = Math.min(budget.a, this.bal(b, pool.mintA) - (solIsA ? keep : 0));
      const bb = Math.min(budget.b, this.bal(b, pool.mintB));
      // The most liquidity both amounts allow, at the live price.
      const per = amountsForLiquidity(1, read.price, lo, hi);
      const L = Math.min(per.a > 1e-15 ? a / per.a : Infinity, per.b > 1e-15 ? bb / per.b : Infinity);
      if (!(L > 0) || !Number.isFinite(L)) return failed("paper: nothing to deposit");
      if (this.bal(b, NATIVE_MINT) < keep) return failed("paper: not enough SOL for the fee and rent");
      const used = amountsForLiquidity(L, read.price, lo, hi);
      this.add(b, pool.mintA, -used.a);
      this.add(b, pool.mintB, -used.b);
      this.add(b, NATIVE_MINT, -keep);
      const sig = this.sig(b);
      const mint = `paper-position-${b.seq}`;
      b.positions.push({
        pool: pool.address,
        mint,
        tickLower,
        tickUpper,
        lower: lo,
        upper: hi,
        liquidity: L,
        feesA: 0,
        feesB: 0,
        fgA: String(read.feeGrowthA),
        fgB: String(read.feeGrowthB),
        tick: read.tick,
        crossings: 0,
      });
      this.save(b);
      return { status: "submitted", signatures: [sig], settled: true, note: paperNote(rent), positionMint: mint };
    } catch (e) {
      return failed(`paper: ${(e as Error).message.slice(0, 180)}`);
    }
  }

  async close(signer: LpSigner, pool: LpPool, positionMint: string): Promise<LpTxResult> {
    try {
      const b = this.book(signer.publicKey);
      const p = b.positions.find((x) => x.mint === positionMint);
      if (!p) return failed("paper: no such position");
      const read = await this.read(pool);
      this.accrue(b, pool, read);
      if (!this.payFee(b)) return failed("paper: not enough SOL for the fee");
      const { a, b: bb } = amountsForLiquidity(p.liquidity, read.price, p.lower, p.upper);
      this.add(b, pool.mintA, a + p.feesA);
      this.add(b, pool.mintB, bb + p.feesB);
      b.positions = b.positions.filter((x) => x !== p);
      const sig = this.sig(b);
      this.save(b);
      const approx = p.crossings ? ` Fees counted at half for ${p.crossings} interval(s) that crossed a bound.` : "";
      return { status: "submitted", signatures: [sig], settled: true, note: `${paperNote(0)}${approx}` };
    } catch (e) {
      return failed(`paper: ${(e as Error).message.slice(0, 180)}`);
    }
  }

  async swap(signer: LpSigner, pool: LpPool, aToB: boolean, amountIn: number): Promise<LpTxResult> {
    try {
      const b = this.book(signer.publicKey);
      await this.fund(b, pool, await this.read(pool));
      const inMint = aToB ? pool.mintA : pool.mintB;
      const outMint = aToB ? pool.mintB : pool.mintA;
      const feeFromIn = inMint === NATIVE_MINT ? TX_FEE_SOL : 0;
      if (amountIn + feeFromIn > this.bal(b, inMint) + 1e-12) return failed("paper: insufficient balance for the swap");
      const { amountOut } = await this.opts.reader.quoteSwap(pool, aToB, amountIn);
      if (!this.payFee(b)) return failed("paper: not enough SOL for the fee");
      this.add(b, inMint, -amountIn);
      this.add(b, outMint, amountOut);
      const sig = this.sig(b);
      this.save(b);
      return { status: "submitted", signatures: [sig], settled: true, note: paperNote(0) };
    } catch (e) {
      return failed(`paper: ${(e as Error).message.slice(0, 180)}`);
    }
  }

  async signatureStatus(): Promise<LpSignatureStatus> {
    return "confirmed";
  }
}

/** L_raw from human liquidity: the inverse of orca.ts's humanL. */
export function rawLiquidity(lHuman: number, pool: Pick<LpPool, "decimalsA" | "decimalsB">): number {
  return lHuman * 10 ** ((pool.decimalsA + pool.decimalsB) / 2);
}

/** The growth since a checkpoint; the u128 counter wraps, so the difference is taken mod 2^128. */
export function growthDelta(then: bigint, now: bigint): bigint {
  return (((now - then) % U128) + U128) % U128;
}

/** In range at both reads: 1. In at one only (a bound was crossed): ½. Out at both: 0. Orca counts a tick in [lower, upper). */
export function accrualShare(p: Pick<PaperPosition, "tickLower" | "tickUpper" | "tick">, tickNow: number): number {
  const inAt = (t: number) => t >= p.tickLower && t < p.tickUpper;
  const was = inAt(p.tick);
  const is = inAt(tickNow);
  return was && is ? 1 : was || is ? 0.5 : 0;
}

function paperNote(rentSol: number): string {
  return `Paper: nothing sent${rentSol > 0 ? `; ${rentSol.toFixed(4)} SOL of never-refunded rent counted` : ""}.`;
}

function failed(note: string): LpTxResult {
  return { status: "failed", signatures: [], settled: false, note };
}
