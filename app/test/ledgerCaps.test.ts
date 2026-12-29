import { describe, expect, it } from "vitest";
import { ledgerCapIssue } from "@/lib/client/ledgerCaps";

const NOW = Date.UTC(2026, 11, 29, 20, 0);
const TODAY = BigInt(Math.floor(NOW / 1000 / 86_400));
const caps = { maxInBase: 1_000_000n, maxInQuote: 50_000_000n, maxTradesPerDay: 10, day: TODAY, tradesToday: 3 };

describe("ledgerCapIssue", () => {
  it("flags a sell over the on-chain per-trade cap, naming the cap", () => {
    expect(ledgerCapIssue({ fromAsset: "SOL", amountIn: 0.0085 }, caps, NOW)).toBe("Over the per-trade cap on your private balance (0.001 SOL).");
    expect(ledgerCapIssue({ fromAsset: "USDC", amountIn: 50.01 }, caps, NOW)).toMatch(/\(50 USDC\)/);
  });

  it("allows a trade at or under the cap", () => {
    expect(ledgerCapIssue({ fromAsset: "SOL", amountIn: 0.001 }, caps, NOW)).toBeNull();
    expect(ledgerCapIssue({ fromAsset: "USDC", amountIn: 50 }, caps, NOW)).toBeNull();
  });

  it("flags a used-up daily limit only on the ledger's current day", () => {
    const used = { ...caps, tradesToday: 10 };
    expect(ledgerCapIssue({ fromAsset: "USDC", amountIn: 1 }, used, NOW)).toMatch(/10 agent trades/);
    expect(ledgerCapIssue({ fromAsset: "USDC", amountIn: 1 }, { ...used, day: TODAY - 1n }, NOW)).toBeNull();
  });

  it("doesn't apply without agent caps, or to other assets", () => {
    expect(ledgerCapIssue({ fromAsset: "SOL", amountIn: 5 }, null, NOW)).toBeNull();
    expect(ledgerCapIssue({ fromAsset: "SOL", amountIn: 5 }, { ...caps, maxInBase: 0n, maxInQuote: 0n, maxTradesPerDay: 0 }, NOW)).toBeNull();
    expect(ledgerCapIssue({ fromAsset: "NEAR", amountIn: 5 }, caps, NOW)).toBeNull();
  });
});
