import { describe, expect, it } from "vitest";
import {
  BORROW_INDEX_SCALE,
  type Book,
  DEVNET_PERP_PARAMS as P,
  EMPTY_FLOW,
  type MarketQuote,
  NO_POSITION,
  type OpenInput,
  type PerpParams,
  type PoolSide,
  type Position,
  type Reserves,
  addCollateral,
  advanceBorrowIndex,
  availableToOpen,
  bookTotals,
  borrowFee,
  checkPerpParams,
  checkPerpParamsChange,
  closePosition,
  emptyBook,
  epochLimits,
  isLiquidatable,
  liquidate,
  liquidationPrice,
  lpNav,
  openPosition,
  pausedParams,
  pnlAt,
  previewOpen,
  swappableReserves,
  traderLiability,
  utilizationBps,
} from "../src/perps";

const COIN = 1_000_000_000n;
const USDC = 1_000_000n;
const SOL = 0;
const BTC = 1;
const ETH = 2;
const px = (usd: number) => BigInt(Math.round(usd * 1e6));
const flat = (...usd: number[]): MarketQuote[] => usd.map((u) => ({ ask: px(u), bid: px(u) }));
const Q100 = flat(100, 50_000, 2_000);
const IDX0 = { quote: 0n, base: 0n };

function pool(reserves: Reserves = { quote: 100_000n * USDC, base: 1_000n * COIN }, book: Book = emptyBook(P), p: PerpParams = P): PoolSide {
  return { reserves, book, flow: EMPTY_FLOW, limits: epochLimits(reserves, bookTotals(book, p), p) };
}

/** 3 SOL ≈ $300 at $100, on $100 of collateral. */
const input = (over: Partial<OpenInput> = {}): OpenInput => ({
  market: SOL,
  isLong: true,
  size: 3n * COIN,
  collateral: 100n * USDC,
  quotes: Q100,
  idx: IDX0,
  custodyQuote: 1_000n * USDC,
  isDelegate: false,
  ...over,
});
const open = (over: Partial<OpenInput> = {}, side = pool()) => {
  const r = openPosition(NO_POSITION, side, input(over), P);
  return { ...r, side: { ...side, flow: r.flow, book: r.book } };
};

describe("perp params", () => {
  const market = (over: object) => ({ ...P, markets: P.markets.map((m, i) => (i === 1 ? { ...m, ...over } : m)) });
  it("accepts the devnet defaults", () => {
    expect(checkPerpParams(P)).toBeNull();
  });
  it("refuses unsafe markets", () => {
    expect(checkPerpParams(market({ maxLeverageX100: 1_000n, maintMarginBps: 1_000n }))).toMatch(/maintenance/);
    expect(checkPerpParams(market({ maxLeverageX100: 1_100n }))).toMatch(/at most 10x/);
    expect(checkPerpParams(market({ maxLeverageX100: 99n }))).toMatch(/at least 1x/);
    expect(checkPerpParams(market({ baseBacked: true }))).toMatch(/only market 0/);
    expect(checkPerpParams({ ...P, markets: P.markets.slice(0, 2) })).toMatch(/exactly 3/);
  });
  it("refuses a utilization and buffer that together pass the whole reserve", () => {
    expect(checkPerpParams({ ...P, maxUtilizationBps: 9_800n })).toMatch(/buffer/);
  });
  it("keeps the caps and the smallest position from allowing more positions than can be liquidated in time", () => {
    expect(checkPerpParams({ ...P, minValueQuote: 0n })).toMatch(/smallest/);
    expect(checkPerpParams({ ...P, minValueQuote: 29n * USDC })).toMatch(/more than 100/); // $3,000 of caps ÷ $29 = 103
    expect(checkPerpParams(market({ maxSideValueQuote: 0n }))).toBeNull();
  });
  it("lets a live pool change its settings, but not the profit cap positions were opened under", () => {
    expect(checkPerpParamsChange(P, market({ maxSideValueQuote: 0n }))).toBeNull();
    expect(checkPerpParamsChange(P, { ...P, maxProfitX100: 200n })).toMatch(/profit cap/);
    expect(checkPerpParamsChange(P, { ...P, minValueQuote: 1n })).toMatch(/more than 100/);
  });
});

