import { bookTotals } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { PERP_PARAMS as P, PERP_SYMBOLS } from "../lib/perps/markets";
import { MAX_POSITIONS } from "../lib/perps/view";
import { SAMPLE_BALANCE_USDC, type SampleState, addSample, closeSample, midsOf, onPrices, openSample, preview, seedSample } from "../lib/perps/sample";

const mids = midsOf([60, 48_000, 1_500]);
const at = (sol: number) => midsOf([sol, 48_000, 1_500]);
const seed = () => seedSample(mids, 0);
const order = { market: 0, isLong: true, collateral: 100_000_000n, leverageX100: 300n };
const solvent = (s: SampleState) => {
  const t = bookTotals(s.book, P);
  return s.reserves.quote >= t.collateral + t.lockedQuote && s.reserves.base >= t.lockedBase;
};

describe("sample perps", () => {
  it("lists markets in the order the program params use", () => {
    expect(P.markets.map((m) => m.symbol)).toEqual([...PERP_SYMBOLS]);
  });

  it("starts solvent, and every market takes both sides at 3x", () => {
    expect(solvent(seed())).toBe(true);
    for (const market of [0, 1, 2]) for (const isLong of [true, false]) expect(preview(seed(), { ...order, market, isLong }, mids).ok).toBe(true);
  });

  it("opens at the previewed numbers and takes collateral plus fee", () => {
    const p = preview(seed(), order, mids);
    const { state } = openSample(seed(), order, mids, 0);
    expect(state.positions[0]!.pos.size).toBe(p.size);
    expect(state.usdc).toBe(SAMPLE_BALANCE_USDC - order.collateral - p.fee);
  });

  it("pays a winning SOL long in SOL, and the history's net matches the balance change", () => {
    const opened = openSample(seed(), order, mids, 0).state;
    const { state } = closeSample(opened, opened.positions[0]!.id, at(66), 0);
    expect(state.sol).toBeGreaterThan(0n);
    const change = state.usdc - SAMPLE_BALANCE_USDC + (state.sol * at(66)[0]!) / 1_000_000_000n;
    expect(state.history[0]).toMatchObject({ kind: "closed", net: change });
    expect(change).toBeGreaterThan(0n);
    expect(solvent(state)).toBe(true);
  });

  it("liquidates below the previewed price, and not above it", () => {
    const liq = Number(preview(seed(), order, mids).liquidationPrice) / 1e6;
    const opened = openSample(seed(), order, mids, 0).state;
    expect(onPrices(opened, at(liq + 0.05), 0).positions).toHaveLength(1);
    const after = onPrices(opened, at(liq - 0.05), 0);
    expect(after.positions).toHaveLength(0);
    expect(after.history[0]!.kind).toBe("liquidated");
  });

  it("charges borrow over time", () => {
    const opened = openSample(seed(), order, mids, 0).state;
    expect(onPrices(opened, mids, 3_600_000).idx.base).toBeGreaterThan(0n);
  });

  it("refuses, and changes nothing: over 3x, over the balance, over the slots", () => {
    const s = seed();
    expect(openSample(s, { ...order, leverageX100: 310n }, mids, 0)).toEqual({ state: s, refusal: "leverage" });
    expect(openSample(s, { ...order, collateral: SAMPLE_BALANCE_USDC }, mids, 0)).toEqual({ state: s, refusal: "balance" });
    let full = s;
    for (let i = 0; i < MAX_POSITIONS; i++) full = openSample(full, order, mids, 0).state;
    expect(openSample(full, order, mids, 0)).toEqual({ state: full, refusal: "slots" });
    expect(addSample(full, full.positions[0]!.id, full.usdc + 1n, 0).refusal).toBe("balance");
  });

  it("added collateral moves the liquidation price away", () => {
    const opened = openSample(seed(), order, mids, 0).state;
    const { state } = addSample(opened, opened.positions[0]!.id, 50_000_000n, 0);
    const liq = Number(preview(seed(), order, mids).liquidationPrice) / 1e6;
    expect(onPrices(state, at(liq - 0.05), 0).positions).toHaveLength(1);
  });
});
