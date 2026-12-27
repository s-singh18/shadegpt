// The paper LP venue: live reads (faked here), virtual writes, and fees from the pool's own
// fee-growth counter.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LP_POOLS, LpConfig, type LpPool, type OrcaLpPool, priceToTick } from "@shade/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type PaperPoolRead, type PaperReader, PaperLpVenue, PAPER_FEE_SOL, accrualShare, growthDelta, orcaPaperReader, rawLiquidity } from "../src/adapters/paperLp";
import type { OrcaLpVenue } from "../src/adapters/orca";
import { MockPoolStats } from "../src/adapters/poolStats";
import { MockUsdOracle } from "../src/adapters/usdOracle";
import { TX_FEE_SOL, evaluateLp } from "../src/lp/evaluate";
import { freshState } from "../src/state";

const POOL = LP_POOLS[0] as OrcaLpPool; // SOL/USDC, 9/6 decimals, tick spacing 4
const JLP: LpPool = LP_POOLS.find((p) => p.symbolB === "JLP")!;
const Q64 = 1n << 64n;
const signer = { secretKey: new Uint8Array(64), publicKey: "paper-test" };

class FakeReader implements PaperReader {
  r: PaperPoolRead = { address: POOL.address, price: 60, activeLiquidity: 1e7, feeRate: 0.0004, protocolFeeRate: 0.13, feeGrowthA: 0n, feeGrowthB: 0n, tick: priceToTick(60, 9, 6) };
  rent = 0.001;
  setPrice(p: number): void {
    this.r = { ...this.r, price: p, tick: priceToTick(p, POOL.decimalsA, POOL.decimalsB) };
  }
  /** Fees of `perL` raw token per unit of raw liquidity, on each side. */
  grow(perLA: number, perLB: number): void {
    this.r = { ...this.r, feeGrowthA: this.r.feeGrowthA + BigInt(Math.round(perLA * 2 ** 64)), feeGrowthB: this.r.feeGrowthB + BigInt(Math.round(perLB * 2 ** 64)) };
  }
  async pool(pool: LpPool) {
    return { ...this.r, address: pool.address };
  }
  async quoteSwap(_pool: LpPool, aToB: boolean, amountIn: number) {
    const P = this.r.price;
    return { amountOut: (aToB ? amountIn * P : amountIn / P) * 0.999, impactBps: 6 };
  }
  async quoteOpenRent() {
    return this.rent;
  }
}

let reader: FakeReader;
let dir: string;
const venue = (d: string | null = dir) => new PaperLpVenue({ reader, dir: d, fundUsd: 50, usdOf: async (s) => ({ SOL: reader.r.price, JLP: 4 })[s], cacheMs: 0 });