describe("open", () => {
  it("fills a long at the ask and locks SOL, not USDC", () => {
    const r = open({ quotes: [{ ask: px(100.1), bid: px(99.9) }, ...Q100.slice(1)], collateral: 101n * USDC });
    expect(r.ok).toBe(true);
    expect(r.position.entryPrice).toBe(px(100.1));
    expect(r.fee).toBe(180_180n); // 6 bps of 300.3
    expect(r.debit).toBe(101n * USDC + 180_180n);
    expect(bookTotals(r.book, P)).toEqual({ collateral: 101n * USDC, lockedQuote: 0n, lockedBase: 3n * COIN });
  });

  it("locks USDC for a SOL short and for BTC and ETH on both sides", () => {
    expect(bookTotals(open({ isLong: false }).book, P)).toMatchObject({ lockedQuote: 300n * USDC, lockedBase: 0n });
    const btc = { market: BTC, size: 6_000_000n }; // 0.006 BTC = $300
    expect(bookTotals(open(btc).book, P)).toMatchObject({ lockedQuote: 300n * USDC, lockedBase: 0n });
    expect(bookTotals(open({ ...btc, isLong: false }).book, P)).toMatchObject({ lockedQuote: 300n * USDC, lockedBase: 0n });
    expect(bookTotals(open({ market: ETH, size: 150_000_000n }).book, P)).toMatchObject({ lockedQuote: 300n * USDC });
  });

  it("refuses 3.01x instead of reducing it", () => {
    const side = pool();
    const r = openPosition(NO_POSITION, side, input({ size: 3_010_000_000n }), P);
    expect(r).toMatchObject({ ok: false, refusal: "leverage", debit: 0n });
    expect(r.book).toBe(side.book);
    expect(r.flow).toBe(side.flow);
  });

  it("refuses the delegate, an unknown market, a second position, an empty order and a short balance", () => {
    expect(open({ isDelegate: true }).refusal).toBe("delegate");
    expect(open({ market: 3 }).refusal).toBe("market");
    expect(openPosition(open().position, pool(), input(), P).refusal).toBe("has-position");
    expect(open({ size: 0n }).refusal).toBe("empty");
    expect(open({ custodyQuote: 100n * USDC }).refusal).toBe("balance");
  });

  it("caps each side of a market on its own", () => {
    const p = { ...P, markets: P.markets.map((m) => ({ ...m, maxSideValueQuote: 500n * USDC })) };
    const one = openPosition(NO_POSITION, pool(), input({ isLong: false }), p);
    const side = { ...pool(), book: one.book, flow: one.flow };
    expect(openPosition(NO_POSITION, side, input({ isLong: false }), p).refusal).toBe("market-cap");
    expect(openPosition(NO_POSITION, side, input({ isLong: true }), p).ok).toBe(true);
    expect(openPosition(NO_POSITION, side, input({ market: BTC, size: 6_000_000n }), p).ok).toBe(true);
  });

  it("shares one USDC limit across markets", () => {
    // 80% of $1,000 = $800. Each $300 position on $100 uses $400 of it.
    const small = pool({ quote: 1_000n * USDC, base: 0n });
    const a = open({ market: BTC, size: 6_000_000n }, small);
    const b = open({ market: ETH, size: 150_000_000n }, a.side);
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect(open({ isLong: false, size: 300_000_000n, collateral: 10n * USDC }, b.side).refusal).toBe("utilization");
  });

  it("refuses a position under the minimum, and takes one at it", () => {
    expect(open({ size: 299_999_999n }).refusal).toBe("min-size"); // a unit under $30
    expect(open({ size: 300_000_000n }).ok).toBe(true);
  });

  it("refuses only opens while paused", () => {
    const paused = pausedParams(P);
    const held = open();
    expect(openPosition(NO_POSITION, pool(), input(), paused).refusal).toBe("market-cap");
    expect(addCollateral(held.position, held.side, 1n * USDC, 10n * USDC, paused).ok).toBe(true);
    expect(closePosition(held.position, held.side, Q100, IDX0, paused).ok).toBe(true);
  });

  it("refuses a SOL long the reserve can't back with SOL", () => {
    expect(open({}, pool({ quote: 100_000n * USDC, base: 3n * COIN })).refusal).toBe("utilization"); // 80% of 3 < 3
    expect(open({}, pool({ quote: 100_000n * USDC, base: 4n * COIN })).ok).toBe(true);
  });
});

