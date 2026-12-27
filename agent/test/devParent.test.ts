import { afterEach, describe, expect, it, vi } from "vitest";
import { pidAlive, watchDevParent } from "../src/devParent";

afterEach(() => vi.useRealTimers());

describe("watchDevParent: the agent stops when the pnpm dev runner is gone", () => {
  it("is off without SHADE_DEV_PARENT_PID (production, containers)", () => {
    vi.useFakeTimers();
    const onGone = vi.fn();
    watchDevParent(() => {}, onGone, { env: {}, alive: () => false });
    vi.advanceTimersByTime(10_000);
    expect(onGone).not.toHaveBeenCalled();
  });

  it("calls onGone once, after the runner's pid disappears", () => {
    vi.useFakeTimers();
    let up = true;
    const onGone = vi.fn();
    const logs: string[] = [];
    watchDevParent((m) => logs.push(m), onGone, { env: { SHADE_DEV_PARENT_PID: "4242" }, intervalMs: 1000, alive: () => up });
    vi.advanceTimersByTime(3000);
    expect(onGone).not.toHaveBeenCalled();
    up = false;
    vi.advanceTimersByTime(5000);
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(logs[0]).toMatch(/pid 4242/);
  });

  it("pidAlive sees this process, and not a pid that cannot exist", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(2 ** 22 + 12345)).toBe(false);
  });
});
