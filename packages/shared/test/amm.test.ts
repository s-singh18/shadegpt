import { describe, expect, it } from "vitest";
import {
  AMM_FEE_TIERS_BPS,
  DEVNET_AMM_PARAMS as P,
  MIN_LOCKED_SHARES,
  checkAmmParams,
  exactCurveOut,
  initShares,
  lpAdd,
  lpRemove,
  quoteSwap,
  spotPrice,
  type SwapInput,
} from "../src/amm";

const SOL = 1_000_000_000n;
const USDC = 1_000_000n;

// A 50 SOL / 3,000 USDC pool: spot $60.
const R = { priceQuote: 3_000n * USDC, priceBase: 50n * SOL };
const swap = (over: Partial<SwapInput> = {}): SwapInput => ({
  buyBase: true,
  amount: 60n * USDC,
  minOut: 0n,
  ...R,
  prevIn: 0n,
  feeBps: 30n,
  maxFlowBps: 1_000n,
  ...over,
});

// Deterministic pseudo-random bigints, so a failure reproduces.
function rng(seed: number) {
  let s = seed >>> 0;
  return (max: bigint) => {
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    const hi = BigInt(s);
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    return ((hi << 32n) | BigInt(s)) % (max + 1n);
  };
}

describe("params", () => {
  it("accepts the devnet defaults and every fee tier", () => {
    expect(checkAmmParams(P)).toBeNull();
    for (const feeBps of AMM_FEE_TIERS_BPS) expect(checkAmmParams({ ...P, feeBps })).toBeNull();
  });
  it("refuses an off-tier fee, a flow cap past 25%, and an exit delay under the stall period", () => {
    expect(checkAmmParams({ ...P, feeBps: 31n })).toMatch(/fee/);
    expect(checkAmmParams({ ...P, maxFlowBps: 2_501n })).toMatch(/flow cap/);
    expect(checkAmmParams({ ...P, maxFlowBps: 0n })).toMatch(/flow cap/);
    expect(checkAmmParams({ ...P, lpExitDelaySlots: P.stallSlots - 1n })).toMatch(/exit delay/);
  });
});

describe("creation", () => {
  it("mints 2 × quote shares and locks MIN_LOCKED_SHARES of them", () => {
    const r = initShares(50n * SOL, 3_000n * USDC)!;
    expect(r.totalShares).toBe(6_000n * USDC);
    expect(r.creatorShares).toBe(6_000n * USDC - MIN_LOCKED_SHARES);
  });
  it("refuses a zero side and a pool that would be all lock", () => {
    expect(initShares(0n, 1n * USDC)).toBeNull();
    expect(initShares(1n, 0n)).toBeNull();
    expect(initShares(1n, 500n)).toBeNull(); // 1,000 shares: nothing left for the creator
  });
  it("prices spot from the reserves", () => {
    expect(spotPrice(R.priceQuote, R.priceBase, SOL)).toBe(60n * USDC);
  });
});