describe("the solvency gap in the first spec", () => {
  it("never counts traders' collateral as money that can pay winners", () => {
    // LPs put in $1,000. Fill the pool over many epochs at 3x, as full as the rules allow, then let
    // every position reach its maximum profit.
    let reserves = { quote: 1_000n * USDC, base: 0n };
    let book = emptyBook(P);
    for (let epoch = 0; epoch < 60; epoch++) {
      const side = pool(reserves, book);
      const r = openPosition(NO_POSITION, side, input({ market: BTC, size: 600_000n, collateral: 10n * USDC }), P);
      if (!r.ok) break;
      book = r.book;
      reserves = { ...reserves, quote: reserves.quote + r.flow.quoteIn };
    }
    const t = bookTotals(book, P);
    expect(t.lockedQuote).toBeGreaterThan(700n * USDC);
    expect(t.lockedQuote).toBeLessThanOrEqual(801n * USDC);
    expect(t.collateral + t.lockedQuote).toBeLessThanOrEqual(reserves.quote);
  });
});

describe("PnL, borrow and close", () => {
  it("pays a SOL long its profit in SOL and its collateral in USDC", () => {
    const o = open();
    const c = closePosition(o.position, o.side, flat(110, 50_000, 2_000), IDX0, P);
    expect(c.pnl).toBe(30n * USDC);
    expect(c.fee).toBe(198_000n); // 6 bps of 330
    expect(c.payout).toEqual({ quote: 100n * USDC - 198_000n, base: 272_727_272n }); // $30 at $110
    expect(c.book).toEqual(emptyBook(P));
  });

  it("doesn't cap a SOL long, and never pays more SOL than it locked", () => {
    const o = open();
    expect(pnlAt(o.position, px(1_000), P)).toBe(2_700n * USDC);
    for (const usd of [101, 500, 10_000, 1_000_000]) {
      expect(closePosition(o.position, o.side, flat(usd, 1, 1), IDX0, P).payout.base).toBeLessThan(3n * COIN);
    }
  });

  it("takes charges the collateral can't cover out of a SOL gain", () => {
    const o = open();
    // Borrow of $150 on $300: $100 from the collateral, $50 (plus fees) from the $300 gain.
    const c = closePosition(o.position, o.side, flat(200, 1, 1), { quote: 0n, base: BORROW_INDEX_SCALE / 2n }, P);
    expect(c.payout.quote).toBe(0n);
    expect(c.payout.base).toBe(((250n * USDC - c.fee) * COIN) / px(200));
  });

  it("caps a USDC-backed profit at the locked amount, paid in USDC", () => {
    const o = open({ market: BTC, size: 6_000_000n });
    const c = closePosition(o.position, o.side, flat(100, 500_000, 2_000), IDX0, P);
    expect(c.pnl).toBe(300n * USDC);
    expect(c.payout).toEqual({ quote: 400n * USDC - c.fee, base: 0n });
  });

  it("floors the payout at zero", () => {
    const o = open();
    expect(closePosition(o.position, o.side, flat(50, 1, 1), IDX0, P).payout).toEqual({ quote: 0n, base: 0n });
  });

  it("rounds a short's buy-back against the trader", () => {
    expect(open({ isLong: false, size: 1n }).refusal).toBe("empty"); // dust: value rounds to 0
    expect(pnlAt(open({ isLong: false, size: 3n * COIN - 1n }).position, px(100), P)).toBe(-1n);
  });

  it("charges borrow on the index of the asset backing the position", () => {
    const idx = { quote: advanceBorrowIndex(0n, 3_600n, 10_000n, P), base: 0n };
    expect(idx.quote).toBe(BORROW_INDEX_SCALE / 10_000n); // 1 bp after an hour at 100%
    expect(borrowFee(open({ isLong: false }).position, idx, P)).toBe(30_000n);
    expect(borrowFee(open().position, idx, P)).toBe(0n);
  });

  it("accrues borrow below 100% utilization, where a whole-bps rate would round to zero", () => {
    expect(advanceBorrowIndex(0n, 3_600n, 5_000n, P)).toBe(BORROW_INDEX_SCALE / 20_000n);
    expect(advanceBorrowIndex(7n, 0n, 5_000n, P)).toBe(7n);
  });
});

