import { describe, expect, it } from "vitest";
import { lpAdd, pricingReserves, quoteSwap } from "@shade/shared/amm";
import { SOL_FEE_RESERVE_LAMPORTS, createRentLamports, createShortfall, MARKET_MAX_AGE_SECS, minOutFor, openingPriceGap, pairedAmount, parseUnits, sharesFraction, shieldable, swapRefusalReason, unitsText } from "../lib/client/curveTrade";

describe("curve trade helpers", () => {
  it("parses amounts at any mint's decimals, rounding down", () => {
    expect(parseUnits("1.5", 6)).toBe(1_500_000n);
    expect(parseUnits("0.123456789", 6)).toBe(123_456n);
    expect(parseUnits(".05", 9)).toBe(50_000_000n);
    expect(parseUnits("7", 0)).toBe(7n);
    for (const bad of ["", ".", "0", "0.0000001", "-1", "1e3", "abc"]) expect(parseUnits(bad, 6)).toBeNull();
  });

  it("reads commas the way the app prints numbers: thousands groups drop out, a lone comma is a decimal", () => {
    expect(parseUnits("1,000", 6)).toBe(1_000_000_000n);
    expect(parseUnits("1,234,567.5", 6)).toBe(1_234_567_500_000n);
    expect(parseUnits(" 12,345 ", 0)).toBe(12_345n);
    expect(parseUnits("1,5", 6)).toBe(1_500_000n);
    expect(parseUnits("0,25", 6)).toBe(250_000n);
    expect(parseUnits("0,001", 6)).toBe(1_000n);
    expect(parseUnits("1,", 6)).toBe(1_000_000n);
    for (const bad of ["1,00,0", "1,000,00", "1.000,5", ",", "1,2,3"]) expect(parseUnits(bad, 6)).toBeNull();
  });

  it("prints base units as plain decimals that parse back", () => {
    expect(unitsText(1n, 9)).toBe("0.000000001");
    expect(unitsText(2_949_000n, 6)).toBe("2.949");
    expect(unitsText(5n, 0)).toBe("5");
    for (const [n, d] of [
      [123_456_789n, 6],
      [50_000_000n, 9],
      [1n, 6],
    ] as const)
      expect(parseUnits(unitsText(n, d), d)).toBe(n);
  });

  it("keeps the fee reserve back from native SOL only", () => {
    expect(shieldable(1_000_000_000n, true)).toBe(1_000_000_000n - SOL_FEE_RESERVE_LAMPORTS);
    expect(shieldable(SOL_FEE_RESERVE_LAMPORTS - 1n, true)).toBe(0n);
    expect(shieldable(5n, false)).toBe(5n);
  });

  it("seals a minimum below the quote, never zero, and refuses a bad slippage", () => {
    expect(minOutFor(1_000_000n, 100)).toBe(990_000n);
    expect(minOutFor(1_000_000n, 0)).toBe(1_000_000n);
    expect(minOutFor(99n, 300)).toBe(96n);
    expect(minOutFor(1n, 300)).toBe(1n);
    expect(() => minOutFor(100n, 10_000)).toThrow();
    expect(() => minOutFor(100n, -1)).toThrow();
    expect(() => minOutFor(100n, 1.5)).toThrow();
    expect(() => minOutFor(0n, 100)).toThrow();
  });

  it("pairs an add at the pool ratio so the mint uses the typed side in full", () => {
    // The devnet test pool: 0.05 SOL, 2.949 USDC, 5,898,000 shares.
    const pool = { reserveBase: 50_000_000n, reserveQuote: 2_949_000n, totalShares: 5_898_000n };
    const quote = 1_000_000n;
    const base = pairedAmount(quote, pool.reserveQuote, pool.reserveBase)!;
    expect(base).toBe(16_954_900n); // ceil(1e6 · 5e7 / 2.949e6)
    const add = lpAdd(quote, base, pool);
    expect(add.ok).toBe(true);
    expect(add.minted).toBe(2_000_000n);
    expect(add.usedQuote).toBeLessThanOrEqual(quote);
    expect(add.usedBase).toBeLessThanOrEqual(base);
    // From the base side too, for random amounts: the offer always covers what the mint takes.
    for (let i = 1n; i < 400n; i++) {
      const b = i * 123_457n;
      const q = pairedAmount(b, pool.reserveBase, pool.reserveQuote)!;
      const r = lpAdd(q, b, pool);
      if (r.ok) expect(r.usedQuote <= q && r.usedBase <= b).toBe(true);
    }
    expect(pairedAmount(1n, 0n, 5n)).toBeNull();
    expect(pairedAmount(0n, 5n, 5n)).toBeNull();
  });

  it("takes a percentage of shares, rounded down, and refuses a bad one", () => {
    expect(sharesFraction(1_000n, 25)).toBe(250n);
    expect(sharesFraction(3n, 50)).toBe(1n);
    expect(sharesFraction(7n, 100)).toBe(7n);
    for (const bad of [0, 101, -5, 2.5]) expect(() => sharesFraction(10n, bad)).toThrow();
  });

  it("refuses a pool the wallet can't fund, keeping rent and the fee reserve back from native SOL", () => {
    const W = "So11111111111111111111111111111111111111112";
    const T = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
    const rent = 7_632_300n;
    const extra = rent + SOL_FEE_RESERVE_LAMPORTS;
    const solUsdc = (held: { base: bigint; quote: bigint; sol: bigint }) =>
      createShortfall({ baseMint: W, quoteMint: T, baseAmount: 1_000_000_000n, quoteAmount: 60_000_000n, held, wsolMint: W, rent });
    expect(solUsdc({ base: 5_000_000_000n, quote: 0n, sol: 5_000_000_000n })).toEqual({ token: "quote" });
    expect(solUsdc({ base: 0n, quote: 60_000_000n, sol: 1_000_000_000n + extra })).toBeNull();
    expect(solUsdc({ base: 0n, quote: 60_000_000n, sol: 1_000_000_000n + extra - 1n })).toEqual({ token: "sol", needed: 1_000_000_000n + extra });
    // Two SPL tokens: each from its account, and SOL only for rent and fees.
    const spl = (held: { base: bigint; quote: bigint; sol: bigint }) => createShortfall({ baseMint: "A", quoteMint: "B", baseAmount: 5n, quoteAmount: 7n, held, wsolMint: W, rent });
    expect(spl({ base: 4n, quote: 7n, sol: extra })).toEqual({ token: "base" });
    expect(spl({ base: 5n, quote: 7n, sol: extra })).toBeNull();
    expect(spl({ base: 5n, quote: 7n, sol: extra - 1n })).toEqual({ token: "sol", needed: extra });
  });

  it("adds up a create's rent from the chain's rate, with the slot only for a pair and fee's first pool", () => {
    // Devnet's rent on 2026-12-30: (bytes + 128) × 2,575 lamports, as the 2iHi… create paid.
    const at = (bytes: number) => BigInt((bytes + 128) * 2575);
    const rent = { pool: at(1202), config: at(91), token: at(165), slot: at(115) };
    expect(rent).toEqual({ pool: 3_424_750n, config: 563_925n, token: 754_475n, slot: 625_725n });
    expect(createRentLamports(rent, true)).toBe(7_632_300n);
    expect(createRentLamports(rent, false)).toBe(7_006_575n);
  });

  it("measures the opening price against Pyth SOL/USD, for SOL and USDC either way round", () => {
    const W = "wsol";
    const U = "usdc";
    const now = 1_000_000;
    const solUsd = { price: 120, publishTime: now - 60 };
    const gap = (baseMint: string, quoteMint: string, price: number, s: { price: number; publishTime: number } | null = solUsd) =>
      openingPriceGap({ baseMint, quoteMint, price, solUsd: s, now, wsolMint: W, usdcMint: U });
    expect(gap(W, U, 120)).toEqual({ market: 120, gapPct: 0 });
    expect(gap(W, U, 60)?.gapPct).toBeCloseTo(-50);
    expect(gap(W, U, 132)?.gapPct).toBeCloseTo(10);
    // Reversed: SOL per USDC.
    expect(gap(U, W, 1 / 120)?.gapPct).toBeCloseTo(0);
    expect(gap(U, W, 1 / 60)?.gapPct).toBeCloseTo(100);
    // No market for other pairs, without a price, or with a stale one.
    expect(gap("A", U, 120)).toBeNull();
    expect(gap(W, U, 120, null)).toBeNull();
    expect(gap(W, U, 120, { price: 120, publishTime: now - MARKET_MAX_AGE_SECS - 1 })).toBeNull();
    expect(gap(W, U, 0)).toBeNull();
  });

  it("names the likely reason for a refused swap from what was sent (C15, C16 on devnet)", () => {
    const sell = { buyBase: false, feeBps: 30n, maxFlowBps: 1000n, ordersBefore: 1 };
    // C15: 0.002 SOL into 0.05 SOL / 2.949 USDC at 0.5%: a little earlier flow breaks the minimum long before the cap.
    expect(swapRefusalReason({ ...sell, amount: 2_000_000n, minOut: 112_350n, priceBase: 50_000_000n, priceQuote: 2_949_000n, reserveOut: 2_949_000n })).toBe("min_out");
    // C16: 0.005 SOL into 0.052 SOL at 3%: the cap (0.0052) leaves room for only 0.0002 of earlier flow.
    expect(swapRefusalReason({ ...sell, amount: 5_000_000n, minOut: 238_442n, priceBase: 52_000_000n, priceQuote: 2_836_085n, reserveOut: 2_836_085n })).toBe("flow_cap");
    // Over the cap on its own, and nothing earlier in the epoch.
    expect(swapRefusalReason({ ...sell, amount: 6_000_000n, minOut: 1n, priceBase: 52_000_000n, priceQuote: 2_836_085n, reserveOut: 2_836_085n })).toBe("flow_cap");
    expect(swapRefusalReason({ ...sell, ordersBefore: 0, amount: 2_000_000n, minOut: 112_350n, priceBase: 50_000_000n, priceQuote: 2_949_000n, reserveOut: 2_949_000n })).toBeNull();
  });

  it("names the range's bound when earlier flow could have emptied a ranged pool's side (R6 on devnet)", () => {
    // Range 50–70 USDC at 1%, reserves 51_099_362 lamports · 3_060_000 at the epoch's start: virtual reserves price it.
    const pricing = pricingReserves(51_099_362n, 3_060_000n, 50_000_000n, 70_000_000n, 1_000_000_000n)!;
    const r6 = { buyBase: false, feeBps: 100n, maxFlowBps: 1000n, ordersBefore: 1, ...pricing, reserveOut: 3_060_000n };
    // The edge sell (R7) takes the whole real reserve on its own.
    expect(quoteSwap({ ...r6, amount: 57_297_649n, minOut: 0n, prevIn: 0n }).out).toBe(3_060_000n);
    // R6: 0.001 SOL at 3% after it. A little earlier flow breaks the minimum, more empties the reserve: both are named.
    const q = quoteSwap({ ...r6, amount: 1_000_000n, minOut: 0n, prevIn: 0n });
    expect(swapRefusalReason({ ...r6, amount: 1_000_000n, minOut: minOutFor(q.out, 300) })).toBe("min_out_or_range");
    // With no real minimum, only the bound can refuse it.
    expect(swapRefusalReason({ ...r6, amount: 1_000_000n, minOut: 1n })).toBe("range");
    // Full range (the pricing reserves are the real ones), the reserve never runs out.
    expect(swapRefusalReason({ ...r6, priceBase: 51_099_362n, priceQuote: 3_060_000n, amount: 1_000_000n, minOut: 1n })).toBe("flow_cap");
  });
});
