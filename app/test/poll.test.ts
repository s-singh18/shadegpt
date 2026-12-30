// The shared poller behind the account and agent screens: one timer and one request per resource,
// however many components read it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY, keepPolling, pollState, reloadPoll, reloadUntil, resetPollers, subscribePoll } from "@/lib/client/poll";

/** A loader that counts its calls and resolves with whatever the test queues. */
function loader<T>() {
  let next: () => T | Promise<T> = () => {
    throw new Error("no answer queued");
  };
  const fn = vi.fn(async () => next());
  return { fn, answer: (f: () => T | Promise<T>) => (next = f) };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("shared poller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    resetPollers();
    vi.useRealTimers();
  });

  it("tells an answer of null from no answer yet", async () => {
    const l = loader<null>();
    l.answer(() => null);
    const off = subscribePoll("none", l.fn, 1000, () => {});
    expect(pollState("none")).toBe(EMPTY);
    await flush();
    expect(pollState("none")).not.toBe(EMPTY);
    expect(pollState("none")).toEqual({ data: null, error: null });
    off();
  });

  it("runs one request per tick however many subscribers share the key", async () => {
    const l = loader<number>();
    l.answer(() => 1);
    const listeners = [vi.fn(), vi.fn(), vi.fn()];
    const offs = listeners.map((cb) => subscribePoll("receipts:a", l.fn, 10_000, cb));
    await flush();
    expect(l.fn).toHaveBeenCalledTimes(1); // the first subscriber fetches at once

    await vi.advanceTimersByTimeAsync(10_000);
    expect(l.fn).toHaveBeenCalledTimes(2); // one tick, not three
    expect(listeners[0]).toHaveBeenCalled();
    expect(listeners[2]).toHaveBeenCalled();
    offs.forEach((off) => off());
  });

  it("stops the timer when the last subscriber leaves, and keeps the data for the next reader", async () => {
    const l = loader<number>();
    l.answer(() => 7);
    const a = subscribePoll("snapshot:a", l.fn, 1_000, () => {});
    const b = subscribePoll("snapshot:a", l.fn, 1_000, () => {});
    await flush();
    a();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(l.fn).toHaveBeenCalledTimes(2); // still polling: b is subscribed

    b();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(l.fn).toHaveBeenCalledTimes(2); // nobody subscribed, so no more requests
    expect(pollState<number>("snapshot:a").data).toBe(7);
  });

  it("skips a tick while the previous fetch is still in flight", async () => {
    let finish!: () => void;
    const l = loader<number>();
    l.answer(() => new Promise<number>((resolve) => (finish = () => resolve(1))));
    const off = subscribePoll("approvals:a", l.fn, 1_000, () => {});
    await vi.advanceTimersByTimeAsync(3_000); // three ticks while the first one hangs
    expect(l.fn).toHaveBeenCalledTimes(1);
    finish();
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(l.fn).toHaveBeenCalledTimes(2);
    off();
  });

  it("keeps the old data and reports the error when a fetch fails", async () => {
    const l = loader<string>();
    l.answer(() => "ok");
    const off = subscribePoll("receipts:e", l.fn, 1_000, () => {});
    await flush();
    l.answer(() => {
      throw new Error("offline");
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollState<string>("receipts:e")).toEqual({ data: "ok", error: "offline" });
    off();
  });

  it("returns the same state object when the result has not changed", async () => {
    const l = loader<{ n: number }[]>();
    l.answer(() => [{ n: 1 }]);
    const off = subscribePoll("receipts:s", l.fn, 1_000, () => {});
    await flush();
    const before = pollState("receipts:s");
    await vi.advanceTimersByTimeAsync(1_000); // same content, new array
    expect(pollState("receipts:s")).toBe(before);
    l.answer(() => [{ n: 2 }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollState("receipts:s")).not.toBe(before);
    off();
  });

  it("reloadPoll always fetches after an in-flight poll, so the caller sees its own write", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const l = loader<string>();
    l.answer(() => {
      calls.push("fetch");
      return calls.length === 1 ? new Promise<string>((r) => (release = () => r("before-forget"))) : "after-forget";
    });
    const off = subscribePoll("receipts:r", l.fn, 60_000, () => {});
    const done = reloadPoll("receipts:r");
    release();
    await done;
    expect(calls).toEqual(["fetch", "fetch"]);
    expect(pollState("receipts:r").data).toBe("after-forget");
    off();
  });

  it("keeps polling on its timer after a reloadPoll (an action's reload must not stop the poll)", async () => {
    const l = loader<string>();
    let status = "approved";
    l.answer(() => status);
    const off = subscribePoll("approvals:x", l.fn, 5_000, () => {});
    await flush();
    await reloadPoll("approvals:x"); // what useAction's `reload` does after Approve
    await flush();
    const calls = l.fn.mock.calls.length;
    status = "executed"; // the agent ran
    await vi.advanceTimersByTimeAsync(5_000);
    expect(l.fn.mock.calls.length).toBe(calls + 1);
    expect(pollState("approvals:x").data).toBe("executed");
    off();
  });

  it("reloadUntil re-reads until the condition holds (a chain read lagging finality)", async () => {
    const l = loader<number>();
    let balance = 1;
    l.answer(() => balance);
    const off = subscribePoll("setup:a", l.fn, 60_000, () => {});
    await flush();
    const done = reloadUntil<number>("setup:a", (b) => b === 3, { tries: 5, delayMs: 1_000 });
    await flush();
    balance = 2;
    await vi.advanceTimersByTimeAsync(1_000);
    balance = 3;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(done).resolves.toBe(true);
    expect(pollState("setup:a").data).toBe(3);
    off();
  });

  it("reloadUntil gives up after its tries and says so", async () => {
    const l = loader<number>();
    l.answer(() => 1);
    const off = subscribePoll("setup:a", l.fn, 60_000, () => {});
    await flush();
    const done = reloadUntil<number>("setup:a", (b) => b === 2, { tries: 3, delayMs: 1_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(done).resolves.toBe(false);
    expect(l.fn).toHaveBeenCalledTimes(4); // the first subscribe + 3 tries
    off();
  });

  it("keepPolling revives a stopped key with its own loader, and returns null for an unknown key", async () => {
    const l = loader<number>();
    l.answer(() => 1);
    const off = subscribePoll("approvals:a", l.fn, 5_000, () => {});
    await flush();
    off();
    const watcher = vi.fn();
    const stop = keepPolling("approvals:a", watcher);
    expect(stop).not.toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(l.fn.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(watcher).toHaveBeenCalled();
    stop!();
    expect(keepPolling("never:seen", () => {})).toBeNull();
  });
});