describe("add collateral", () => {
  it("moves the liquidation price away", () => {
    const o = open();
    const a = addCollateral(o.position, o.side, 50n * USDC, 900n * USDC, P);
    expect(a.ok).toBe(true);
    expect(a.book[SOL]!.longCollateral).toBe(150n * USDC);
    expect(liquidationPrice(a.position, IDX0, P)).toBeLessThan(liquidationPrice(o.position, IDX0, P));
    expect(addCollateral(o.position, o.side, 50n * USDC, 10n * USDC, P).ok).toBe(false);
  });

  it("still works when the pool is too full to open", () => {
    const small = pool({ quote: 1_000n * USDC, base: 0n });
    const a = open({ market: BTC, size: 6_000_000n }, small);
    const b = open({ market: ETH, size: 150_000_000n }, a.side);
    expect(open({ market: BTC, size: 600_000n, collateral: 10n * USDC }, b.side).refusal).toBe("utilization");
    expect(addCollateral(b.position, b.side, 40n * USDC, 100n * USDC, P).ok).toBe(true);
    expect(addCollateral(b.position, b.side, 60n * USDC, 100n * USDC, P).ok).toBe(false); // past the 5% buffer
  });
});

describe("liquidation", () => {
  const long = open();
  const short = open({ isLong: false });

  it("puts a 3x long's liquidation price about 26% below entry", () => {
    const liq = liquidationPrice(long.position, IDX0, P);
    expect(liq).toBe(74_074_075n); // (300 − 100) / (3 × 0.9)
    expect(isLiquidatable(long.position, liq, IDX0, P)).toBe(false);
    expect(isLiquidatable(long.position, liq - 1_000n, IDX0, P)).toBe(true);
  });

  it("puts a 3x short's liquidation price about 21% above entry", () => {
    const liq = liquidationPrice(short.position, IDX0, P);
    expect(liq).toBe(121_212_121n); // (100 + 300) / (3 × 1.1)
    expect(isLiquidatable(short.position, liq, IDX0, P)).toBe(false);
    expect(isLiquidatable(short.position, liq + 1_000n, IDX0, P)).toBe(true);
  });

  it("leaves a healthy position exactly as it was", () => {
    const r = liquidate(long.position, long.side, [px(90), 0n, 0n], IDX0, P);
    expect(r.liquidated).toBe(false);
    expect(r.book).toBe(long.side.book);
    expect(r.flow).toBe(long.side.flow);
  });

  it("closes an underwater position and refunds equity less the fee", () => {
    const r = liquidate(long.position, long.side, [px(70), 0n, 0n], IDX0, P);
    expect(r.liquidated).toBe(true);
    expect(r.refund).toEqual({ quote: 8_950_000n, base: 0n }); // 10 left, less 0.5% of 210
    expect(r.book).toEqual(emptyBook(P));
  });

  it("never refunds more USDC than the collateral, even when borrow liquidates a winner", () => {
    // Up 10x, but owed almost all of it in borrow: 5% of the mark is more than the collateral.
    const idx = { quote: 0n, base: 9n * BORROW_INDEX_SCALE };
    const r = liquidate(long.position, long.side, [px(1_000), 0n, 0n], idx, P);
    expect(r.liquidated).toBe(true);
    expect(r.refund.quote).toBeLessThanOrEqual(100n * USDC);
  });
});

