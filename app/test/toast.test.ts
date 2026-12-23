// The alert stack and the second-stage watcher that turns "the agent will do it next run" into a
// toast once a poll shows it happened.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPollers, subscribePoll } from "@/lib/client/poll";
import { MAX_TOASTS, dismiss, push, resetToasts, subscribeToasts, toastSnapshot, update, watchUntil } from "@/lib/client/toast";

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  resetToasts();
  resetPollers();
  vi.useRealTimers();
});

describe("toast stack", () => {
  it("pushes, notifies and dismisses", () => {
    const l = vi.fn();
    subscribeToasts(l);
    const id = push({ tone: "good", title: "Agent paused" });
    expect(toastSnapshot()).toEqual([{ id, tone: "good", title: "Agent paused" }]);
    expect(l).toHaveBeenCalledTimes(1);
    dismiss(id);
    expect(toastSnapshot()).toEqual([]);
    expect(l).toHaveBeenCalledTimes(2);
  });

  it("auto-dismisses success after its TTL but keeps errors and pending until dismissed", () => {
    push({ tone: "good", title: "ok" });
    push({ tone: "bad", title: "nope" });
    push({ tone: "pending", title: "working" });
    vi.advanceTimersByTime(5_000);
    expect(toastSnapshot().map((t) => t.tone)).toEqual(["bad", "pending"]);
    vi.advanceTimersByTime(60_000);
    expect(toastSnapshot()).toHaveLength(2);
  });

  it("honours an explicit ttl", () => {
    push({ tone: "bad", title: "brief", ttlMs: 1_000 });
    vi.advanceTimersByTime(1_000);
    expect(toastSnapshot()).toEqual([]);
  });

  it("update turns pending into good and starts the good TTL", () => {
    const id = push({ tone: "pending", title: "Withdrawing" });
    vi.advanceTimersByTime(60_000);
    update(id, { tone: "good", title: "Withdrawal complete" });
    expect(toastSnapshot()[0]).toMatchObject({ id, tone: "good", title: "Withdrawal complete" });
    vi.advanceTimersByTime(5_000);
    expect(toastSnapshot()).toEqual([]);
  });

  it("update on a dismissed toast is a no-op", () => {
    const id = push({ tone: "pending", title: "x" });
    dismiss(id);
    update(id, { tone: "good", title: "y" });
    expect(toastSnapshot()).toEqual([]);
  });

  it("caps the stack, dropping the oldest finished toast before any pending one", () => {
    const pending = push({ tone: "pending", title: "p" });
    for (let i = 0; i < MAX_TOASTS; i++) push({ tone: "bad", title: `e${i}` });
    const ids = toastSnapshot().map((t) => t.id);
    expect(ids).toHaveLength(MAX_TOASTS);
    expect(ids).toContain(pending);
    expect(toastSnapshot().map((t) => t.title)).not.toContain("e0");
  });
});

describe("watchUntil", () => {
  /** A poller on `key` whose next answer the test sets. The component that "owned" it has unmounted. */
  function poll<T>(key: string, first: T) {
    let value = first;
    const load = vi.fn(async () => value);
    const off = subscribePoll(key, load, 5_000, () => {});
    return { load, set: (v: T) => (value = v), unmount: off };
  }

  it("shows a spinner, keeps polling after unmount, then turns good when the check passes", async () => {
    const p = poll("approvals:a", { status: "approved" });
    await flush();
    p.unmount(); // e.g. the user navigated away

    const settled = vi.fn();
    watchUntil<{ status: string }>({
      key: "approvals:a",
      id: "ap1",
      check: (d) => (d?.status === "executed" ? "ok" : d?.status === "failed" ? "fail" : null),
      pending: "Waiting for the agent",
      success: () => ({ title: "Trade executed" }),
      onSettled: settled,
    });
    expect(toastSnapshot()[0]).toMatchObject({ tone: "pending", title: "Waiting for the agent" });

    p.set({ status: "executed" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(toastSnapshot()[0]).toMatchObject({ tone: "good", title: "Trade executed" });
    expect(settled).toHaveBeenCalledWith("ok", { status: "executed" });

    // The watcher let go: with no subscribers left, the poller stops.
    const calls = p.load.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.load.mock.calls.length).toBe(calls);
  });

  it("turns bad on fail with the failure copy", async () => {
    const p = poll<{ withdrawal: { status: string } | null }>("withdraw:a", { withdrawal: { status: "pending" } });
    await flush();
    watchUntil<{ withdrawal: { status: string } | null }>({
      key: "withdraw:a",
      id: "w1",
      check: (d) => (d?.withdrawal === null ? "ok" : d?.withdrawal?.status === "failed" ? "fail" : null),
      pending: "Withdrawing",
      success: () => ({ title: "done" }),
      failure: () => ({ title: "Withdrawal failed", body: "no gas" }),
    });
    expect(toastSnapshot()[0]).toMatchObject({ tone: "pending" });
    p.set({ withdrawal: { status: "failed" } });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(toastSnapshot()[0]).toMatchObject({ tone: "bad", title: "Withdrawal failed", body: "no gas" });
  });

  it("settles at once when the data in hand already shows the outcome", async () => {
    poll("snapshot:a", { lastEvalAt: 10 });
    await flush();
    watchUntil<{ lastEvalAt: number }>({ key: "snapshot:a", id: "s", check: (d) => (d && d.lastEvalAt > 5 ? "ok" : null), pending: "…", success: () => ({ title: "Ran" }) });
    expect(toastSnapshot()[0]).toMatchObject({ tone: "good", title: "Ran" });
  });

  it("times out to a warn toast", async () => {
    poll("snapshot:a", { lastEvalAt: 0 });
    await flush();
    watchUntil({ key: "snapshot:a", id: "s", check: () => null, pending: "Waiting", success: () => ({ title: "x" }), timeoutMs: 60_000, timeoutMessage: "Still waiting" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(toastSnapshot()[0]).toMatchObject({ tone: "warn", title: "Still waiting" });
  });

  it("does not start the same wait twice", async () => {
    poll("approvals:a", { status: "approved" });
    await flush();
    const spec = { key: "approvals:a", id: "ap1", check: () => null, pending: "Waiting", success: () => ({ title: "x" }) };
    watchUntil(spec);
    watchUntil(spec);
    expect(toastSnapshot()).toHaveLength(1);
  });

  it("cancel removes the spinner and stops polling", async () => {
    const p = poll("approvals:a", { status: "approved" });
    await flush();
    p.unmount();
    const cancel = watchUntil({ key: "approvals:a", id: "ap1", check: () => null, pending: "Waiting", success: () => ({ title: "x" }) });
    cancel();
    expect(toastSnapshot()).toEqual([]);
    const calls = p.load.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.load.mock.calls.length).toBe(calls);
  });

  it("does nothing for a key no component has ever polled", () => {
    watchUntil({ key: "never:seen", id: "x", check: () => "ok", pending: "Waiting", success: () => ({ title: "x" }) });
    expect(toastSnapshot()).toEqual([]);
  });
});
