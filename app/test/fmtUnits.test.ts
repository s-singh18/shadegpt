import { describe, expect, it } from "vitest";
import { fmtUnits } from "@/components/ui";

describe("fmtUnits", () => {
  it("shows tiny amounts as plain decimals, never in scientific notation", () => {
    expect(fmtUnits(1.7e-8)).toBe("0.000000017"); // 17 lamports
    expect(fmtUnits(1e-9)).toBe("0.000000001"); // 1 lamport
    expect(fmtUnits(1e-6)).toBe("0.000001"); // 1 micro-USDC
    expect(fmtUnits(0.000123456)).toBe("0.000123");
    expect(fmtUnits(0.0009999)).toBe("0.001");
  });

  it("keeps the existing formats above 0.001", () => {
    expect(fmtUnits(0)).toBe("0");
    expect(fmtUnits(0.024036)).toBe("0.024036");
    expect(fmtUnits(1.76715)).toBe("1.7672");
    expect(fmtUnits(58.86164)).toBe("58.8616");
    expect(fmtUnits(12345.6789)).toBe("12,345.6789");
  });

  it("formats negatives like positives", () => {
    expect(fmtUnits(-5)).toBe("-5");
    expect(fmtUnits(-0.5)).toBe("-0.5");
    expect(fmtUnits(-1.7e-8)).toBe("-0.000000017");
  });
});