describe("swaps (golden: swap_amm_v4 must return these exact numbers)", () => {
  it("a 60 USDC buy from an empty epoch", () => {
    const q = quoteSwap(swap());
    expect(q).toEqual({ ok: true, reason: null, out: 977_119_816n, afterFee: 59_820_000n });
    // Exact x·y=k pays 0.977508… SOL: the expansion is 0.04% under it, never above.
    expect(Number(q.out)).toBeLessThanOrEqual(exactCurveOut(R.priceQuote, R.priceBase, 0n, q.afterFee));
  });
  it("the same buy after 200 USDC of earlier buys this epoch pays less", () => {
    const q = quoteSwap(swap({ prevIn: 200n * USDC }));
    expect(q.out).toBe(844_186_483n); // exact: 0.860189… (1.9% under, late in a busy epoch)
    expect(q.out).toBeLessThan(quoteSwap(swap()).out);
  });
  it("a 1 SOL sell", () => {
    const q = quoteSwap(swap({ buyBase: false, amount: 1n * SOL }));
    expect(q).toEqual({ ok: true, reason: null, out: 58_627_189n, afterFee: 997_000_000n });
  });
  it("refuses past the per-epoch flow cap, below min_out, and dust; zero is a no-op", () => {
    expect(quoteSwap(swap({ amount: 301n * USDC })).reason).toBe("over_flow_cap"); // cap = 300 USDC
    expect(quoteSwap(swap({ amount: 100n * USDC, prevIn: 201n * USDC })).reason).toBe("over_flow_cap");
    expect(quoteSwap(swap({ amount: 300n * USDC })).ok).toBe(true);
    expect(quoteSwap(swap({ minOut: 977_119_817n })).reason).toBe("below_min_out");
    expect(quoteSwap(swap({ buyBase: false, amount: 10n })).reason).toBe("dust");
    expect(quoteSwap(swap({ amount: 0n }))).toEqual({ ok: true, reason: null, out: 0n, afterFee: 0n });
    expect(quoteSwap(swap({ priceBase: 0n })).reason).toBe("zero_reserve");
  });
  it("never pays more than the exact curve, for random pools and epochs under the cap", () => {
    const r = rng(7);
    for (let n = 0; n < 2_000; n++) {
      const rIn = 1_000n + r(10n ** 15n);
      const rOut = 1_000n + r(10n ** 15n);
      const maxFlowBps = 1n + r(2_499n);
      const cap = (rIn * maxFlowBps) / 10_000n;
      const prevIn = r(cap);
      const amount = r(cap - prevIn);
      const buyBase = n % 2 === 0;
      const q = quoteSwap({ buyBase, amount, minOut: 0n, priceQuote: buyBase ? rIn : rOut, priceBase: buyBase ? rOut : rIn, prevIn, feeBps: 30n, maxFlowBps });
      if (!q.ok) continue;
      // A little slack for float error in the reference only.
      expect(Number(q.out)).toBeLessThanOrEqual(exactCurveOut(rIn, rOut, prevIn, q.afterFee) * (1 + 1e-12) + 1);
    }
  });
});

describe("liquidity (golden: provide_amm_v4)", () => {
  const pool = { reserveQuote: R.priceQuote, reserveBase: R.priceBase, totalShares: 6_000n * USDC };
  it("adds at the pool ratio and takes only what the mint needs", () => {
    // Offers 10 SOL but the 300 USDC side binds: 5 SOL are used.
    expect(lpAdd(300n * USDC, 10n * SOL, pool)).toEqual({ ok: true, minted: 600n * USDC, usedQuote: 300n * USDC, usedBase: 5n * SOL });
  });
  it("rounds what it takes up", () => {
    const a = lpAdd(1_000_001n, 1n * SOL, { ...pool, totalShares: 6_000n * USDC + 7n });
    expect(a.ok).toBe(true);
    expect(a.usedQuote * pool.totalShares).toBeGreaterThanOrEqual(a.minted * pool.reserveQuote);
  });
  it("refuses an add that mints nothing", () => {
    expect(lpAdd(0n, 1n * SOL, pool).ok).toBe(false);
  });
  it("removes pro rata, rounded down; a round trip never gains", () => {
    expect(lpRemove(600n * USDC, pool)).toEqual({ ok: true, quote: 300n * USDC, base: 5n * SOL });
    const r = rng(11);
    for (let n = 0; n < 500; n++) {
      const p = { reserveQuote: 1n + r(10n ** 13n), reserveBase: 1n + r(10n ** 15n), totalShares: 1_000n + r(10n ** 13n) };
      const add = lpAdd(r(10n ** 12n), r(10n ** 14n), p);
      if (!add.ok) continue;
      const after = { reserveQuote: p.reserveQuote + add.usedQuote, reserveBase: p.reserveBase + add.usedBase, totalShares: p.totalShares + add.minted };
      const back = lpRemove(add.minted, after);
      expect(back.quote).toBeLessThanOrEqual(add.usedQuote);
      expect(back.base).toBeLessThanOrEqual(add.usedBase);
    }
  });
});
