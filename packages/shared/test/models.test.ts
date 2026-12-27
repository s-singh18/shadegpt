import { describe, expect, it } from "vitest";
import { MODEL_CATALOG, ModelId, StrategyPayload, defaultLevers, modelInfo, modelViolations } from "../src";

describe("model catalog", () => {
  it("ids are valid and unique", () => {
    for (const m of MODEL_CATALOG) expect(ModelId.safeParse(m.id).success, m.id).toBe(true);
    expect(new Set(MODEL_CATALOG.map((m) => m.id)).size).toBe(MODEL_CATALOG.length);
  });

  it("only TEE-hosted models run real strategies", () => {
    for (const m of MODEL_CATALOG) expect(m.devOnly, m.id).toBe(m.privacy === "none");
    // Local models never get a TEE: the agent only reaches them over loopback.
    for (const m of MODEL_CATALOG.filter((x) => x.host === "local")) expect(m.devOnly, m.id).toBe(true);
  });

  it("fine-tunes name their base and adapter", () => {
    for (const m of MODEL_CATALOG.filter((x) => x.kind === "finetune")) {
      expect(m.adapter, m.id).toBeTruthy();
      expect(MODEL_CATALOG.some((b) => b.kind === "base" && b.baseModel === m.baseModel), m.id).toBe(true);
    }
  });

  it("modelViolations refuses unknown ids, and dev-only ones in production", () => {
    expect(modelViolations(undefined, { production: true })).toEqual([]);
    expect(modelViolations("nearai-glm-5.3-flash", { production: true })).toEqual([]);
    expect(modelViolations("gpt-9", { production: false })).toEqual(['Unknown model "gpt-9"']);
    expect(modelViolations("local-qwen3-4b-v6-1000", { production: false })).toEqual([]);
    expect(modelViolations("local-qwen3-4b-v6-1000", { production: true })[0]).toMatch(/dev-only/);
    expect(modelInfo("phala-qwen4-35b-a3b")?.privacy).toBe("gateway-tee");
  });
});

describe("StrategyPayload.model", () => {
  const base = {
    v: 1 as const,
    strategyId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    accountId: "alice.near",
    name: "Fear buyer",
    thesis: "Buy SOL when Fear & Greed is below 25.",
    levers: defaultLevers(),
    receiptPubKey: `${"A".repeat(43)}=`,
    createdAt: 1,
  };

  it("is optional, so strategies sealed before it still open", () => {
    expect(StrategyPayload.parse(base).model).toBeUndefined();
  });

  it("round-trips a catalog id, and opens an id the catalog later dropped", () => {
    expect(StrategyPayload.parse({ ...base, model: "local-qwen3-4b-v6-1000" }).model).toBe("local-qwen3-4b-v6-1000");
    expect(StrategyPayload.parse({ ...base, model: "retired-model" }).model).toBe("retired-model");
  });

  it("rejects a malformed id", () => {
    expect(StrategyPayload.safeParse({ ...base, model: "Not A Model!" }).success).toBe(false);
  });
});
