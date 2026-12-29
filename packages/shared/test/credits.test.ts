import { describe, expect, it } from "vitest";
import { DAY_MS, DEFAULT_CREDIT_TIERS, NO_DEPOSIT, checkCreditTiers, decodeOpening, eligibleLp, encodeOpening, nextTierAt, recordLedgerChange, recordProof, tierFor, usageCostMicros } from "../src/credits";

const usd = (n: number) => BigInt(n) * 1_000_000n;
const H = 3_600_000;

describe("credit tiers", () => {
  it("picks the highest tier the deposit reaches", () => {
    expect(checkCreditTiers(DEFAULT_CREDIT_TIERS)).toBeNull();
    expect([0, 99, 100, 999, 1_000, 10_000, 1_000_000].map((n) => tierFor(usd(n)).name)).toEqual(["Free", "Free", "Bronze", "Bronze", "Silver", "Gold", "Gold"]);
  });
  it("refuses tiers that don't start at zero or don't ascend", () => {
    expect(checkCreditTiers(DEFAULT_CREDIT_TIERS.slice(1))).toMatch(/start/);
    expect(checkCreditTiers([DEFAULT_CREDIT_TIERS[0]!, DEFAULT_CREDIT_TIERS[2]!, DEFAULT_CREDIT_TIERS[1]!])).toMatch(/ascend/);
  });
});

describe("the deposit that counts", () => {
  it("counts nothing until a proof is a day old", () => {
    const r = recordProof(NO_DEPOSIT, usd(1_000), 0);
    expect(eligibleLp(r, DAY_MS - 1)).toBe(0n);
    expect(eligibleLp(r, DAY_MS)).toBe(usd(1_000));
  });
  it("drops at once on a withdrawal, and an increase waits a day", () => {
    let r = recordProof(NO_DEPOSIT, usd(1_000), 0);
    r = recordProof(r, usd(100), 2 * DAY_MS);
    expect(eligibleLp(r, 2 * DAY_MS)).toBe(usd(100));
    r = recordProof(r, usd(10_000), 2 * DAY_MS + H);
    expect(eligibleLp(r, 3 * DAY_MS)).toBe(usd(100));
    expect(eligibleLp(r, 3 * DAY_MS + H)).toBe(usd(10_000));
  });
  it("keeps the tier for a day after the ledger changes, then lapses until a new proof", () => {
    let r = recordProof(NO_DEPOSIT, usd(1_000), 0);
    r = recordLedgerChange(recordLedgerChange(r, 2 * DAY_MS), 2 * DAY_MS + 5 * H);
    expect(eligibleLp(r, 3 * DAY_MS - 1)).toBe(usd(1_000));
    expect(eligibleLp(r, 3 * DAY_MS)).toBe(0n);
    r = recordProof(r, usd(1_000), 3 * DAY_MS);
    expect(eligibleLp(r, 3 * DAY_MS)).toBe(0n);
    expect(eligibleLp(r, 4 * DAY_MS)).toBe(usd(1_000));
  });
  it("continues through a change proved within the hour", () => {
    let r = recordLedgerChange(recordProof(NO_DEPOSIT, usd(1_000), 0), 2 * DAY_MS);
    r = recordProof(r, usd(1_200), 2 * DAY_MS + H);
    expect(eligibleLp(r, 2 * DAY_MS + H)).toBe(usd(1_000));
  });
  it("one brief deposit a day doesn't hold a tier", () => {
    let r = recordProof(NO_DEPOSIT, usd(10_000), 0);
    r = recordLedgerChange(r, 60_000); // withdrawn a minute later
    for (let d = 1; d < 6; d++) {
      r = recordLedgerChange(recordProof(r, usd(10_000), d * DAY_MS - H), d * DAY_MS - H + 60_000);
      expect(eligibleLp(r, d * DAY_MS), `day ${d}`).toBe(0n);
    }
  });
  it("says when a new deposit starts to count", () => {
    let r = recordProof(NO_DEPOSIT, usd(1_000), 0);
    expect(nextTierAt(r, DEFAULT_CREDIT_TIERS, H)).toMatchObject({ tier: { name: "Silver" }, at: DAY_MS });
    expect(nextTierAt(r, DEFAULT_CREDIT_TIERS, DAY_MS)).toBeNull();
    r = recordProof(r, usd(10_000), 2 * DAY_MS);
    r = recordProof(r, usd(10_500), 2 * DAY_MS + H);
    expect(nextTierAt(r, DEFAULT_CREDIT_TIERS, 2 * DAY_MS + H)).toMatchObject({ tier: { name: "Gold" }, at: 3 * DAY_MS });
  });
  it("doesn't grow without bound", () => {
    let r = NO_DEPOSIT;
    for (let h = 0; h < 500; h++) r = recordProof(r, usd(500), h * H);
    expect(r.proofs.length).toBeLessThanOrEqual(26);
  });
});

it("prices a call from its tokens, rounding up", () => {
  expect(usageCostMicros({ promptTokens: 1_000, completionTokens: 100 }, { in: 0.06, out: 0.36 })).toBe(96n);
  expect(usageCostMicros({ promptTokens: 1, completionTokens: 0 }, { in: 0.06, out: 0.36 })).toBe(1n);
});

it("encodes every opening at the same length", () => {
  const o = { quote: 1n, base: (1n << 64n) - 1n, shares: 0n, salt: (1n << 128n) - 2n };
  expect(encodeOpening(o)).toHaveLength(80);
  expect(decodeOpening(encodeOpening(o))).toEqual({ ...o, ok: true });
});
