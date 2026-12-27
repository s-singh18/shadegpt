// The Meteora adapter's mapping onto LpVenue, with the SDK faked (no network). The transactions
// themselves were checked by simulating on mainnet (docs/lp-agent-local-run.md, Meteora).
import { LP_POOLS, type LpPool, type MeteoraLpPool, dlmmBinPrice, positionValue } from "@shade/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const METEORA = LP_POOLS.find((p) => p.venue === "meteora") as MeteoraLpPool;
const ORCA = LP_POOLS[0]!;
const ACTIVE = -2900; // bin step 10: about $55 per SOL

const sdk = vi.hoisted(() => ({
  pair: null as null | Record<string, unknown>,
  calls: [] as string[],
}));

vi.mock("@meteora-ag/dlmm", () => ({
  StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
  default: { create: vi.fn(async () => sdk.pair) },
}));

function fakePair(over: Record<string, unknown> = {}) {
  return {
    pubkey: METEORA.address,
    lbPair: { tokenXMint: METEORA.mintA, tokenYMint: METEORA.mintB, binStep: METEORA.binStep, activeId: ACTIVE },
    refetchStates: vi.fn(async () => sdk.calls.push("refetch")),
    getActiveBin: async () => ({ binId: ACTIVE, xAmount: 2_000_000_000n, yAmount: 100_000_000n }),
    getFeeInfo: () => ({ baseFeeRatePercentage: { toNumber: () => 0.1 }, protocolFeePercentage: { toNumber: () => 5 } }),
    getPositionsByUserAndLbPair: async () => ({
      userPositions: [
        {
          publicKey: "PosAccount1111111111111111111111111111111111",
          positionData: { lowerBinId: ACTIVE - 20, upperBinId: ACTIVE + 19, totalXAmount: "250000000", totalYAmount: "14000000", feeX: 1_000_000n, feeY: 50_000n },
        },
      ],
    }),
    quoteCreatePosition: vi.fn(async () => ({ binArrayCost: 0.05214112, bitmapExtensionCost: 0, positionCost: 0.0419, positionReallocCost: 0, binArraysCount: 1, positionCount: 1, transactionCount: 1 })),
    initializePositionAndAddLiquidityByStrategy: vi.fn(async () => ({ instructions: [] })),
    ...over,
  };
}

const { MeteoraLpVenue, openUnits } = await import("../src/adapters/meteora");
const { MainnetLpVenue } = await import("../src/adapters/lpVenue");

const chain = { rpcUrl: "http://127.0.0.1:1", executionEnabled: false, simulateAs: null, priorityFeeMicroLamports: 0 };
const OWNER = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";

beforeEach(() => {
  sdk.pair = fakePair();
  sdk.calls = [];
});

describe("MeteoraLpVenue", () => {
  it("reads the active bin's price, the base fee and the protocol cut", async () => {
    const v = new MeteoraLpVenue(chain);
    const p = await v.pool(METEORA);
    expect(p.price).toBeCloseTo(dlmmBinPrice(METEORA, ACTIVE), 12);
    expect(p.price).toBeGreaterThan(50);
    expect(p.price).toBeLessThan(60);
    expect(p.feeRate).toBeCloseTo(0.001, 12);
    expect(p.protocolFeeRate).toBeCloseTo(0.05, 12);
    expect(p.activeLiquidity).toBeGreaterThan(0);
  });

  it("maps a position: its bins' outer edges, raw amounts, fees, and an L that holds the same value", async () => {
    const v = new MeteoraLpVenue(chain);
    const P = dlmmBinPrice(METEORA, ACTIVE);
    const pos = (await v.position(OWNER, METEORA, P))!;
    expect(pos.mint).toBe("PosAccount1111111111111111111111111111111111");
    expect(pos.lowerPrice).toBeCloseTo(dlmmBinPrice(METEORA, ACTIVE - 20), 12);
    expect(pos.upperPrice).toBeCloseTo(dlmmBinPrice(METEORA, ACTIVE + 20), 12);
    expect(pos.amountA).toBeCloseTo(0.25, 12);
    expect(pos.amountB).toBeCloseTo(14, 12);
    expect(pos.feesA).toBeCloseTo(0.001, 12);
    expect(pos.feesB).toBeCloseTo(0.05, 12);
    // The evaluation values a position as positionValue(L, P, lower, upper): it must equal what the bins hold.
    expect(positionValue(pos.liquidity, P, pos.lowerPrice, pos.upperPrice)).toBeCloseTo(0.25 * P + 14, 9);
  });

  it("quotes only the never-refunded rent: bin arrays and the bitmap extension, not the position", async () => {
    const v = new MeteoraLpVenue(chain);
    const P = dlmmBinPrice(METEORA, ACTIVE);
    expect(await v.quoteOpenRent(OWNER, METEORA, P / 1.03, P * 1.03, { a: 0.4, b: 25 })).toBeCloseTo(0.05214112, 9);
  });

  it("refuses an open wider than one position before building anything", async () => {
    const v = new MeteoraLpVenue(chain);
    const P = dlmmBinPrice(METEORA, ACTIVE);
    const r = await v.open({ secretKey: new Uint8Array(64), publicKey: OWNER }, METEORA, P / 1.05, P * 1.05, { a: 0.4, b: 25 }, 50);
    expect(r.status).toBe("failed");
    expect(r.note).toMatch(/bins; a position holds at most 70/);
    expect((sdk.pair as ReturnType<typeof fakePair>).initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
  });

  it("refuses a pair whose mints or bin step don't match the listed pool", async () => {
    sdk.pair = fakePair({ lbPair: { tokenXMint: METEORA.mintB, tokenYMint: METEORA.mintA, binStep: METEORA.binStep, activeId: ACTIVE } });
    await expect(new MeteoraLpVenue(chain).pool(METEORA)).rejects.toThrow(/not SOL\/USDC Meteora/);
  });

  it("refuses an Orca pool, and caches the pair between reads", async () => {
    const v = new MeteoraLpVenue(chain, { cacheMs: 10_000, now: () => 1_000 });
    await expect(v.pool(ORCA)).rejects.toThrow(/not a Meteora one/);
    await v.pool(METEORA);
    await v.pool(METEORA);
    expect(sdk.calls).toEqual([]); // the second read came from the cache, no refetch
  });

  it("sizes compute for an open from its bin count, inside the transaction limit", () => {
    expect(openUnits(69)).toBeGreaterThan(545_000); // measured on mainnet
    expect(openUnits(1_000)).toBe(1_400_000);
  });
});

describe("MainnetLpVenue", () => {
  it("sends each pool to its own venue", async () => {
    const seen: string[] = [];
    const fake = (name: string) =>
      new Proxy({}, { get: (_t, k) => (k === "kind" ? name : async (...args: unknown[]) => (seen.push(`${name}.${String(k)}:${(args[0] as LpPool)?.name ?? args[0]}`), null)) });
    const v = new MainnetLpVenue({ orca: fake("orca") as never, meteora: fake("meteora") as never });
    await v.pool(ORCA);
    await v.pool(METEORA);
    await v.signatureStatus("sig");
    expect(v.kind).toBe("mainnet");
    expect(seen).toEqual([`orca.pool:${ORCA.name}`, `meteora.pool:${METEORA.name}`, "orca.signatureStatus:sig"]);
  });
});
