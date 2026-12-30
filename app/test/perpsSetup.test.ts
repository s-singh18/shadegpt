import { DEVNET_PERP_PARAMS } from "@shade/shared/perps";
import { PERP_FEED_IDS, type PoolState } from "@shade/shared/shadePool";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETUP, readSetup, setupBlock, setupWarnings } from "../lib/perps/setup";

const state = {
  exitMode: false, flowSeeded: true, ordersInEpoch: 0, swapsPending: 0, settleSince: 0n, closing: false, expectedFeedId: PERP_FEED_IDS[0], maxPriceAgeSecs: 15n,
  price: 60_000_000n, baseScale: 1_000_000_000n, totalShares: 100n, protocolShares: 100n, stallSlots: 216_000n,
} as PoolState;
const reserves = { base: 200_000_000_000n, quote: 12_000_000_000n };
const at = { state, reserves, perpDefsReady: true };
const form = { ...DEFAULT_SETUP, keeper: " 2H89jijHWbib5JkzX5xznfwqJDKcPXj2ssyip3uyWaB4 ", keeperX25519: "AB".repeat(32) };
const read = (f = form) => readSetup(f, state);

describe("turning perps on", () => {
  it("is refused while it could leave the pool stuck, or the program would refuse it", () => {
    expect(setupBlock(at)).toBeNull();
    expect(setupBlock({ ...at, perpDefsReady: false })).toContain("circuits");
    for (const [k, v, want] of [["exitMode", true, "exit mode"], ["flowSeeded", false, "first epoch"], ["ordersInEpoch", 1, "between epochs"], ["swapsPending", 1, "between epochs"], ["settleSince", 5n, "between epochs"], ["closing", true, "between epochs"]] as const)
      expect(setupBlock({ ...at, state: { ...state, [k]: v } })).toContain(want);
  });
  it("sends the devnet settings with the pool's own feed and age limit by default", () => {
    const r = read();
    if ("error" in r) throw new Error(r.error);
    expect(r.setup).toMatchObject({ params: DEVNET_PERP_PARAMS, feedIds: [...PERP_FEED_IDS], maxPriceAgeSecs: 15n, keeper: form.keeper.trim() });
    expect(Array.from(r.setup.keeperX25519)).toEqual(Array(32).fill(0xab));
  });
  it("refuses bad keys and limits instead of adjusting them", () => {
    const err = (f: Partial<typeof form>) => (read({ ...form, ...f }) as { error?: string }).error;
    expect(err({ keeper: "nope" })).toContain("address");
    expect(err({ keeper: "11111111111111111111111111111111" })).toContain("address");
    expect(err({ keeperX25519: "ab" })).toContain("64 hex");
    expect(err({ keeperX25519: "0".repeat(64) })).toContain("64 hex");
    for (const minValue of ["", "-5", "1e3", "0x10", "$30"]) expect(err({ minValue })).toContain("dollar");
    expect(err({ minValue: "0" })).toContain("smallest position");
    expect(err({ minValue: "29" })).toContain("more than 100");
    expect(err({ minValue: "5", caps: ["150", "150", "200"] })).toBeUndefined();
    expect(err({ caps: ["1000", "0", "1000"] })).toBeUndefined();
  });
  it("warns about a pool too small to trade on, other LPs, and a raised stall limit", () => {
    expect(setupWarnings(at, DEVNET_PERP_PARAMS)).toEqual([]);
    // The devnet pool on 2026-12-29: 0.648 SOL and 21.5 USDC.
    const w = setupWarnings({ ...at, reserves: { base: 648_000_000n, quote: 21_500_000n }, state: { ...state, protocolShares: 99n, stallSlots: 40n } }, DEVNET_PERP_PARAMS);
    expect(w).toHaveLength(3);
    expect(w[0]).toContain("shorts and BTC or ETH longs (room for $17)");
    expect(w[0]).not.toContain("SOL longs (");
    expect(w[1]).toContain("a day");
    expect(w[2]).toContain("Today that takes about 16 seconds. Turning perps on makes it a day");
    expect(setupWarnings({ ...at, state: { ...state, stallSlots: 300n } }, DEVNET_PERP_PARAMS)[0]).toContain("about 2 minutes");
  });
});
