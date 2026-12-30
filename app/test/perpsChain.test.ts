import { DEVNET_PERP_PARAMS as P, EMPTY_OI, NO_POSITION, type Position } from "@shade/shared";
import type { PerpBookState, PerpOrder } from "@shade/shared/shadePerps";
import { DEVNET_APP_POOL_PARAMS, type PoolState } from "@shade/shared/shadePool";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { describeChange, lastChange, likelyRefusal, market, orderBlock, pricedAt } from "../lib/perps/chain";
import { type OrderInput, previewOn, refusalText, sliderMaxX100 } from "../lib/perps/view";

const NOW = 1_800_000_000n;
const U = 1_000_000n;
const reserves = { base: 200_000_000_000n, quote: 20_000n * U };
const params = { ...P, markets: P.markets.map((m, i) => (i === 2 ? { ...m, maxSideValueQuote: 500n * U } : m)) };
const pool = (over: object = {}) => ({ ...DEVNET_APP_POOL_PARAMS, price: 100n * U, confBps: 5, pricePublishTime: NOW, exitMode: false, settleSince: 0n, closing: false, ...over }) as unknown as PoolState;
const book = (over: Partial<PerpBookState> = {}): PerpBookState => ({
  pool: "", seeded: true, seedingSince: 0n, keeper: "", keeperX25519: new Uint8Array(32), params, feedIds: ["01", "02", "03"], maxPriceAgeSecs: 60n, liqCooldownSlots: 25n, startsAt: 0n,
  prices: [100n, 100_000n, 4_000n].map((p) => ({ price: p * U, confBps: 5, publishTime: NOW })),
  indexes: { quote: 0n, base: 0n }, accruedAt: NOW, utilQuoteBps: 0, utilBaseBps: 0, openCapQuote: 10_000n * U, holdQuote: 10_000n * U, holdBase: 100_000_000_000n, revealed: params.markets.map(() => EMPTY_OI), paused: false, next: null, ...over,
});
const m = market(book(), pool(), reserves, NOW);

describe("orderBlock", () => {
  const block = (b: Partial<PerpBookState> = {}, p: object = {}, pendingSince = 0n) => orderBlock(book(b), pool(p), { pendingSince }, NOW);
  it("lets an order through, and names each thing that would stop it", () => {
    expect(block()).toBeNull();
    expect(orderBlock(book(), pool(), null, NOW)).toBeNull();
    expect(block({}, { exitMode: true })).toMatch(/exit mode/);
    expect(block({ startsAt: NOW + 1n })).toMatch(/open on/);
    expect(block({}, { settleSince: 5n })).toMatch(/settling/);
    expect(block({}, { closing: true })).toMatch(/settling/);
    expect(block({ seeded: false, seedingSince: 9n })).toMatch(/first order/);
    expect(block({ seeded: false })).toBeNull();
    expect(block({}, {}, 7n)).toMatch(/still landing/);
  });
  it("needs every market's price, not only the one traded", () => {
    const prices = book().prices.map((p, i) => (i === 1 ? { ...p, publishTime: NOW - 61n } : p));
    expect(block({ prices })).toMatch(/BTC/);
    expect(orderBlock(book({ prices }), pool(), null, NOW, true), "posted with the order").toBeNull();
  });
});

describe("a paused pool", () => {
  const p = market(book({ paused: true }), pool(), reserves, NOW);
  it("refuses opens with the reason, and keeps closing and collateral open", () => {
    const o = previewOn({ ...p, usdc: 1_000n * U }, { market: 0, isLong: true, collateral: 100n * U, leverageX100: 200n });
    expect(o.refusal).toBe("market-cap");
    expect(refusalText("market-cap", p.params, 0, true)).toMatch(/paused.*still close/);
    expect(refusalText("market-cap", p.params, 0)).toMatch(/isn't taking/);
    expect(refusalText("min-size", p.params, 0)).toMatch(/\$30/);
    expect(orderBlock(book({ paused: true }), pool(), null, NOW)).toBeNull();
  });
});

describe("announced settings", () => {
  it("lists what changes, and only that", () => {
    const next = { params: { ...params, minValueQuote: 50n * U, markets: params.markets.map((x, i) => (i === 1 ? { ...x, maintMarginBps: 900n, maxLeverageX100: 200n } : x)) }, maxPriceAgeSecs: 60n, liqCooldownSlots: 25n, at: NOW };
    expect(describeChange(book(), next)).toEqual(["Smallest position: $30 to $50", "BTC maintenance margin: 7.5% to 9%", "BTC maximum leverage: 3x to 2x"]);
    expect(describeChange(book(), { ...next, params })).toEqual([]);
  });
});

describe("prices between orders", () => {
  it("shows the market's price on a pool whose own is old", () => {
    const old = { ...book(), prices: book().prices.map((x) => ({ ...x, publishTime: 0n })) };
    const at = pricedAt(old, pool({ pricePublishTime: 0n }), [90n * U, 90_000n * U, 3_000n * U], NOW);
    expect(orderBlock(at.book, at.pool, null, NOW)).toBeNull();
    expect(market(at.book, at.pool, reserves, NOW).mids).toEqual([90n * U, 90_000n * U, 3_000n * U]);
  });
});

describe("likelyRefusal", () => {
  const input: OrderInput = { market: 2, isLong: true, collateral: 150n * U, leverageX100: 200n };
  const p = previewOn({ ...m, usdc: 1_000n * U }, input);
  const order: PerpOrder = { kind: "open", market: 2, isLong: true, size: p.size, collateral: input.collateral };
  const held: Position = { ...NO_POSITION, market: 2, isLong: true, size: p.size, entryPrice: p.entryPrice, collateral: input.collateral };

  it("finds the limit your own unsettled position used up, which the preview couldn't show", () => {
    expect(p.ok).toBe(true);
    expect(likelyRefusal(order, input, m, 1_000n * U, null, [])).toMatch(/price moved/);
    expect(likelyRefusal(order, input, m, 1_000n * U, null, [held])).toMatch(/^Most likely: this side of the market is at its limit/);
  });
  it("covers a short balance and a position already gone", () => {
    expect(likelyRefusal(order, input, m, 1n, null, [])).toMatch(/not enough USDC/);
    expect(likelyRefusal({ kind: "add", collateral: 2n }, null, m, 1n, held, [])).toMatch(/not enough USDC/);
    expect(likelyRefusal({ kind: "close" }, null, m, 0n, null, [])).toMatch(/closed or liquidated/);
  });
});

describe("the leverage slider", () => {
  it("still opens if the price rises before the order lands", () => {
    const at = { market: 0, isLong: true, collateral: 100n * U, leverageX100: BigInt(sliderMaxX100(P.markets[0]!.maxLeverageX100)) };
    expect(at.leverageX100).toBe(290n);
    expect(previewOn({ ...m, usdc: 1_000n * U }, at).ok).toBe(true);
  });
});

describe("lastChange", () => {
  const log = (name: string, body: number[]) => `Program data: ${Buffer.concat([createHash("sha256").update(`event:${name}`).digest().subarray(0, 8), Buffer.from(body)]).toString("base64")}`;
  const ledger = Array(32).fill(7);
  it("tells an order from a liquidation, and ignores a check that found nothing", () => {
    expect(lastChange(["Program log: x", log("PerpUpdated", [...ledger, ...ledger])])).toBe("order");
    expect(lastChange([log("LiquidationChecked", [...ledger, 1])])).toBe("liquidated");
    expect(lastChange([log("LiquidationChecked", [...ledger, 0])])).toBeNull();
    expect(lastChange(["Program data: !!", log("Other", ledger)])).toBeNull();
  });
});
