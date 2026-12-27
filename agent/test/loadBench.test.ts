import { describe, expect, it } from "vitest";
import { BENCH_ACCOUNTS_PER_CALL, runLoadBench } from "../bench/loadBench";

const base = { intervalMin: 3, tickSeconds: 60, llmMs: 6000, rpcMs: 150, signalsMs: 100, execMs: 800, swapRate: 0, scale: 0 } as const;

describe("agent load benchmark", () => {
  it("ramps strategies in and measures steady-state ticks through the real tick()", async () => {
    const r = await runLoadBench({ ...base, strategies: 30, mode: "worst" });
    expect(r.ticks).toHaveLength(6); // 3 ramp + 3 measured
    expect(r.ticks.slice(0, 3).map((t) => t.strategies)).toEqual([10, 20, 30]);
    // Every account's balance is read every tick, batched (one account per strategy here).
    for (const t of r.ticks) expect(t.calls.balances).toBe(Math.ceil(t.strategies / BENCH_ACCOUNTS_PER_CALL));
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

  it("batched balance reads and delta work fetches, against the loop before them (--legacy)", async () => {
    const o = { ...base, strategies: 60, mode: "worst" as const };
    const [now, legacy] = await Promise.all([runLoadBench(o), runLoadBench({ ...o, legacy: true })]);
    expect(legacy.measured.avgBalanceReads).toBe(60);
    expect(now.measured.avgBalanceReads).toBe(3);
    // A 3-minute interval: about a third of strategies change each tick; the rest go as references.
    expect(now.measured.avgWorkKb).toBeLessThan(legacy.measured.avgWorkKb * 0.6);
    // The same decisions either way.
    expect(now.ticks.map((t) => t.evaluated)).toEqual(legacy.ticks.map((t) => t.evaluated));
  });

  it("swaps go through quote and execution", async () => {
    const r = await runLoadBench({ ...base, strategies: 10, mode: "worst", swapRate: 1 });
    const total = r.ticks.reduce((s, t) => s + t.calls.executions, 0);
    expect(total).toBeGreaterThan(0);
  });
});
