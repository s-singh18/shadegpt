// A NEAR AI SDK call that never settles must not hold the tick loop (2026-12-29: an attestation
// fetch with no abort signal hung with its socket open).
import { describe, expect, it, vi } from "vitest";
import { withDeadline } from "../src/llm/nearai";

describe("withDeadline", () => {
  it("rejects a call that never settles, naming it", async () => {
    vi.useFakeTimers();
    try {
      const hung = new Promise<never>(() => {});
      const p = withDeadline(hung, 20_000, "NEAR AI attestation");
      const check = expect(p).rejects.toThrow("NEAR AI attestation timed out after 20 s");
      await vi.advanceTimersByTimeAsync(20_000);
      await check;
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes a result or an error through untouched, and leaves no timer behind", async () => {
    await expect(withDeadline(Promise.resolve(7), 1_000, "x")).resolves.toBe(7);
    await expect(withDeadline(Promise.reject(new Error("boom")), 1_000, "x")).rejects.toThrow("boom");
    vi.useFakeTimers();
    try {
      await withDeadline(Promise.resolve(1), 1_000, "x");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
