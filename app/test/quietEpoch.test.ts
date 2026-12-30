import { describe, expect, it } from "vitest";
import { noteOrderSent, otherOrders, othersInEpoch, quietEpochText } from "../lib/client/quietEpoch";

describe("quiet-epoch note", () => {
  const s = { epoch: 7n, ordersInEpoch: 0 };

  it("counts every order as someone else's until one is yours", () => {
    expect(otherOrders(s, null, 0)).toBe(0);
    expect(otherOrders({ ...s, ordersInEpoch: 2 }, null, 0)).toBe(2);
    // A ledger last ordered in an earlier epoch (it settles in `epoch`, not `epoch + 1`).
    expect(otherOrders({ ...s, ordersInEpoch: 2 }, 7n, 0)).toBe(2);
  });

  it("takes yours out, from the ledger after a reload or this tab's count", () => {
    // The ledger's last order settles in epoch 8, so it is in the open epoch 7.
    expect(otherOrders({ ...s, ordersInEpoch: 1 }, 8n, 0)).toBe(0);
    expect(otherOrders({ ...s, ordersInEpoch: 2 }, 8n, 0)).toBe(1);
    // This tab sent two; the ledger only says "at least one".
    expect(otherOrders({ ...s, ordersInEpoch: 2 }, 8n, 2)).toBe(0);
    expect(otherOrders({ ...s, ordersInEpoch: 3 }, 8n, 2)).toBe(1);
    // Never below zero (an order counted here that never landed).
    expect(otherOrders({ ...s, ordersInEpoch: 1 }, null, 3)).toBe(0);
  });

  it("keeps this tab's count per pool and epoch", () => {
    noteOrderSent("A", 7n);
    noteOrderSent("A", 7n);
    expect(othersInEpoch("A", { epoch: 7n, ordersInEpoch: 3 }, null)).toBe(1);
    expect(othersInEpoch("B", { epoch: 7n, ordersInEpoch: 3 }, null)).toBe(3);
    // A new epoch starts the count again.
    expect(othersInEpoch("A", { epoch: 8n, ordersInEpoch: 1 }, null)).toBe(1);
    noteOrderSent("A", 8n);
    expect(othersInEpoch("A", { epoch: 8n, ordersInEpoch: 1 }, null)).toBe(0);
  });

  it("says what shows for each kind of order", () => {
    expect(quietEpochText("swap")).toMatch(/size and direction/);
    expect(quietEpochText("lp")).toMatch(/reserves change/);
  });
});
