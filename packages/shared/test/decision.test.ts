import { describe, expect, it } from "vitest";
import { parseDecision } from "../src";

const good = { action: "SWAP", fromAsset: "USDC", toAsset: "SOL", amountUsd: 100, confidence: 0.7, thesisConditionsMet: ["dip"], reasoning: "r" };

describe("parseDecision", () => {
  it("accepts bare, fenced and prose-wrapped JSON", () => {
    expect(parseDecision(JSON.stringify(good))?.action).toBe("SWAP");
    expect(parseDecision("```json\n" + JSON.stringify(good) + "\n```")?.toAsset).toBe("SOL");
    expect(parseDecision("Sure! " + JSON.stringify(good) + " Hope that helps")?.amountUsd).toBe(100);
  });

  it("returns null for anything else, so the agent holds", () => {
    expect(parseDecision("buy SOL now")).toBeNull();
    expect(parseDecision(JSON.stringify({ ...good, toAsset: "DOGE" }))).toBeNull();
    expect(parseDecision(JSON.stringify({ ...good, amountUsd: null }))).toBeNull(); // SWAP needs an amount
    expect(parseDecision(JSON.stringify({ ...good, amountUsd: -5 }))).toBeNull();
  });
});
