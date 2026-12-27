import { describe, expect, it } from "vitest";
import { agentWalletsOf } from "../components/account/AgentWallets";
import type { Snapshot } from "../components/account/Holdings";

const snap = (strategies: unknown[], error?: string) => ({ strategies, error }) as unknown as Snapshot;
const perpSummary = { equityUsd: 31 };

describe("agentWalletsOf", () => {
  it("lists a perp and an lp wallet, marking mock and paper venues as sample", () => {
    const w = agentWalletsOf(
      snap([
        { id: "a", perp: { wallet: "W1", venue: "jupiter", summary: perpSummary } },
        { id: "b", perp: { wallet: "W2", venue: "mock", summary: perpSummary } },
        { id: "c", lp: { wallet: "W3", venue: "paper", summary: {} } },
        { id: "d", lp: { wallet: "W4", venue: "orca", summary: {} } },
        { id: "e" },
      ]),
    );
    expect(w.map((x) => [x.address, x.sample])).toEqual([["W1", false], ["W2", true], ["W3", true], ["W4", false]]);
  });

  it("is empty without a snapshot or on an error snapshot", () => {
    expect(agentWalletsOf(null)).toEqual([]);
    expect(agentWalletsOf(snap([{ id: "a", perp: { wallet: "W", venue: "jupiter", summary: perpSummary } }], "balances_unavailable"))).toEqual([]);
  });
});
