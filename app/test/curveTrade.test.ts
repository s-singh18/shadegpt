import { describe, expect, it } from "vitest";
import { SOL_FEE_RESERVE_LAMPORTS, minOutFor, parseUnits, shieldable, unitsText } from "../lib/client/curveTrade";

describe("curve trade helpers", () => {
  it("parses amounts at any mint's decimals, rounding down", () => {
    expect(parseUnits("1.5", 6)).toBe(1_500_000n);
    expect(parseUnits("0.123456789", 6)).toBe(123_456n);
    expect(parseUnits(".05", 9)).toBe(50_000_000n);
    expect(parseUnits("7", 0)).toBe(7n);
    for (const bad of ["", ".", "0", "0.0000001", "-1", "1e3", "abc"]) expect(parseUnits(bad, 6)).toBeNull();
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
});
