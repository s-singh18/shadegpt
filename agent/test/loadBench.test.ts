import { describe, expect, it } from "vitest";
import { runLoadBench } from "../bench/loadBench";

const base = { intervalMin: 3, tickSeconds: 60, llmMs: 6000, rpcMs: 150, signalsMs: 100, execMs: 800, swapRate: 0, scale: 0 } as const;

describe("agent load benchmark", () => {
  it("ramps strategies in and measures steady-state ticks through the real tick()", async () => {
    const r = await runLoadBench({ ...base, strategies: 30, mode: "worst" });
    expect(r.ticks).toHaveLength(6); // 3 ramp + 3 measured
    expect(r.ticks.slice(0, 3).map((t) => t.strategies)).toEqual([10, 20, 30]);
    // Every strategy reads its balance every tick.
    for (const t of r.ticks) expect(t.calls.balances).toBe(t.strategies);
    // worst: every evaluation calls the model; a 3-minute interval spreads 30 over 3 ticks.
    const measured = r.ticks.filter((t) => t.phase === "measure");
    expect(measured.reduce((s, t) => s + t.calls.llm, 0)).toBe(30);
    expect(measured.every((t) => t.skipped === 0)).toBe(true);
    expect(r.measured.avgWorkKb).toBeGreaterThan(0);
  });

  it("calm: the loop's own backoff and pre-check cut model calls", async () => {
    const worst = await runLoadBench({ ...base, strategies: 12, mode: "worst", measureTicks: 30 });
    const calm = await runLoadBench({ ...base, strategies: 12, mode: "calm", measureTicks: 30 });
    expect(calm.measured.avgLlmCalls).toBeLessThan(worst.measured.avgLlmCalls);
  });

  it("projects scaled sleeps back to production time", async () => {
    // One strategy, one measured tick, 1-minute interval: one model call and a few reads.
    const r = await runLoadBench({ ...base, intervalMin: 1, strategies: 1, mode: "worst", measureTicks: 1, scale: 0.01 });
    const t = r.ticks.at(-1)!;
    expect(t.calls.llm).toBe(1);
    // ≥ 0.7 × 6000 (jitter floor) + prices + balance + signals.
    expect(t.projectedMs).toBeGreaterThan(4200);
    expect(t.projectedMs).toBeLessThan(15_000);
  });

  it("swaps go through quote and execution", async () => {
    const r = await runLoadBench({ ...base, strategies: 10, mode: "worst", swapRate: 1 });
    const total = r.ticks.reduce((s, t) => s + t.calls.executions, 0);
    expect(total).toBeGreaterThan(0);
  });
});