describe("pool side", () => {
  it("computes utilization", () => {
    expect(utilizationBps(40n, 100n)).toBe(4_000n);
    expect(utilizationBps(0n, 0n)).toBe(0n);
    expect(utilizationBps(1n, 0n)).toBe(10_000n);
  });

  it("leaves swaps only what perps can't claim this epoch", () => {
    const side = pool({ quote: 1_000n * USDC, base: 10n * COIN });
    expect(swappableReserves(side.reserves, side.limits)).toEqual({ quote: 150n * USDC, base: 2n * COIN });
  });

  it("owes traders their collateral plus PnL, floored per side", () => {
    const { book } = open();
    expect(traderLiability(book, [px(100), 0n, 0n], P)).toBe(100n * USDC);
    expect(traderLiability(book, [px(110), 0n, 0n], P)).toBe(130n * USDC);
    expect(traderLiability(book, [px(50), 0n, 0n], P)).toBe(0n);
    expect(lpNav(10_000n * USDC, book, [px(110), 0n, 0n], P)).toBe(9_870n * USDC);
  });

  it("reports room to open that the open check agrees with", () => {
    const side = pool({ quote: 1_000n * USDC, base: 4n * COIN });
    for (const [market, isLong] of [[SOL, true], [SOL, false], [BTC, true], [ETH, false]] as const) {
      const room = availableToOpen(market, isLong, side, Q100, P);
      const price = Q100[market]!.ask;
      const at = (value: bigint) => open({ market, isLong, size: (value * COIN) / price, collateral: (value + 2n) / 3n + 1n, custodyQuote: 10_000n * USDC }, side);
      expect(at(room - 100n).ok).toBe(true);
      expect(at(room + 1_000n).refusal).toBe("utilization");
    }
  });
});

describe("order preview", () => {
  const args = { market: SOL, isLong: true, collateral: 100n * USDC, leverageX100: 300n, quotes: [{ ask: px(100.1), bid: px(99.9) }, ...Q100.slice(1)], idx: IDX0, custodyQuote: 1_000n * USDC, side: pool() };

  it("sizes a 3x long and shows its liquidation price, spread and payout asset", () => {
    const pv = previewOpen(args, P);
    expect(pv).toMatchObject({ ok: true, spreadBps: 10n, paidInBase: true, maxProfit: null });
    expect(pv.value).toBeLessThanOrEqual(300n * USDC);
    expect(pv.value).toBeGreaterThan(299_999_000n);
    expect(pv.liquidationPrice).toBeGreaterThan(px(74));
    expect(pv.liquidationPrice).toBeLessThan(px(75));
    expect(pv.borrowPerHour).toBeGreaterThan(0n);
  });

  it("shows the profit cap of a USDC-backed position and the circuit's refusal", () => {
    const pv = previewOpen({ ...args, isLong: false, custodyQuote: 50n * USDC }, P);
    expect(pv).toMatchObject({ ok: false, refusal: "balance", paidInBase: false });
    expect(pv.maxProfit).toBe(pv.value);
  });
});

