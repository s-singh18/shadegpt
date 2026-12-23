// The one action sequence every button uses: run, refresh what changed, then toast.
import { afterEach, describe, expect, it, vi } from "vitest";
import { isCancellation, performAction } from "@/lib/client/action";
import { pollState, resetPollers, subscribePoll } from "@/lib/client/poll";
import { resetToasts, toastSnapshot } from "@/lib/client/toast";

afterEach(() => {
  resetToasts();
  resetPollers();
});

describe("performAction", () => {
  it("reloads before the success toast, so the screen is fresh when the alert appears", async () => {
    let status = "active";
    const off = subscribePoll("strategies:a", async () => status, 60_000, () => {});
    await Promise.resolve();
    const seenAtToast: unknown[] = [];

    const r = await performAction(
      async () => {
        status = "paused";
        return "id1";
      },
      {
        reload: ["strategies:a"],
        success: () => {
          seenAtToast.push(pollState("strategies:a").data);
          return "Agent paused";
        },
      },
    );
    off();
    expect(r).toEqual({ ok: true, value: "id1" });
    expect(seenAtToast).toEqual(["paused"]);
    expect(toastSnapshot()).toMatchObject([{ tone: "good", title: "Agent paused" }]);
  });

  it("runs async reloads and `then` after the toast", async () => {
    const order: string[] = [];
    await performAction(async () => 1, {
      reload: [async () => order.push("reload")],
      success: () => (order.push("toast"), "ok"),
      then: () => order.push("then"),
    });
    expect(order).toEqual(["reload", "toast", "then"]);
  });

  it("a failing reload does not turn success into an error", async () => {
    const r = await performAction(async () => 1, { reload: [async () => Promise.reject(new Error("rpc down"))], success: "Done" });
    expect(r.ok).toBe(true);
    expect(toastSnapshot()).toMatchObject([{ tone: "good", title: "Done" }]);
  });

  it("an error becomes a bad toast and skips reload and then", async () => {
    const reload = vi.fn(async () => {});
    const then = vi.fn();
    const r = await performAction(async () => Promise.reject(new Error("409: already decided")), { reload: [reload], then, errorTitle: "Couldn't approve" });
    expect(r).toEqual({ ok: false, error: "409: already decided", cancelled: false });
    expect(reload).not.toHaveBeenCalled();
    expect(then).not.toHaveBeenCalled();
    expect(toastSnapshot()).toMatchObject([{ tone: "bad", title: "Couldn't approve", body: "409: already decided" }]);
  });

  it("a wallet rejection is a quiet warn, even with errorToast off", async () => {
    const r = await performAction(async () => Promise.reject(new Error("User rejected the request")), { errorToast: false });
    expect(r).toMatchObject({ ok: false, cancelled: true });
    expect(toastSnapshot()).toMatchObject([{ tone: "warn", title: "Cancelled" }]);
  });

  it("errorToast: false leaves the error to the caller's inline note", async () => {
    const r = await performAction(async () => Promise.reject(new Error("bad brief")), { errorToast: false, pending: "Sealing" });
    expect(r.ok).toBe(false);
    expect(toastSnapshot()).toEqual([]);
  });

  it("a pending toast morphs into the result instead of stacking a second one", async () => {
    let seenPending = false;
    await performAction(
      async () => {
        seenPending = toastSnapshot()[0]?.tone === "pending";
      },
      { pending: "Activating", success: "Activated" },
    );
    expect(seenPending).toBe(true);
    expect(toastSnapshot()).toMatchObject([{ tone: "good", title: "Activated" }]);
  });

  it("no success title means no toast", async () => {
    await performAction(async () => 1, { success: () => null });
    expect(toastSnapshot()).toEqual([]);
  });
});

describe("isCancellation", () => {
  it.each(["User rejected the request.", "Wallet connection cancelled.", "Transaction canceled", "User denied message signature"])("treats %s as a cancellation", (m) => {
    expect(isCancellation(m)).toBe(true);
  });
  it("does not swallow real errors", () => {
    expect(isCancellation("409: proposal no longer pending")).toBe(false);
  });
});
