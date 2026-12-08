import { describe, expect, it } from "vitest";
import { type ExecutionReceipt, MEMORY_DIGEST_MAX_BYTES, MEMORY_LESSON_LIMIT, MemoryDigest, buildDigest, receiptTraded } from "../src";

const SID = "6f1c2b8e-1d1a-4c3e-9f00-000000000001";
const OTHER = "6f1c2b8e-1d1a-4c3e-9f00-000000000002";
let n = 0;

function receipt(p: Partial<ExecutionReceipt> & { trade?: [ExecutionReceipt["status"], "USDC" | "NEAR", "USDC" | "NEAR", number] }): ExecutionReceipt {
  const { trade, ...rest } = p;
  n++;
  return {
    v: 1,
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    strategyId: SID,
    at: n * 1000,
    status: trade?.[0] ?? "hold",
    decision: null,
    proposal: trade ? { fromAsset: trade[1], toAsset: trade[2], amountUsd: trade[3], amountIn: trade[3], source: "llm", reasoning: "" } : null,
    quote: null,
    guardrail: null,
    intentHash: null,
    signals: [],
    portfolioValueUsd: 100,
    note: null,
    attestation: { mode: "dev", measurementHash: "x", quoteHash: "x", llm: null },
    ...rest,
  };
}

const note = (text: string) => ({ action: "HOLD" as const, fromAsset: null, toAsset: null, amountUsd: null, confidence: 0, thesisConditionsMet: [], reasoning: "", memoryNote: text });

describe("buildDigest", () => {
  it("counts outcomes, trades per pair and the move to the next receipt", () => {
    const rs = [
      receipt({ trade: ["simulated", "NEAR", "USDC", 5], tradeRecorded: true, portfolioValueUsd: 100, stateSeq: 9, stateEpoch: "old" }), // before an edit
      receipt({ status: "hold", portfolioValueUsd: 110, stateSeq: 2, stateEpoch: "e" }),
      receipt({ trade: ["simulated", "USDC", "NEAR", 4], tradeRecorded: false, stateSeq: 3, stateEpoch: "e" }), // simulated only: not a trade
      receipt({ status: "blocked", guardrail: { ok: false, violations: [{ rule: "max_allocation", message: "" }], trade: null }, stateSeq: 4, stateEpoch: "e" }),
      receipt({ status: "blocked", guardrail: { ok: false, violations: [{ rule: "max_allocation", message: "" }], trade: null } }),
      receipt({ status: "rejected" }),
      receipt({ trade: ["submitted", "USDC", "NEAR", 3] }), // legacy receipt without the flag
      receipt({ status: "hold", strategyId: OTHER, stateSeq: 99, stateEpoch: "e" }),
    ];
    const d = buildDigest(SID, rs, 10_000);
    expect(d.receiptsSeen).toBe(7);
    expect(d.stateEpoch).toBe("e");
    expect(d.lastSeq).toBe(4);
    expect(d.lifetime).toEqual({ trades: 2, holds: 1, blocked: 2, rejected: 1, expired: 0, failed: 0, llmInvalid: 0 });
    expect(d.byPair).toEqual({
      "NEAR->USDC": { trades: 1, volumeUsd: 5, avgNextMovePct: 10, movesMeasured: 1 },
      "USDC->NEAR": { trades: 1, volumeUsd: 3, avgNextMovePct: null, movesMeasured: 0 },
    });
    expect(d.topBlockReasons).toEqual([{ reason: "max_allocation", count: 2 }]);
    expect(d.firstTradeAt).toBe(rs[0]!.at);
    expect(d.lastTradeAt).toBe(rs[6]!.at);
    expect(MemoryDigest.parse(d)).toEqual(d);
  });

  it("is deterministic regardless of receipt order", () => {
    const rs = [receipt({ trade: ["submitted", "NEAR", "USDC", 5] }), receipt({ status: "hold" }), receipt({ decision: note("a") })];
    expect(buildDigest(SID, [...rs].reverse(), 1)).toEqual(buildDigest(SID, rs, 1));
  });

  it("keeps the newest distinct lessons, capped", () => {
    const rs = Array.from({ length: 12 }, (_, i) => receipt({ decision: note(`lesson ${i % 10}`) }));
    rs.push(receipt({ decision: note("  LESSON   9 ") }));
    const d = buildDigest(SID, rs, 1);
    expect(d.lessons).toHaveLength(MEMORY_LESSON_LIMIT);
    expect(d.lessons[0]!.text).toBe("LESSON   9");
    expect(d.lessons.map((l) => l.text)).not.toContain("lesson 9");
  });

  it("stays under the size cap at its fullest", () => {
    const rs = Array.from({ length: 50 }, (_, i) => receipt({ decision: note(`${i}`.padEnd(280, "x")) }));
    const d = buildDigest(SID, rs, 1);
    expect(new TextEncoder().encode(JSON.stringify(d)).length).toBeLessThanOrEqual(MEMORY_DIGEST_MAX_BYTES);
  });

  it("treats only balance-moving receipts as trades", () => {
    expect(receiptTraded(receipt({ trade: ["simulated", "NEAR", "USDC", 1] }))).toBe(false);
    expect(receiptTraded(receipt({ trade: ["simulated", "NEAR", "USDC", 1], tradeRecorded: true }))).toBe(true);
    expect(receiptTraded(receipt({ trade: ["pending_approval", "NEAR", "USDC", 1] }))).toBe(false);
  });
});