beforeEach(() => {
  reader = new FakeReader();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lp-paper-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("PaperLpVenue", () => {
  it("funds a fresh wallet 50/50 at the live price, plus SOL for fees", async () => {
    const v = venue();
    const b = await v.balances(signer.publicKey, POOL);
    expect(b.a).toBeCloseTo(25 / 60 + PAPER_FEE_SOL, 12);
    expect(b.b).toBeCloseTo(25, 12);
    expect(b.sol).toBe(b.a); // native SOL is token A in a SOL pool
    // A pool not quoted in USDC is funded through the oracle: $25 of JLP at $4.
    const j = await v.balances("paper-jlp", JLP);
    expect(j.b).toBeCloseTo(25 / 4, 12);
  });

  it("opens on the pool's tick spacing, never narrower than asked, and pays the fee and the rent", async () => {
    const v = venue();
    const before = await v.balances(signer.publicKey, POOL);
    const r = await v.open(signer, POOL, 60 / 1.05, 63, { a: 0.4, b: 24 });
    expect(r).toMatchObject({ status: "submitted", settled: true, signatures: ["paper-1"], positionMint: "paper-position-1" });
    const p = (await v.position(signer.publicKey, POOL, 60))!;
    const tl = priceToTick(p.lowerPrice * (1 + 1e-12), 9, 6);
    expect(Math.abs(tl % POOL.tickSpacing)).toBe(0);
    expect(p.lowerPrice).toBeLessThanOrEqual(60 / 1.05);
    expect(p.upperPrice).toBeGreaterThanOrEqual(63);
    expect(p.upperPrice / 63).toBeLessThan(1 + 0.0004 * 1.01); // wider by at most one spacing
    const after = await v.balances(signer.publicKey, POOL);
    expect(before.a - after.a).toBeCloseTo(p.amountA + TX_FEE_SOL + reader.rent, 12);
    expect(before.b - after.b).toBeCloseTo(p.amountB, 12);
    expect(p.amountA).toBeLessThanOrEqual(0.4 + 1e-12);
    expect(p.amountB).toBeLessThanOrEqual(24 + 1e-12);
    expect(await v.signatureStatus()).toBe("confirmed");
  });

  it("raw liquidity is L_human × 10^((decA+decB)/2): the golden case", () => {
    expect(rawLiquidity(100, POOL)).toBeCloseTo(100 * 10 ** 7.5, 3);
    expect(rawLiquidity(100, POOL)).toBeCloseTo(3_162_277_660.17, 1);
  });

  it("earns L_raw × Δ feeGrowth / 2^64 while in range: the golden case", async () => {
    const v = venue();
    await v.open(signer, POOL, 57, 63, { a: 0.4, b: 24 });
    const L = (await v.position(signer.publicKey, POOL, 60))!.liquidity;
    // 0.001 raw USDC and 1e-6 raw lamports per unit of raw liquidity.
    reader.grow(1e-6, 1e-3);
    const p = (await v.position(signer.publicKey, POOL, 60))!;
    expect(p.feesB).toBeCloseTo((L * 10 ** 7.5 * 1e-3) / 1e6, 9);
    expect(p.feesA).toBeCloseTo((L * 10 ** 7.5 * 1e-6) / 1e9, 12);
    // A read with no new growth adds nothing: accrual is against a checkpoint.
    const again = (await v.position(signer.publicKey, POOL, 60))!;
    expect(again.feesB).toBe(p.feesB);
  });

  it("counts half when the price crossed a bound between reads, and nothing out of range at both", async () => {
    const v = venue();
    await v.open(signer, POOL, 57, 63, { a: 0.4, b: 24 });
    const L = (await v.position(signer.publicKey, POOL, 60))!.liquidity;
    const full = (L * 10 ** 7.5 * 1e-3) / 1e6;
    reader.setPrice(70); // left the range
    reader.grow(0, 1e-3);
    const crossed = (await v.position(signer.publicKey, POOL, 70))!;
    expect(crossed.feesB).toBeCloseTo(full / 2, 9);
    reader.grow(0, 1e-3); // out at both reads
    expect((await v.position(signer.publicKey, POOL, 70))!.feesB).toBeCloseTo(full / 2, 9);
    reader.setPrice(60); // back in
    reader.grow(0, 1e-3);
    expect((await v.position(signer.publicKey, POOL, 60))!.feesB).toBeCloseTo(full, 9);
    const r = await v.close(signer, POOL, crossed.mint);
    expect(r.note).toMatch(/half for 2 interval/);
  });

  it("the share rule, and the fee-growth counter's u128 wrap", () => {
    const p = { tickLower: 100, tickUpper: 200, tick: 150 };
    expect(accrualShare(p, 199)).toBe(1);
    expect(accrualShare(p, 200)).toBe(0.5); // Orca's range is [lower, upper)
    expect(accrualShare({ ...p, tick: 50 }, 250)).toBe(0);
    expect(growthDelta((1n << 128n) - 10n, 5n)).toBe(15n);
    expect(growthDelta(Q64, Q64 * 3n)).toBe(Q64 * 2n);
  });

  it("swaps at the live quote, so the fee and impact are real, and pays the transaction fee", async () => {
    const v = venue();
    const b0 = await v.balances(signer.publicKey, POOL);
    const r = await v.swap(signer, POOL, true, 0.1);
    expect(r.status).toBe("submitted");
    const b1 = await v.balances(signer.publicKey, POOL);
    expect(b1.b - b0.b).toBeCloseTo(0.1 * 60 * 0.999, 12);
    expect(b0.a - b1.a).toBeCloseTo(0.1 + TX_FEE_SOL, 12);
    expect((await v.swap(signer, POOL, false, 1_000)).status).toBe("failed");
  });

  it("closes at the live price with the fees earned", async () => {
    const v = venue();
    const r = await v.open(signer, POOL, 57, 63, { a: 0.4, b: 24 });
    reader.grow(0, 1e-3);
    const p = (await v.position(signer.publicKey, POOL, 60))!;
    const b0 = await v.balances(signer.publicKey, POOL);
    expect((await v.close(signer, POOL, r.positionMint!)).status).toBe("submitted");
    const b1 = await v.balances(signer.publicKey, POOL);
    expect(b1.b - b0.b).toBeCloseTo(p.amountB + p.feesB, 9);
    expect(b1.a - b0.a).toBeCloseTo(p.amountA + p.feesA - TX_FEE_SOL, 12);
    expect(await v.position(signer.publicKey, POOL, 60)).toBeNull();
  });

  it("keeps the wallet and the position across a restart", async () => {
    const r = await venue().open(signer, POOL, 57, 63, { a: 0.4, b: 24 });
    reader.grow(0, 1e-3);
    const restarted = venue();
    const p = (await restarted.position(signer.publicKey, POOL, 60))!;
    expect(p.mint).toBe(r.positionMint);
    expect(p.feesB).toBeGreaterThan(0);
    // The checkpoint was saved: another restart earns nothing more without new growth.
    expect((await venue().position(signer.publicKey, POOL, 60))!.feesB).toBe(p.feesB);
    expect(fs.readdirSync(dir)).toEqual(["paper-test.json"]);
  });

  it("drives the whole LP evaluation: an always-on strategy opens on the paper venue", async () => {
    const v = venue(null);
    const state = freshState();
    const receipts: { status: string; note: string | null }[] = [];
    const config = LpConfig.parse({
      venue: "orca", pool: POOL.address, mode: "run", maxPositionUsd: 50, rangeWidthPct: 5, minRangeWidthPct: 2,
      gateEnter: 0, gateLeave: 0, gateLookbackH: 24, recentreWaitMin: 60, maxRebalancesPerDay: 4, maxSwapSlippageBps: 50,
    });
    const run = (now: number) =>
      evaluateLp(
        { accountId: "a", config, thesis: "", state, now, intervalMs: 300_000, signer, addReceipt: (r) => receipts.push(r), standDown: () => {} },
        { venue: v, stats: new MockPoolStats({ gateRatio: 0.5, dailySigma: 0.03 }), oracle: new MockUsdOracle(() => ({ SOL: reader.r.price })), localWallet: true },
      );
    await run(1_000_000);
    expect(receipts.map((r) => r.status)).toEqual(["submitted"]);
    expect(receipts[0]!.note).toMatch(/Paper: nothing sent/);
    expect(state.lp!.positionMint).toBe("paper-position-1");
    expect(state.lp!.summary!.valueUsd).toBeGreaterThan(40);
    expect(state.lp!.summary!.oracleDeviationPct).toBeCloseTo(0, 9);
  });

  it("the Orca reader backs off on 429s, gives up on other errors, and shares a rent quote per range", async () => {
    let fails = 2;
    const calls = { rent: 0, swap: 0 };
    const orca = {
      quoteSwap: async () => {
        calls.swap++;
        if (fails-- > 0) throw new Error("HTTP error (429): Too Many Requests");
        return { amountOut: 6, impactBps: 1 };
      },
      quoteOpenRent: async () => {
        calls.rent++;
        return 0.001;
      },
      poolGrowth: async () => {
        throw new Error("Orca returned a different pool");
      },
    } as unknown as OrcaLpVenue;
    const slept: number[] = [];
    const r = orcaPaperReader(orca, undefined, async (ms) => void slept.push(ms));
    expect(await r.quoteSwap(POOL, true, 0.1)).toEqual({ amountOut: 6, impactBps: 1 });
    expect([calls.swap, slept]).toEqual([3, [1500, 3000]]);
    await expect(r.pool(POOL)).rejects.toThrow(/different pool/);
    expect(slept).toHaveLength(2);
    await r.quoteOpenRent(POOL, 57, 63, { a: 0.4, b: 24 });
    await r.quoteOpenRent(POOL, 57, 63, { a: 0.1, b: 5 });
    await r.quoteOpenRent(POOL, 55, 63, { a: 0.4, b: 24 });
    expect(calls.rent).toBe(2);
  });
});