describe("solvency over random sequences", () => {
  // mulberry32: a fixed seed, so a failure reproduces.
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  it("always holds collateral + locked USDC and locked SOL, and can pay everyone at any price", () => {
    let opens = 0;
    let swaps = 0;
    let liquidations = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed);
      const amount = (usd: number) => BigInt(Math.floor(r() * usd * 1e6)) + 1n;
      let reserves: Reserves = { quote: amount(20_000), base: BigInt(Math.floor(r() * 200e9)) };
      let side = pool(reserves);
      let idx = { quote: 0n, base: 0n };
      const usd = [100, 50_000, 2_000];
      let open: Position[] = [];

      const check = () => {
        const t = bookTotals(side.book, P);
        const quote = side.reserves.quote + side.flow.quoteIn - side.flow.quoteOut;
        const base = side.reserves.base + side.flow.baseIn - side.flow.baseOut;
        expect(quote >= t.collateral + t.lockedQuote, `seed ${seed}: USDC short`).toBe(true);
        expect(base >= t.lockedBase, `seed ${seed}: SOL short`).toBe(true);
      };

      for (let step = 0; step < 120; step++) {
        const quotes = usd.map((u) => ({ ask: px(u * 1.001), bid: px(u * 0.999) }));
        const roll = r();
        if (roll < 0.35) {
          const market = Math.floor(r() * 3);
          const collateral = amount(1_500);
          const size = (collateral * BigInt(100 + Math.floor(r() * 200)) * COIN) / (100n * quotes[market]!.ask);
          const o = openPosition(NO_POSITION, side, { market, isLong: r() < 0.7, size, collateral, quotes, idx, custodyQuote: 10n ** 15n, isDelegate: false }, P);
          if (o.ok) {
            opens++;
            open.push(o.position);
          }
          side = { ...side, flow: o.flow, book: o.book };
        } else if (roll < 0.45 && open.length) {
          const pos = open.splice(Math.floor(r() * open.length), 1)[0]!;
          const c = closePosition(pos, side, quotes, idx, P);
          side = { ...side, flow: c.flow, book: c.book };
        } else if (roll < 0.55 && open.length) {
          const i = Math.floor(r() * open.length);
          const a = addCollateral(open[i]!, side, amount(500), 10n ** 15n, P);
          open[i] = a.position;
          side = { ...side, flow: a.flow, book: a.book };
        } else if (roll < 0.75) {
          // A swap or an LP withdrawal, taking all it is allowed to (swap_v2's own solvency check).
          const room = swappableReserves(side.reserves, side.limits);
          const quoteOut = room.quote + side.flow.quoteIn - side.flow.quoteOut;
          const baseOut = room.base + side.flow.baseIn - side.flow.baseOut;
          swaps++;
          if (r() < 0.5) {
            if (quoteOut > 0n) side = { ...side, flow: { ...side.flow, quoteOut: side.flow.quoteOut + quoteOut } };
          } else if (baseOut > 0n) side = { ...side, flow: { ...side.flow, baseOut: side.flow.baseOut + baseOut } };
        } else if (roll < 0.9) {
          usd.forEach((u, i) => (usd[i] = Math.max(0.01, u * Math.exp((r() - 0.45) * 0.4))));
          const mids = usd.map(px);
          open = open.filter((pos) => {
            const l = liquidate(pos, side, mids, idx, P);
            if (l.liquidated) liquidations++;
            side = { ...side, flow: l.flow, book: l.book };
            return !l.liquidated;
          });
        } else {
          // Settle: the net moves, the book is revealed, limits and indexes advance.
          reserves = { quote: side.reserves.quote + side.flow.quoteIn - side.flow.quoteOut, base: side.reserves.base + side.flow.baseIn - side.flow.baseOut };
          side = pool(reserves, side.book);
          idx = { quote: advanceBorrowIndex(idx.quote, 86_400n * 30n, 8_000n, P), base: advanceBorrowIndex(idx.base, 86_400n * 30n, 8_000n, P) };
        }
        check();
      }
      // The worst case for the pool: SOL and BTC and ETH at an extreme, everyone closes at once.
      for (const k of [0.01, 1, 50]) {
        const quotes = flat(...usd.map((u) => Math.max(0.001, u * k)));
        let end = side;
        for (const pos of open) {
          const c = closePosition(pos, end, quotes, IDX0, P);
          end = { ...end, flow: c.flow, book: c.book };
          expect(end.flow.quoteOut <= end.reserves.quote + end.flow.quoteIn && end.flow.baseOut <= end.reserves.base + end.flow.baseIn, `seed ${seed}: can't pay`).toBe(true);
        }
      }
    }
    // The run exercised what it claims to.
    expect(opens).toBeGreaterThan(500);
    expect(swaps).toBeGreaterThan(500);
    expect(liquidations).toBeGreaterThan(50);
  });
});
