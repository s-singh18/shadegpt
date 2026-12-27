import { describe, expect, it } from "vitest";
import {
  BORROW_INDEX_SCALE,
  DEVNET_PERP_PARAMS as P,
  EMPTY_OI,
  NO_POSITION,
  type OpenInput,
  addCollateral,
  advanceBorrowIndex,
  availableLiquidity,
  borrowFee,
  checkPerpParams,
  closePosition,
  isLiquidatable,
  liquidate,
  liquidationPrice,
  lockedTotal,
  lpNav,
  openPosition,
  pnlAt,
  previewOpen,
  traderLiability,
  utilizationBps,
} from "../src/perps";

const SOL = 1_000_000_000n; // base scale (lamports)
const USDC = 1_000_000n;
const px = (usd: number) => BigInt(Math.round(usd * 1e6)); // quote units per whole SOL

const input = (over: Partial<OpenInput> = {}): OpenInput => ({
  isLong: true,
  sizeBase: 3n * SOL, // 3 SOL ≈ $300 at $100
  collateralQuote: 100n * USDC,
  ask: px(100),
  bid: px(100),
  borrowIndex: 0n,
  custodyQuote: 1_000n * USDC,
  reserveQuote: 100_000n * USDC,
  isDelegate: false,
  ...over,
});

describe("perp params", () => {
  it("accepts the devnet defaults", () => {
    expect(checkPerpParams(P)).toBeNull();
  });
  it("refuses a maintenance margin a max-leverage position would breach at open", () => {
    expect(checkPerpParams({ ...P, maxLeverageX100: 1_000n, maintMarginBps: 1_000n })).toMatch(/maintenance/);
  });
  it("refuses leverage over 10x and under 1x", () => {
    expect(checkPerpParams({ ...P, maxLeverageX100: 1_100n })).toMatch(/at most 10x/);
    expect(checkPerpParams({ ...P, maxLeverageX100: 99n })).toMatch(/at least 1x/);
  });
});

describe("open", () => {
  it("opens a 3x long at the ask, debiting collateral plus the fee", () => {
    const r = openPosition(NO_POSITION, EMPTY_OI, input({ ask: px(100.1), bid: px(99.9), collateralQuote: 101n * USDC }), SOL, P);
    expect(r.ok).toBe(true);
    expect(r.position.entryPrice).toBe(px(100.1));
    // value = 3 × 100.1 = 300.3 USDC; fee = 6 bps rounded up
    expect(r.fee).toBe(180_180n);
    expect(r.debit).toBe(101n * USDC + 180_180n);
    expect(r.oi.longSize).toBe(3n * SOL);
    expect(lockedTotal(r.oi, P)).toBe(300_300_000n); // max profit 100% of value
  });

  it("opens a short at the bid", () => {
    const r = openPosition(NO_POSITION, EMPTY_OI, input({ isLong: false, ask: px(100.1), bid: px(99.9) }), SOL, P);
    expect(r.position.entryPrice).toBe(px(99.9));
    expect(r.oi.shortEntryValue).toBe(299_700_000n);
  });

  it("refuses 3.01x instead of reducing it", () => {
    const r = openPosition(NO_POSITION, EMPTY_OI, input({ sizeBase: 3_010_000_000n }), SOL, P);
    expect(r).toMatchObject({ ok: false, refusal: "leverage", debit: 0n });
    expect(r.oi).toBe(EMPTY_OI);
  });

  it("refuses the delegate, a second position, an empty order and a short balance", () => {
    expect(openPosition(NO_POSITION, EMPTY_OI, input({ isDelegate: true }), SOL, P).refusal).toBe("delegate");
    const open = openPosition(NO_POSITION, EMPTY_OI, input(), SOL, P).position;
    expect(openPosition(open, EMPTY_OI, input(), SOL, P).refusal).toBe("has-position");
    expect(openPosition(NO_POSITION, EMPTY_OI, input({ sizeBase: 0n }), SOL, P).refusal).toBe("empty");
    expect(openPosition(NO_POSITION, EMPTY_OI, input({ custodyQuote: 100n * USDC }), SOL, P).refusal).toBe("balance");
  });

  it("refuses an open that would pass max utilization", () => {
    // 80% of 375 USDC = 300; this position locks 300 → allowed; a reserve of 374 → refused
    expect(openPosition(NO_POSITION, EMPTY_OI, input({ reserveQuote: 375n * USDC }), SOL, P).ok).toBe(true);
    expect(openPosition(NO_POSITION, EMPTY_OI, input({ reserveQuote: 374n * USDC }), SOL, P).refusal).toBe("utilization");
  });
});

