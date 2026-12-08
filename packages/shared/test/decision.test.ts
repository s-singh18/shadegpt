import { describe, expect, it } from "vitest";
import { AgentDecision, parseDecision } from "../src";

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

  it("rejects any field outside the schema, so the model cannot ask to terminate or forget", () => {
    expect(parseDecision(JSON.stringify({ ...good, terminate: true }))).toBeNull();
    expect(parseDecision(JSON.stringify({ ...good, forget: true }))).toBeNull();
    expect(parseDecision(JSON.stringify({ ...good, suggestPause: { reason: "done", terminate: true } }))).toBeNull();
  });

  it("carries a pause suggestion, and receipts without one still open", () => {
    const hold = { ...good, action: "HOLD", fromAsset: null, toAsset: null, amountUsd: null };
    expect(parseDecision(JSON.stringify({ ...hold, suggestPause: { reason: "thesis finished" } }))?.suggestPause?.reason).toBe("thesis finished");
    expect(parseDecision(JSON.stringify({ ...hold, suggestPause: null }))?.suggestPause).toBeNull();
    expect(AgentDecision.safeParse(good).success).toBe(true); // a receipt sealed before the field existed
  });
});