describe("PnL, borrow and close", () => {
  const long = openPosition(NO_POSITION, EMPTY_OI, input(), SOL, P);

  it("pays a long its profit less fees when the price rises", () => {
    const c = closePosition(long.position, long.oi, px(110), px(110), 0n, SOL, P);
    expect(c.pnl).toBe(30n * USDC);
    expect(c.fee).toBe(198_000n); // 6 bps of 330
    expect(c.payout).toBe(130n * USDC - 198_000n);
    expect(c.oi.longSize).toBe(0n);
    expect(lockedTotal(c.oi, P)).toBe(0n);
  });

  it("caps profit at the locked amount", () => {
    expect(pnlAt(long.position, px(1_000), SOL, P)).toBe(300n * USDC);
  });

  it("floors the payout at zero", () => {
    expect(closePosition(long.position, long.oi, px(50), px(50), 0n, SOL, P).payout).toBe(0n);
  });

  it("rounds a short's buy-back against the trader", () => {
    const short = openPosition(NO_POSITION, EMPTY_OI, input({ isLong: false, sizeBase: 1n }), SOL, P);
    expect(short.ok).toBe(false); // dust: value rounds to 0
    const s = openPosition(NO_POSITION, EMPTY_OI, input({ isLong: false, sizeBase: 3n * SOL + 1n }), SOL, P).position;
    expect(pnlAt(s, px(100), SOL, P)).toBe(-1n);
  });

  it("accrues borrow fees through the index", () => {
    // 1 hour at 100% utilization: 1 bp per hour → 0.01% of 300 USDC = 0.03 USDC
    const idx = advanceBorrowIndex(0n, 3_600n, 10_000n, P);
    expect(idx).toBe(BORROW_INDEX_SCALE / 10_000n);
    expect(borrowFee(long.position, idx, SOL)).toBe(30_000n);
    expect(advanceBorrowIndex(idx, 0n, 10_000n, P)).toBe(idx);
  });

  it("adds collateral and moves the liquidation price away", () => {
    const before = liquidationPrice(long.position, 0n, SOL, P);
    const a = addCollateral(long.position, long.oi, 50n * USDC, 900n * USDC);
    expect(a.ok).toBe(true);
    expect(a.oi.longCollateral).toBe(150n * USDC);
    expect(liquidationPrice(a.position, 0n, SOL, P)).toBeLessThan(before);
    expect(addCollateral(long.position, long.oi, 50n * USDC, 10n * USDC).ok).toBe(false);
  });
});

describe("liquidation", () => {
  const long = openPosition(NO_POSITION, EMPTY_OI, input(), SOL, P);
  const short = openPosition(NO_POSITION, EMPTY_OI, input({ isLong: false }), SOL, P);

  it("puts a 3x long's liquidation price about 30% below entry", () => {
    // (300 − 100) / (3 × 0.95) = 70.18
    const liq = liquidationPrice(long.position, 0n, SOL, P);
    expect(liq).toBe(70_175_439n);
    expect(isLiquidatable(long.position, liq, 0n, SOL, P)).toBe(false);
    expect(isLiquidatable(long.position, liq - 1_000n, 0n, SOL, P)).toBe(true);
  });

  it("puts a 3x short's liquidation price about 27% above entry", () => {
    // (100 + 300) / (3 × 1.05) = 126.98
    const liq = liquidationPrice(short.position, 0n, SOL, P);
    expect(liq).toBe(126_984_126n);
    expect(isLiquidatable(short.position, liq, 0n, SOL, P)).toBe(false);
    expect(isLiquidatable(short.position, liq + 1_000n, 0n, SOL, P)).toBe(true);
  });

  it("leaves a healthy position exactly as it was", () => {
    const r = liquidate(long.position, long.oi, px(90), 0n, SOL, P);
    expect(r).toEqual({ liquidated: false, refund: 0n, oi: long.oi });
  });

  it("closes an underwater position and refunds equity less the fee", () => {
    const r = liquidate(long.position, long.oi, px(70), 0n, SOL, P);
    expect(r.liquidated).toBe(true);
    // equity = 100 + (210 − 300) = 10; fee = 0.5% of 210 = 1.05
    expect(r.refund).toBe(8_950_000n);
    expect(r.oi).toEqual(EMPTY_OI);
  });

  it("borrow fees pull the liquidation price closer", () => {
    const idx = advanceBorrowIndex(0n, 3_600n * 24n * 30n, 10_000n, P);
    expect(liquidationPrice(long.position, idx, SOL, P)).toBeGreaterThan(liquidationPrice(long.position, 0n, SOL, P));
  });
});

describe("pool side", () => {
  it("computes utilization and what is left to lock", () => {
    expect(utilizationBps(40n, 100n)).toBe(4_000n);
    expect(utilizationBps(0n, 0n)).toBe(0n);
    expect(availableLiquidity(1_000n * USDC, 300n * USDC, P)).toBe(500n * USDC);
  });

  it("owes traders their collateral plus PnL, floored per side", () => {
    const long = openPosition(NO_POSITION, EMPTY_OI, input(), SOL, P);
    expect(traderLiability(long.oi, px(100), SOL, P)).toBe(100n * USDC);
    expect(traderLiability(long.oi, px(110), SOL, P)).toBe(130n * USDC);
    expect(traderLiability(long.oi, px(50), SOL, P)).toBe(0n); // past bad debt, the side owes nothing
    expect(lpNav(10_000n * USDC, long.oi, px(110), SOL, P)).toBe(9_870n * USDC);
  });
});

describe("order preview", () => {
  it("sizes a 3x long from collateral and shows its liquidation price and spread", () => {
    const pv = previewOpen(
      { isLong: true, collateralQuote: 100n * USDC, leverageX100: 300n, ask: px(100.1), bid: px(99.9), borrowIndex: 0n, custodyQuote: 1_000n * USDC, reserveQuote: 100_000n * USDC, oi: EMPTY_OI },
      SOL,
      P,
    );
    expect(pv.ok).toBe(true);
    expect(pv.value).toBeLessThanOrEqual(300n * USDC);
    expect(pv.value).toBeGreaterThan(299_999_000n);
    expect(pv.spreadBps).toBe(10n);
    expect(pv.liquidationPrice).toBeGreaterThan(px(70));
    expect(pv.liquidationPrice).toBeLessThan(px(71));
  });

  it("reports the circuit's refusal", () => {
    const pv = previewOpen(
      { isLong: true, collateralQuote: 100n * USDC, leverageX100: 300n, ask: px(100), bid: px(100), borrowIndex: 0n, custodyQuote: 50n * USDC, reserveQuote: 100_000n * USDC, oi: EMPTY_OI },
      SOL,
      P,
    );
    expect(pv).toMatchObject({ ok: false, refusal: "balance" });
  });
});
