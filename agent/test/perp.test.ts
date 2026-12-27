// The leverage agent (SOL-PERP): its rules against the backtest engine's, its limits in the
// evaluation, and the whole evaluation on the in-memory market (MockPerpVenue) with deterministic
// candles (MockCandles) and a fake clock. Sample data only, except the October 2026 replay of the
// BTC short filter, which runs on the study's own closes (packages/shared/test/fixtures/perp-btc.json).
import { readFileSync } from "node:fs";
import {
  DEFAULT_PERP_CONFIG,
  PERP_STOP_GRACE_MS,
  PerpConfig,
  PerpPositionSummary,
  PerpReceipt,
  perpStopDistancePct,
  perpStopPct,
  perpTrendSignal,
  validatePerpAction,
} from "@shade/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { type Candle, MockCandles } from "../src/adapters/candles";
import { MockPerpVenue, type PerpPositionState } from "../src/adapters/perpVenue";
import { MockUsdOracle } from "../src/adapters/usdOracle";
import { PERP_STAND_DOWN_AFTER_BLOCKED, type PerpEvalState, type PerpReceiptFields, evaluatePerp } from "../src/perp/evaluate";
import { type PerpPolicyInput, perpEquityUsd, perpOpenRequest, perpWithQuote, proposePerpAction, readPerpSignal } from "../src/perp/policy";
import { type PerpHeldPosition, PerpState, freshPerpState } from "../src/perp/state";
import { utcDay } from "../src/state";

const H = 3_600_000;
const DAY = 86_400_000;
/** A decision bar: the hourly bar that opens 2026-12-27 00:00 UTC. */
const D0 = Date.UTC(2026, 11, 27);
const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const KS = [168, 336, 720];
/** Hourly noise of ±0.8%, alternating: daily σ = 0.008 × √24 ≈ 3.9%, so the 3σ stop is 11.76%. */
const A = 0.008;
const STOP_PCT = perpStopPct(A * Math.sqrt(24), 3, 6, 15);

/** Hourly closes: each segment drifts `mu` per hour (log), with ±a alternating on top (it cancels over any even lookback). */
function closes(segments: [bars: number, mu: number][], a = A): number[] {
  const out: number[] = [];
  let c = 100;
  for (const [bars, mu] of segments) {
    for (let k = 0; k < bars; k++) {
      c *= Math.exp(mu + (out.length % 2 ? -a : a));
      out.push(c);
    }
  }
  return out;
}
/** At the last bar: 7d +3.4%, 14d +7.0%, 30d +15.5%: long. */
const UP = closes([[1000, 0.0002]]);
/** All three down: short. */
const DOWN = closes([[1000, -0.0002]]);
/** 7d and 14d down, 30d up: flat. */
const MIXED = closes([
  [700, 0.0005],
  [300, -0.0002],
]);
/** Candles whose last bar opens at `lastOpen`, as MockCandles.setCloses builds them. */
const bars = (c: number[], lastOpen = D0): Candle[] => c.map((x, k) => ({ t: lastOpen - (c.length - 1 - k) * H, o: x, h: x, l: x, c: x }));

describe("the series the tests use read as intended", () => {
  it("up, down and mixed", () => {
    expect(perpTrendSignal(UP, KS, "all")).toBe(1);
    expect(perpTrendSignal(DOWN, KS, "all")).toBe(-1);
    expect(perpTrendSignal(MIXED, KS, "all")).toBe(0);
    const r = readPerpSignal(DEFAULT_PERP_CONFIG, bars(UP), D0 + H + 5 * 60_000);
    expect(r.readings!.map((x) => +(x * 100).toFixed(1))).toEqual([3.4, 7, 15.5]);
    expect(perpStopPct(r.sigma!, 3, 6, 15)).toBeCloseTo(STOP_PCT, 9);
    expect(STOP_PCT).toBeCloseTo(11.76, 2);
  });
});

// ---- the rules ------------------------------------------------------------------------------------

describe("proposePerpAction", () => {
  const now = D0 + H + 5 * 60_000; // 01:05 UTC: the 00:00 bar closed five minutes ago
  const market = (over: Partial<PerpPolicyInput["market"]> = {}): PerpPolicyInput["market"] => ({
    market: "SOL-PERP",
    price: 60,
    borrowPctPerHour: { long: 0.0014, short: 0.0005 },
    feePct: 0.06,
    ...over,
  });
  const base = (over: Partial<PerpPolicyInput> = {}): PerpPolicyInput => ({
    config: DEFAULT_PERP_CONFIG,
    market: market(),
    positions: [],
    balances: { usdc: 100, sol: 0.1 },
    candles: bars(UP),
    equityUsd: 104.8,
    state: { ...freshPerpState(), startEquityUsd: 104.8 },
    localWallet: true,
    now,
    ...over,
    // BTC follows SOL unless a test gives it its own: down with a down signal, so shorts may open.
    btcCandles: over.btcCandles ?? over.candles ?? bars(UP),
  });
  const long = (over: Partial<PerpPositionState> = {}): PerpPositionState => ({
    address: "pos-long",
    side: "long",
    sizeUsd: 41,
    collateralUsd: 20.5,
    entryPrice: 60,
    liquidationPrice: 30.2,
    borrowOwedUsd: 0,
    unrealizedPnlUsd: 0,
    stop: { price: 53, id: "stop" },
    openedAt: now - H,
    ...over,
  });
  const held = (p: PerpPositionState, stopPrice: number | null = p.stop?.price ?? null): PerpHeldPosition => ({
    address: p.address,
    side: p.side,
    entryPrice: p.entryPrice,
    stopPrice,
    sizeUsd: p.sizeUsd,
    collateralUsd: p.collateralUsd,
    liquidationPrice: p.liquidationPrice,
    borrowOwedUsd: 0,
    unrealizedPnlUsd: 0,
    openFeesUsd: 0,
    openedAt: p.openedAt,
  });
  const inPosition = (p: PerpPositionState, over: Partial<PerpPolicyInput> = {}, stop: number | null = p.stop?.price ?? null) =>
    base({ positions: [p], ...over, state: { ...freshPerpState(), startEquityUsd: 104.8, ...over.state, position: held(p, stop) } });

  it("opens long when every trend points up and short when every trend points down, sized inside every cap", () => {
    const p = proposePerpAction(base());
    expect(p.code).toBe("open");
    expect(p.action).toMatchObject({ kind: "OPEN", side: "long", leverage: 2, equityUsd: 100 });
    expect(p.stopPct).toBeCloseTo(STOP_PCT, 9);
    // A stop-out loses just under 5% of the capped $100, fees included; collateral in whole cents.
    const loss = (p.action.sizeUsd * (STOP_PCT + p.action.roundTripCostPct)) / 100;
    expect(loss).toBeLessThanOrEqual(5 * 0.99 + 1e-9);
    expect(loss).toBeGreaterThan(4.9);
    expect(p.action.collateralUsd * 100).toBeCloseTo(Math.round(p.action.collateralUsd * 100), 9);
    expect(p.action.sizeUsd).toBeCloseTo(p.action.collateralUsd * 2, 9);
    expect(p.action.solLeftAfter).toBeGreaterThan(0.09);
    const s = proposePerpAction(base({ candles: bars(DOWN) }));
    expect(s.action).toMatchObject({ kind: "OPEN", side: "short" });
    expect(s.action.roundTripCostPct).toBeCloseTo(0.14, 9); // no collateral swap for a short
  });

  it.each<[string, Partial<PerpPolicyInput>, string]>([
    ["a transaction in flight", { state: { ...freshPerpState(), pendingSignature: "sig" } }, "pending"],
    ["exit mode", { config: { ...DEFAULT_PERP_CONFIG, mode: "exit" } }, "exit_done"],
    ["the loss limit", { equityUsd: 70, state: { ...freshPerpState(), startEquityUsd: 100 } }, "loss_limit"],
    ["no candles", { candles: [] }, "no_candles"],
    ["stale candles", { now: D0 + 3 * H + 30 * 60_000 }, "stale_signal"],
    ["too short a history", { candles: bars(UP.slice(-500)) }, "no_signal"],
    ["trends that disagree", { candles: bars(MIXED) }, "flat"],
    ["a side the strategy does not open", { config: { ...DEFAULT_PERP_CONFIG, sides: ["short"] } }, "side_not_allowed"],
    ["the side a stop-out blocked", { state: { ...freshPerpState(), blockedSide: "long", blockedAt: now - 5 * 60_000 } }, "blocked"],
    ["today's open used", { state: { ...freshPerpState(), opensToday: 1, opensDay: utcDay(now) } }, "daily_limit"],
    ["borrow over the ceiling", { market: market({ borrowPctPerHour: { long: 0.01, short: 0.0005 } }) }, "borrow_high"],
    ["under $10 of USDC to post", { balances: { usdc: 8, sol: 0.1 } }, "under_min_collateral"],
    ["an account too small for $10 of collateral at the risk budget", { balances: { usdc: 15, sol: 0.1 }, equityUsd: 19.8, state: { ...freshPerpState(), startEquityUsd: 19.8 } }, "under_min_collateral"],
    ["too little SOL for fees and rent", { balances: { usdc: 100, sol: 0.024 } }, "no_fee_sol"],
  ])("with no position, holds for %s, with its own code", (_name, over, code) => {
    const p = proposePerpAction(base(over));
    expect([p.code, p.action.kind]).toEqual([code, "HOLD"]);
    expect(p.action.reason).toMatch(/^[A-Z0-9].*[.]$/); // one plain sentence
  });

  it("the BTC short filter: no new short while BTC is up or unread; a short once it is down; longs never filtered; off opens shorts", () => {
    const down = { candles: bars(DOWN) };
    const up = proposePerpAction(base({ ...down, btcCandles: bars(UP) }));
    expect([up.code, up.action.kind]).toEqual(["btc_up", "HOLD"]);
    expect(up.action.reason).toBe("The signal points down (7d −3.3%, 14d −6.5%, 30d −13.4%), but BTC is up +15.5% over 30d: no new short while it is.");
    expect(up.reading.btc).toMatchObject({ lookbackH: 720, ret: expect.closeTo(0.1548, 3), up: true });
    expect(proposePerpAction(base({ ...down, btcCandles: bars(DOWN) })).action).toMatchObject({ kind: "OPEN", side: "short" });
    // Unread: no BTC candles, or BTC's newest bar a day old (no bar at the decision bar).
    const unread = proposePerpAction(base({ ...down, btcCandles: [] }));
    expect([unread.code, unread.action.reason]).toEqual(["btc_unread", "The signal points down (7d −3.3%, 14d −6.5%, 30d −13.4%), but BTC's 30d trend could not be read: no new short without it."]);
    expect(proposePerpAction(base({ ...down, btcCandles: bars(DOWN, D0 - DAY) })).code).toBe("btc_unread");
    // Longs never ask BTC; with the filter off nothing does.
    expect(proposePerpAction(base({ btcCandles: [] })).action).toMatchObject({ kind: "OPEN", side: "long" });
    const off = { ...DEFAULT_PERP_CONFIG, shortNeedsBtcDownH: null };
    const open = proposePerpAction(base({ ...down, btcCandles: bars(UP), config: off }));
    expect([open.action.kind, open.action.side, open.reading.btc]).toEqual(["OPEN", "short", null]);
  });

  it("the filter only gates new shorts: an open short stays; a long whose signal flips short closes and says the short waits", () => {
    const short = long({ address: "pos-short", side: "short", liquidationPrice: 89.8, stop: { price: 67, id: "stop" } });
    expect(proposePerpAction(inPosition(short, { candles: bars(DOWN), btcCandles: bars(UP) })).code).toBe("in_position");
    const flip = proposePerpAction(inPosition(long(), { candles: bars(DOWN), btcCandles: bars(UP) }));
    expect([flip.code, flip.action.kind]).toEqual(["signal_flip", "CLOSE"]);
    expect(flip.action.reason).toBe("The signal now points down (7d −3.3%, 14d −6.5%, 30d −13.4%): closing the long; no new short while BTC is up +15.5% over 30d.");
  });

  it("a day the filter refuses is not a change of signal: a stop-out's block on shorts stays until the signal itself changes", () => {
    const blocked = { ...freshPerpState(), startEquityUsd: 104.8, blockedSide: "short" as const, blockedAt: now - DAY };
    const p = proposePerpAction(base({ candles: bars(DOWN), btcCandles: bars(UP), state: blocked }));
    expect([p.code, p.blockedSide]).toEqual(["blocked", "short"]);
    expect(proposePerpAction(base({ candles: bars(MIXED), btcCandles: bars(UP), state: blocked })).blockedSide).toBeNull();
  });

  it("replays October 2026 of the hold-out on the study's closes: refuses the two shorts the backtest's filter refused, opens the rest", () => {
    const fx = JSON.parse(readFileSync(new URL("../../packages/shared/test/fixtures/perp-btc.json", import.meta.url), "utf8")) as {
      times: number[];
      closes: number[];
      btc_closes: number[];
      checks: { index: number; time: string; signal: number; short_refused: boolean }[];
    };
    const sol = fx.times.map((t, k) => ({ t: t * 1000, o: fx.closes[k]!, h: fx.closes[k]!, l: fx.closes[k]!, c: fx.closes[k]! }));
    const btc = fx.times.map((t, k) => ({ t: t * 1000, o: fx.btc_closes[k]!, h: fx.btc_closes[k]!, l: fx.btc_closes[k]!, c: fx.btc_closes[k]! }));
    const got = fx.checks.map((c) => {
      const p = proposePerpAction(
        base({ candles: sol.slice(0, c.index + 1), btcCandles: btc.slice(0, c.index + 1), now: sol[c.index]!.t + H + 5 * 60_000, market: market({ price: fx.closes[c.index]! }) }),
      );
      return `${c.time.slice(5, 10)} ${p.code} ${p.action.side ?? "-"}`;
    });
    const want = fx.checks.map((c) => `${c.time.slice(5, 10)} ${c.signal === 1 ? "open long" : c.signal === 0 ? "flat -" : c.short_refused ? "btc_up -" : "open short"}`);
    expect(got).toEqual(want);
    expect(got.filter((x) => x.includes("btc_up"))).toEqual(["10-19 btc_up -", "10-21 btc_up -"]);
  });

  it("yesterday's open does not count against today", () => {
    expect(proposePerpAction(base({ state: { ...freshPerpState(), opensToday: 1, opensDay: utcDay(now - DAY) } })).code).toBe("open");
  });

  it("in a position: pending first, then exit, the extra position, the loss limit, the stop, the signal", () => {
    const p = long();
    const code = (over: Partial<PerpPolicyInput> = {}, pos = p, stop?: number | null) => {
      const plan = proposePerpAction(inPosition(pos, over, stop === undefined ? (pos.stop?.price ?? null) : stop));
      return [plan.code, plan.action.kind];
    };
    expect(code({ config: { ...DEFAULT_PERP_CONFIG, mode: "exit" }, state: { ...freshPerpState(), pendingSignature: "sig" } })).toEqual(["pending", "HOLD"]);
    expect(code({ config: { ...DEFAULT_PERP_CONFIG, mode: "exit" }, candles: [] })).toEqual(["exit", "CLOSE"]);
    expect(code({ equityUsd: 70, state: { ...freshPerpState(), startEquityUsd: 100 } })).toEqual(["loss_limit", "CLOSE"]);
    expect(code({}, p)).toEqual(["in_position", "HOLD"]);
    expect(code({ candles: bars(MIXED) })).toEqual(["signal_exit", "CLOSE"]);
    expect(code({ candles: bars(DOWN) })).toEqual(["signal_flip", "CLOSE"]);
    expect(proposePerpAction(inPosition(p, { candles: bars(DOWN) })).action.reason).toBe(
      "The signal now points down (7d −3.3%, 14d −6.5%, 30d −13.4%): closing the long; a short can open on a later evaluation.",
    );
  });

  it("two positions: the one the agent does not remember is closed first", () => {
    const short: PerpPositionState = { ...long(), address: "pos-short", side: "short", stop: { price: 67, id: "s2" }, openedAt: now - 2 * H };
    const plan = proposePerpAction(inPosition(long(), { positions: [short, long()] }));
    expect([plan.code, plan.action.kind, plan.position?.address]).toEqual(["extra_position", "CLOSE", "pos-short"]);
  });

  it("a stop crossed while the position is still open closes it at market, even on stale candles", () => {
    const p = long({ stop: null });
    const crossed = { market: market({ price: 52.5 }) };
    expect(proposePerpAction(inPosition(p, crossed, 53)).code).toBe("stop_crossed");
    expect(proposePerpAction(inPosition(p, { ...crossed, now: D0 + 5 * H }, 53)).code).toBe("stop_crossed");
    // The stored stop is the one checked, wherever a resting order sits.
    expect(proposePerpAction(inPosition(long({ stop: { price: 40, id: "s" } }), crossed, 53)).code).toBe("stop_crossed");
  });

  it("no stop resting: set it at the stored stop, or one recomputed from the entry; close once it has been missing 10 minutes", () => {
    const p = long({ stop: null });
    const set = proposePerpAction(inPosition(p, { state: { ...freshPerpState(), startEquityUsd: 104.8, stopMissingSince: now } }, 53));
    expect(set.action).toMatchObject({ kind: "SET_STOP", side: "long", stopPrice: 53, entryPrice: 60 });
    expect(set.position?.address).toBe("pos-long");
    const recomputed = proposePerpAction(inPosition(p, {}, null));
    expect(recomputed.action.stopPrice).toBeCloseTo(60 * (1 - STOP_PCT / 100), 9);
    const late = proposePerpAction(inPosition(p, { state: { ...freshPerpState(), startEquityUsd: 104.8, stopMissingSince: now - PERP_STOP_GRACE_MS } }, 53));
    expect([late.code, late.action.kind]).toEqual(["stop_missing", "CLOSE"]);
  });

  it("stale or missing candles never close a position: no change on a missing signal", () => {
    const stale = proposePerpAction(inPosition(long(), { candles: bars(MIXED), now: D0 + 3 * H + 30 * 60_000 }));
    expect([stale.code, stale.action.kind]).toEqual(["stale_signal", "HOLD"]);
    expect(proposePerpAction(inPosition(long(), { candles: [] })).code).toBe("no_candles");
  });

  it("reads the signal, σ and readings at the 00:00 bar, never at a later bar", () => {
    // Up to the 00:00 bar every trend points up; the five bars after it fall 20%.
    const c = closes([
      [1000, 0.0002],
      [5, -0.045],
    ]);
    expect(perpTrendSignal(c, KS, "all")).toBe(-1); // the newest bar would say short
    expect(perpTrendSignal(c, KS, "all", 999)).toBe(1);
    const p = proposePerpAction(base({ candles: bars(c, D0 + 5 * H), now: D0 + 6 * H + 5 * 60_000 }));
    expect(p.reading).toMatchObject({ barAt: D0, signal: 1, stale: false });
    expect(p.action).toMatchObject({ kind: "OPEN", side: "long" });
    expect(p.stopPct).toBeCloseTo(STOP_PCT, 9); // σ of the week before the bar, not of the fall after it
  });

  describe("after a stop-out, the engine's block", () => {
    const blocked = (blockedAt: number) => ({ ...freshPerpState(), startEquityUsd: 104.8, blockedSide: "long" as const, blockedAt });

    it("clears on the same bar when the signal already points elsewhere, and the other side opens", () => {
      const p = proposePerpAction(base({ candles: bars(DOWN), state: blocked(now - 5 * 60_000) }));
      expect([p.blockedSide, p.action.kind, p.action.side]).toEqual([null, "OPEN", "short"]);
    });

    it("holds while every decision bar since the stop-out still says the same side", () => {
      const p = proposePerpAction(base({ candles: bars(UP, D0 + DAY), now: D0 + DAY + H + 5 * 60_000, state: blocked(D0 + 5 * H) }));
      expect([p.blockedSide, p.code]).toEqual(["long", "blocked"]);
    });

    it("clears at a decision bar the agent missed: flat the day after the stop-out, long again the day after that", () => {
      // The day after the stop-out (D0 + 1d) the 7d trend dips under: flat. A day later it is long again.
      const c = closes([
        [952, 0.0005],
        [24, -0.006],
        [24, 0.008],
      ]);
      expect(perpTrendSignal(c, KS, "all", 975)).toBe(0); // the D0 + 1d bar
      expect(perpTrendSignal(c, KS, "all", 999)).toBe(1); // the D0 + 2d bar
      const p = proposePerpAction(base({ candles: bars(c, D0 + 2 * DAY), now: D0 + 2 * DAY + H + 5 * 60_000, state: blocked(D0 + 5 * H) }));
      expect([p.blockedSide, p.action.kind, p.action.side]).toEqual([null, "OPEN", "long"]);
    });
  });

  it("every OPEN on a fresh account passes validatePerpAction once quoted (equities, stops, sides, leverage, wallets)", async () => {
    let opens = 0;
    let holds = 0;
    for (const price of [30, 150]) {
      const venue = new MockPerpVenue({ price });
      for (const usdc of [12, 25, 40, 60, 100, 150, 400, 2000])
        for (const a of [0.002, 0.005, 0.008, 0.0115]) // stops of 6% (the minimum), 7.3%, 11.8%, 15% (the maximum)
          for (const mu of [0.0002, -0.0002])
            for (const leverage of [1.1, 2, 3])
              for (const localWallet of [true, false])
                for (const maxPositionUsd of [100, 1000]) {
                  const config = PerpConfig.parse({ ...DEFAULT_PERP_CONFIG, leverage, maxPositionUsd });
                  const balances = { usdc, sol: 0.1 };
                  const equityUsd = perpEquityUsd(balances, [], price);
                  const input = base({
                    config,
                    market: market({ price }),
                    balances,
                    equityUsd,
                    candles: bars(closes([[1000, mu]], a)),
                    state: { ...freshPerpState(), startEquityUsd: equityUsd },
                    localWallet,
                  });
                  const plan = proposePerpAction(input);
                  if (plan.action.kind !== "OPEN") {
                    expect(plan.code).toBe("under_min_collateral");
                    holds++;
                    continue;
                  }
                  const quote = await venue.quoteOpen(OWNER, perpOpenRequest(config, plan.action));
                  const action = perpWithQuote(plan, quote);
                  const g = validatePerpAction(action, {
                    config,
                    paused: false,
                    localWallet,
                    now,
                    opensToday: 0,
                    pendingTx: false,
                    equityUsd,
                    startEquityUsd: equityUsd,
                    signalAgeMs: plan.reading.ageMs,
                    markPrice: price,
                    oraclePrice: price,
                  });
                  expect({ usdc, a, mu, leverage, localWallet, maxPositionUsd, violations: g.violations }).toEqual({ usdc, a, mu, leverage, localWallet, maxPositionUsd, violations: [] });
                  expect(perpStopDistancePct(action.entryPrice!, action.side!, action.stopPrice)).toBeCloseTo(plan.stopPct!, 9);
                  opens++;
                }
    }
    expect(opens).toBeGreaterThan(500);
    expect(holds).toBeGreaterThan(20);
  });
});

// ---- the whole evaluation on the mock venue --------------------------------------------------------

let clock: number;
let venue: MockPerpVenue;
let candles: MockCandles;
let state: PerpEvalState;
let receipts: PerpReceiptFields[];
let standDowns: { reason: string; status: string; note: string }[];
/** Pyth's SOL as a multiple of the venue's mark; null for no fresh Pyth price. */
let pythSkew: number | null;

const signer = { secretKey: new Uint8Array(64), publicKey: OWNER };
const st = () => state.perp!;
const onVenue = () => venue.positions(OWNER, "SOL-PERP");
const wallet = () => venue.balances(OWNER);

/** One evaluation; returns the receipts it wrote, after checking that everything it wrote would open. */
async function run(over: { config?: Partial<PerpConfig>; intervalMs?: number; localWallet?: boolean } = {}): Promise<PerpReceiptFields[]> {
  const before = receipts.length;
  await evaluatePerp(
    {
      accountId: "acct",
      config: PerpConfig.parse({ ...DEFAULT_PERP_CONFIG, ...over.config }),
      state,
      now: clock,
      intervalMs: over.intervalMs ?? 0,
      signer,
      addReceipt: (r) => void receipts.push(r),
      standDown: (reason, status, note) => void standDowns.push({ reason, status, note }),
    },
    { venue, candles, localWallet: over.localWallet ?? true, oracle: new MockUsdOracle(async () => (pythSkew === null ? {} : { SOL: (await venue.market("SOL-PERP")).price * pythSkew })) },
  );
  // The sealed state, each receipt's perp part and the dashboard summary must parse where they are opened.
  PerpState.parse(state.perp);
  const out = receipts.slice(before);
  for (const r of out) {
    if (r.perp) PerpReceipt.parse(r.perp);
    expect((r.note ?? "").length).toBeLessThanOrEqual(500);
  }
  if (st().summary) PerpPositionSummary.parse(st().summary);
  return out;
}

beforeEach(() => {
  clock = D0 + H + 5 * 60_000; // 01:05 UTC
  venue = new MockPerpVenue({ price: 60, now: () => clock });
  venue.fund(OWNER, { usdc: 100, sol: 0.1 });
  candles = new MockCandles();
  candles.setCloses(UP, D0);
  state = { lastEvalAt: null, consecutiveFailed: 0, consecutiveBlocked: 0 };
  receipts = [];
  standDowns = [];
  pythSkew = 1;
});

describe("evaluatePerp on the mock venue", () => {
  it("no open while Pyth has no fresh price or disagrees with the mark: holds once, never stands down", async () => {
    pythSkew = null;
    const [r] = await run();
    expect(r).toMatchObject({ status: "hold", perp: { action: "HOLD" } });
    expect(r!.perpViolations).toBeUndefined();
    expect(r!.note).toMatch(/^Pyth has no fresh SOL price to check the venue's price against\. Holding: no new position until the prices agree\.$/);
    for (let k = 0; k < PERP_STAND_DOWN_AFTER_BLOCKED + 2; k++) {
      clock += 60_000;
      expect(await run()).toEqual([]); // said once
    }
    // Pyth 2% under the venue: the mark and the quoted entry are both refused, said once again.
    pythSkew = 0.98;
    clock += 60_000;
    const [off] = await run();
    expect(off!.note).toMatch(/mark price is 2\.04% from Pyth's .* quoted entry price is 2\.05% from Pyth's/);
    expect(standDowns).toEqual([]);
    expect(state.consecutiveBlocked).toBe(0);
    expect(await onVenue()).toEqual([]);
    // Back within 1%: it opens.
    pythSkew = 1.005;
    clock += 60_000;
    expect((await run())[0]!.perp).toMatchObject({ action: "OPEN", side: "long" });
  });

  it("a position still closes when Pyth has no fresh price", async () => {
    await run();
    expect(await onVenue()).toHaveLength(1);
    pythSkew = null;
    clock = D0 + DAY + H + 5 * 60_000;
    candles.setCloses(DOWN, D0 + DAY);
    const [closed] = await run();
    expect(closed).toMatchObject({ status: "submitted", perp: { action: "CLOSE", side: "long" } });
    expect(await onVenue()).toEqual([]);
  });

  it("opens with its stop resting on the venue, holds quietly, and closes when the signal flips", async () => {
    const [opened] = await run();
    expect(opened).toMatchObject({ status: "submitted", intentHash: expect.stringMatching(/^mock-sig/), perp: { action: "OPEN", side: "long", signal: 1, engine: "rules" } });
    const [pos] = await onVenue();
    expect(pos!.side).toBe("long");
    // The stop rides with the open, 11.76% under the quoted entry, and the state remembers it.
    expect(pos!.stop!.price).toBeCloseTo(pos!.entryPrice * (1 - STOP_PCT / 100), 9);
    expect(st().position).toMatchObject({ address: pos!.address, side: "long", stopPrice: pos!.stop!.price });
    expect(st()).toMatchObject({ opensToday: 1, opensDay: "2026-12-27", startEquityUsd: expect.closeTo(104.8, 6), signal: 1, signalBarAt: D0 });
    const r = opened!.perp!;
    expect((r.sizeUsd * (STOP_PCT + 0.24)) / 100).toBeLessThanOrEqual(5);
    expect(r.collateralUsd).toBeCloseTo(r.sizeUsd / 2, 9);
    expect(r.brief).toMatch(/^Opened a 2\.0x long of \$41\.\d\d with \$20\.\d\d collateral at \$60\.01; stop \$52\.\d\d \(11\.8% away\), liquidation \$30\.\d\d\./);
    expect(r.brief).toMatch(/ All the trends point up \(7d \+3\.4%, 14d \+7\.0%, 30d \+15\.5%\), sized so a stop-out loses at most 5% of \$100\.00\.$/);
    expect((await wallet()).usdc).toBeCloseTo(100 - r.collateralUsd, 9);
    expect(st().summary).toMatchObject({ venue: "mock", wallet: OWNER, side: "long", stopPrice: pos!.stop!.price, readings: [expect.closeTo(0.0342, 3), expect.closeTo(0.0695, 3), expect.closeTo(0.1548, 3)] });

    // In the position: one hold receipt, then silence while nothing changes.
    clock += 5 * 60_000;
    expect((await run()).map((x) => [x.status, x.perp?.action])).toEqual([["hold", "HOLD"]]);
    clock += 5 * 60_000;
    expect(await run()).toEqual([]);

    // The next day's decision bar reads short: close now, and the short opens on a later evaluation.
    clock = D0 + DAY + H + 5 * 60_000;
    candles.setCloses(DOWN, D0 + DAY);
    const [closed] = await run();
    expect(closed).toMatchObject({ status: "submitted", perp: { action: "CLOSE", side: "long", signal: -1 } });
    expect(closed!.perp!.brief).toMatch(/^Closed the long of \$41\.\d\d, P&L −\$0\.\d\d\. The signal now points down \(7d −3\.3%, 14d −6\.5%, 30d −13\.4%\): closing the long; a short can open on a later evaluation\.$/);
    expect(await onVenue()).toEqual([]);
    expect(st().position).toBeNull();
    // The trade's P&L counts every fee: the wallet is back to $100 plus exactly that.
    expect(st().realizedPnlUsd).toBeCloseTo(closed!.perp!.pnlUsd!, 9);
    expect((await wallet()).usdc).toBeCloseTo(100 + st().realizedPnlUsd, 6);
    expect(st().borrowPaidUsd).toBeGreaterThan(0);
    clock += 5 * 60_000;
    const [short] = await run();
    expect(short!.perp).toMatchObject({ action: "OPEN", side: "short", signal: -1 });
    expect((await onVenue())[0]!.stop!.price).toBeGreaterThan(60);
  });

  it("a stop-out blocks the same side until the held signal is something else", async () => {
    await run();
    const [pos] = await onVenue();
    venue.setPrice(pos!.stop!.price - 0.5); // through the stop: it fires on the venue
    clock += 5 * 60_000;
    const out = await run();
    // The stop filled on the venue: filed with the trades, not folded among the holds.
    expect(out.map((x) => [x.status, x.perp?.action, x.perp?.event])).toEqual([
      ["submitted", "CLOSE", "stop_out"],
      ["hold", "HOLD", undefined],
    ]);
    expect(out[0]!.perp!.brief).toMatch(/^The stop closed the long at \$52\.\d\d, P&L −\$5\.\d\d\. No new long until the signal changes\.$/);
    expect(out[1]!.note).toBe("The stop closed the last long: no new long until the signal changes.");
    expect(st()).toMatchObject({ blockedSide: "long", position: null });
    // About the 5% risk budget lost, stop slip included.
    expect(st().realizedPnlUsd).toBeLessThan(-5);
    expect(st().realizedPnlUsd).toBeGreaterThan(-5.6);

    // The next day still reads long: still blocked, and nothing new to say.
    venue.setPrice(60);
    clock = D0 + DAY + H + 5 * 60_000;
    candles.setCloses(UP, D0 + DAY);
    expect(await run()).toEqual([]);
    expect([st().blockedSide, (await onVenue()).length]).toEqual(["long", 0]);
    // The day after reads flat: the block clears.
    clock += DAY;
    candles.setCloses(MIXED, D0 + 2 * DAY);
    expect((await run()).map((x) => x.note)).toEqual(["The trends do not all agree (7d −3.3%, 14d −4.1%, 30d +16.2%), so the agent stays flat."]);
    expect(st().blockedSide).toBeNull();
    // Long again: it opens.
    clock += DAY;
    candles.setCloses(UP, D0 + 3 * DAY);
    expect((await run())[0]!.perp).toMatchObject({ action: "OPEN", side: "long" });
  });

  it("a failed open leaves the funds in the wallet and no position in the state; the next evaluation opens", async () => {
    venue.failNext = ["open"];
    const [r] = await run();
    expect(r).toMatchObject({ status: "failed", note: "mock: open failed", perp: { action: "OPEN", side: "long" } });
    expect(r!.perp!.brief).toMatch(/^Open failed; the USDC stays in the wallet\./);
    expect(await wallet()).toEqual({ usdc: 100, sol: 0.1 });
    expect(await onVenue()).toEqual([]);
    expect(st()).toMatchObject({ position: null, opensToday: 0 });
    expect(state.consecutiveFailed).toBe(1);
    clock += 5 * 60_000;
    expect((await run()).map((x) => [x.status, x.perp?.action])).toEqual([["submitted", "OPEN"]]);
    expect(state.consecutiveFailed).toBe(0);
  });

  it("a transaction still in flight blocks every action until it confirms", async () => {
    const realOpen = venue.open.bind(venue);
    venue.open = async (...args) => ({ ...(await realOpen(...args)), settled: false });
    let status: "pending" | "confirmed" = "pending";
    venue.signatureStatus = async () => status;
    await run();
    expect(st()).toMatchObject({ pendingSignature: expect.stringMatching(/^mock-sig/), pendingAction: "OPEN" });
    // The signal now reads flat, so a close would be due: the unconfirmed open blocks it.
    candles.setCloses(MIXED, D0);
    clock += 60_000; // inside the 3-minute pending timeout
    expect((await run()).map((x) => x.perp?.brief)).toEqual(["Waiting for the last transaction to confirm."]);
    expect(await onVenue()).toHaveLength(1);
    status = "confirmed";
    clock += 60_000;
    const out = await run();
    expect(st()).toMatchObject({ pendingSignature: null, pendingAction: null });
    expect(out.map((x) => [x.status, x.perp?.action])).toEqual([["submitted", "CLOSE"]]);
  });

  it("an open that never lands is forgotten without a close event", async () => {
    const realOpen = venue.open.bind(venue);
    venue.open = async (...args) => {
      const r = await realOpen(...args);
      const [p] = await onVenue();
      await venue.close(signer, p!); // as if the transaction had failed on chain: the funds come back
      return { ...r, settled: false };
    };
    venue.signatureStatus = async () => "failed";
    await run();
    expect(st().pendingAction).toBe("OPEN");
    clock += 60_000;
    venue.open = realOpen; // the next open lands
    const out = await run();
    expect(out.map((x) => x.perp?.event)).toEqual([undefined]);
    expect(out[0]!.perp!.action).toBe("HOLD"); // today's open was used by the one that failed on chain
    expect(state.consecutiveFailed).toBe(1);
    expect(st().position).toBeNull();
  });

  it("an open that lands without its stop gets one at once; nothing more is due until the interval", async () => {
    venue.dropNextStop = true;
    const every15 = { intervalMs: 15 * 60_000 };
    await run(every15);
    expect((await onVenue())[0]!.stop).toBeNull();
    expect(st().stopMissingSince).toBe(clock);
    clock += 60_000; // the next tick, well inside the 15-minute interval
    const [set] = await run(every15);
    expect(set).toMatchObject({ status: "submitted", perp: { action: "SET_STOP", side: "long" } });
    expect(set!.perp!.stopPrice).toBeCloseTo(st().position!.stopPrice!, 9);
    expect(set!.perp!.brief).toMatch(/^Placed the stop at \$52\.\d\d, 11\.8% from the \$60\.01 entry: none was resting on the venue\.$/);
    expect((await onVenue())[0]!.stop!.price).toBeCloseTo(st().position!.stopPrice!, 9);
    expect(st().stopMissingSince).toBeNull();
    clock += 60_000;
    expect(await run(every15)).toEqual([]);
  });

  it("a stop that cannot be set closes the position once it has been missing for 10 minutes", async () => {
    venue.dropNextStop = true;
    await run();
    const since = clock;
    venue.failNext = ["setStop"];
    clock += 5 * 60_000;
    expect((await run()).map((x) => [x.status, x.perp?.action])).toEqual([["failed", "SET_STOP"]]);
    expect(receipts.at(-1)!.perp!.brief).toMatch(/^Placing the stop failed; the position has no stop yet\./);
    expect(state.consecutiveFailed).toBe(0); // bounded by the grace period: the close after it counts
    clock = since + PERP_STOP_GRACE_MS;
    const [closed] = await run();
    expect(closed).toMatchObject({ status: "submitted", perp: { action: "CLOSE" } });
    expect(closed!.perp!.brief).toMatch(/No stop has rested on the venue for 10 minutes: closing the position\.$/);
    expect(await onVenue()).toEqual([]);
  });

  it("a stop crossed with no order resting closes at market", async () => {
    venue.dropNextStop = true;
    await run();
    venue.setPrice(st().position!.stopPrice! - 0.2);
    clock += 60_000;
    const [closed] = await run();
    expect(closed).toMatchObject({ status: "submitted", perp: { action: "CLOSE" } });
    expect(closed!.perp!.brief).toMatch(/through the \$52\.\d\d stop but the position is still open: closing at market\.$/);
    expect(await onVenue()).toEqual([]);
  });

  it("the loss limit closes the position, then stands the agent down", async () => {
    await run();
    st().startEquityUsd = 150; // as if equity had fallen from $150 to about $105: over 25% under
    clock += 5 * 60_000;
    expect((await run()).map((x) => [x.status, x.perp?.action])).toEqual([["submitted", "CLOSE"]]);
    expect(await onVenue()).toEqual([]);
    expect(standDowns).toEqual([
      { reason: "drawdown", status: "paused_drawdown", note: expect.stringMatching(/^Equity \$104\.\d\d is 25% or more under the first funded \$150\.00, so the agent closed the position and stood down\./) },
    ]);
    // Resumed while still under the limit: it stays out and stands down again, with one note.
    clock += 5 * 60_000;
    expect(await run()).toEqual([]);
    expect(standDowns.map((s) => s.note)).toEqual([expect.anything(), expect.stringMatching(/stays out and stood down/)]);
    expect(await onVenue()).toEqual([]);
  });

  it("exit mode closes at once, inside the interval, and then holds", async () => {
    const every15 = { intervalMs: 15 * 60_000 };
    await run(every15);
    clock += 60_000;
    expect((await run({ ...every15, config: { mode: "exit" } })).map((x) => [x.status, x.perp?.action])).toEqual([["submitted", "CLOSE"]]);
    expect(await onVenue()).toEqual([]);
    clock += 15 * 60_000;
    expect((await run({ ...every15, config: { mode: "exit" } })).map((x) => x.perp?.brief)).toEqual(["Exit requested and no position is open."]);
  });

  it("holds, never opens, while the collateral would be under Jupiter's $10 minimum", async () => {
    venue.fund(OWNER, { usdc: 15, sol: 0.1 });
    const [r] = await run();
    expect(r).toMatchObject({ status: "hold", perp: { action: "HOLD" } });
    expect(r!.note).toBe("At a 11.8% stop the risk budget allows $4.08 of collateral, under the $10.00 minimum: fund the wallet to open.");
    expect(await onVenue()).toEqual([]);
    // Equity in SOL but no USDC to post: the same hold, saying what to fund.
    venue.fund(OWNER, { usdc: 0, sol: 2 });
    clock += 5 * 60_000;
    state.perp!.lastHoldCode = null;
    expect((await run())[0]!.note).toBe("The wallet holds $0.00 of USDC, under the $10.00 minimum collateral: fund it with USDC to open.");
  });

  it("one open a day: a position closed outside the agent is not re-opened until tomorrow", async () => {
    await run();
    const [pos] = await onVenue();
    await venue.close(signer, pos!); // closed by hand, elsewhere
    clock += 5 * 60_000;
    const out = await run();
    expect(out.map((x) => [x.perp?.action, x.perp?.event ?? x.status])).toEqual([
      ["CLOSE", "closed_elsewhere"],
      ["HOLD", "hold"],
    ]);
    expect(out[0]!.perp!.brief).toBe("The long was closed outside the agent; the agent follows the chain.");
    expect(out[1]!.note).toBe("1 of 1 opens used today.");
    expect(st().blockedSide).toBeNull();
    clock = D0 + DAY + H + 5 * 60_000;
    candles.setCloses(UP, D0 + DAY);
    expect((await run())[0]!.perp).toMatchObject({ action: "OPEN", side: "long" });
  });

  it("stale candles hold: no open, and no exit on the signal until it is fresh again", async () => {
    clock = D0 + 3 * H + 30 * 60_000; // the newest candle closed 2.5 h ago
    expect((await run()).map((x) => x.note)).toEqual(["The newest candle is 2.5 h old, so the agent holds: no change on a stale signal."]);
    expect(await onVenue()).toEqual([]);

    // In a position: a stale flat reading does not close it; the next fresh one does.
    clock = D0 + DAY + H + 5 * 60_000;
    candles.setCloses(UP, D0 + DAY);
    expect((await run())[0]!.perp!.action).toBe("OPEN");
    candles.setCloses(MIXED, D0 + DAY);
    clock = D0 + DAY + 3 * H + 30 * 60_000;
    expect((await run()).map((x) => x.note)).toEqual(["The newest candle is 2.5 h old: holding the long, no change on a stale signal."]);
    expect(await onVenue()).toHaveLength(1);
    clock = D0 + 2 * DAY + H + 5 * 60_000;
    candles.setCloses(MIXED, D0 + 2 * DAY);
    expect((await run()).map((x) => x.perp?.action)).toEqual(["CLOSE"]);
  });

  it("reads the day's signal on the 00:00 UTC bar and holds it as later bars arrive", async () => {
    // Every trend points up at the 00:00 bar; the bars after it fall hard.
    const fall = (n: number) =>
      closes([
        [1000, 0.0002],
        [n, -0.045],
      ]);
    candles.setCloses(fall(5), D0 + 5 * H);
    clock = D0 + 6 * H + 5 * 60_000;
    const [r] = await run();
    expect(r!.perp).toMatchObject({ action: "OPEN", side: "long", signal: 1 });
    expect(st().signalBarAt).toBe(D0);
    expect(perpStopDistancePct(r!.perp!.entryPrice!, "long", r!.perp!.stopPrice)).toBeCloseTo(STOP_PCT, 6);
    candles.setCloses(fall(12), D0 + 12 * H);
    clock = D0 + 13 * H + 5 * 60_000;
    expect((await run()).map((x) => x.perp?.action)).toEqual(["HOLD"]);
    expect([st().signal, st().signalBarAt, (await onVenue()).length]).toEqual([1, D0, 1]);
  });

  it("an open whose liquidation sits inside twice the stop holds once, with the limit's reason, and never stands down", async () => {
    // 5x with a 15% stop: liquidation is about 19.6% away, under 2 × 15%. validatePerpAction refuses
    // it (perp_liq_buffer); nothing changes until the leverage or the stop bounds do, so it holds.
    venue.fund(OWNER, { usdc: 1000, sol: 0.1 });
    candles.setCloses(closes([[1000, 0.0002]], 0.0115), D0);
    const five = { config: { leverage: 5, maxPositionUsd: 1000 }, localWallet: false };
    const [r] = await run(five);
    expect(r).toMatchObject({ status: "hold", perp: { action: "HOLD" } });
    expect(r!.perpViolations).toBeUndefined();
    expect(r!.note).toMatch(/liquidation/i);
    expect(r!.note).toMatch(/Holding: lower the leverage or the stop bounds to open\.$/);
    expect(await onVenue()).toEqual([]);
    for (let k = 0; k < PERP_STAND_DOWN_AFTER_BLOCKED + 2; k++) {
      clock += 60_000;
      expect(await run(five)).toEqual([]); // said once
    }
    expect(standDowns).toEqual([]);
    expect(state.consecutiveBlocked).toBe(0);
    expect(await onVenue()).toEqual([]);
  });

  it("when the address read changes (a dry run's PERP_SIMULATE_AS, then live), the perp state starts again", async () => {
    await run();
    expect(st().readsAs).toBe(OWNER);
    // As a dry run would leave it: another address read, its larger equity as the baseline, an open counted.
    const DRY = "Ag28fGtwtpnqassHURUBsQ1WfiyaWWzDDNs4Q28qHRjv";
    Object.assign(st(), { readsAs: DRY, startEquityUsd: 5000, opensToday: 1, opensDay: new Date(clock).toISOString().slice(0, 10), position: null });
    clock += DAY;
    const out = await run();
    expect(out[0]!.note).toBe(`Now reading ${OWNER} instead of ${DRY}: the record of positions, today's opens and the loss limit's baseline start again.`);
    expect(standDowns).toEqual([]); // 5000 → ~100 is not a 98% loss: that baseline was never this wallet's
    expect(st().readsAs).toBe(OWNER);
    expect(st().startEquityUsd).toBeGreaterThan(90);
    expect(st().startEquityUsd).toBeLessThan(110);
  });

  it("when the venue changes (the mock run, then the Jupiter dry run on the same wallet), the perp state starts again", async () => {
    await run(); // on the mock: a position, an open counted today, about $100 as the baseline
    expect(st().venue).toBe("mock");
    expect(st().position).not.toBeNull();
    expect(st().startEquityUsd).toBeGreaterThan(90);
    // The same wallet address on Jupiter, where it holds nothing.
    venue = new MockPerpVenue({ price: 60, now: () => clock });
    (venue as unknown as { kind: string }).kind = "jupiter";
    clock += 60_000;
    const out = await run();
    expect(out[0]!.note).toBe("Now on Jupiter instead of the mock venue: the record of positions, today's opens and the loss limit's baseline start again.");
    expect(standDowns).toEqual([]); // $100 → $0 is no loss: that baseline was the mock's
    expect(st().venue).toBe("jupiter");
    expect(st().readsAs).toBe(OWNER);
    expect(st().position).toBeNull(); // no mock position reported as closed on Jupiter
    expect(out.some((r) => r.perp?.event !== undefined)).toBe(false);
    expect(st().startEquityUsd).toBeNull(); // unfunded: no baseline until $10 arrives
    expect(st().opensToday).toBe(0);
  });

  it("a state sealed before the venue was kept counts as the mock's", async () => {
    await run();
    Object.assign(st(), { venue: null });
    clock += 60_000;
    expect((await run()).some((r) => (r.note ?? "").startsWith("Now on"))).toBe(false); // still the mock: nothing starts again
    expect(st().venue).toBe("mock");
    expect(st().position).not.toBeNull();
  });

  it("a venue that refuses this machine on location stands the agent down, with no action", async () => {
    venue.refused = "Jupiter refused this location (HTTP 451). The agent stops and does not route around it.";
    expect(await run()).toEqual([]);
    expect(standDowns).toEqual([{ reason: "blocked", status: "paused_blocked", note: expect.stringMatching(/^Jupiter refused this location/) }]);
    expect(await onVenue()).toEqual([]);
  });

  it("the BTC short filter on the mock venue: reads BTC only when on, carries its reading, and opens the short once BTC turns down", async () => {
    const asked: string[] = [];
    const hourly = candles.hourly.bind(candles);
    candles.hourly = (bars, now, symbol) => {
      asked.push(symbol ?? "SOLUSDT");
      return hourly(bars, now, symbol);
    };
    candles.setCloses(DOWN, D0);
    candles.setCloses(UP, D0, "BTCUSDT");
    const [refused] = await run();
    expect(refused).toMatchObject({ status: "hold", perp: { action: "HOLD", signal: -1, btc: { lookbackH: 720, ret: expect.closeTo(0.1548, 3) } } });
    expect(refused!.note).toBe("The signal points down (7d −3.3%, 14d −6.5%, 30d −13.4%), but BTC is up +15.5% over 30d: no new short while it is.");
    expect(st().summary!.btc).toEqual({ lookbackH: 720, ret: expect.closeTo(0.1548, 3) });
    expect(asked).toEqual(["SOLUSDT", "BTCUSDT"]);
    expect(await onVenue()).toEqual([]);
    clock += 5 * 60_000;
    expect(await run()).toEqual([]); // said once
    // The next decision bar: still short, BTC now down. The refused short is asked again, and opens.
    clock = D0 + DAY + H + 5 * 60_000;
    candles.setCloses(DOWN, D0 + DAY);
    candles.setCloses(DOWN, D0 + DAY, "BTCUSDT");
    const [opened] = await run();
    expect(opened!.perp).toMatchObject({ action: "OPEN", side: "short", btc: { lookbackH: 720, ret: expect.closeTo(-0.134, 3) } });
    // BTC turning up again leaves the open short alone.
    clock = D0 + 2 * DAY + H + 5 * 60_000;
    candles.setCloses(DOWN, D0 + 2 * DAY);
    candles.setCloses(UP, D0 + 2 * DAY, "BTCUSDT");
    await run();
    expect((await onVenue()).map((p) => p.side)).toEqual(["short"]);
    // Off: BTC is never read, and receipts carry no reading.
    asked.length = 0;
    state = { lastEvalAt: null, consecutiveFailed: 0, consecutiveBlocked: 0 };
    await run({ config: { shortNeedsBtcDownH: null, mode: "exit" } });
    expect(asked).toEqual(["SOLUSDT"]);
  });

  it("a position the agent does not know is adopted: its stop is recomputed from the entry and set", async () => {
    // Opened before the state existed (a reset), and with no stop on it.
    venue.dropNextStop = true;
    const q = await venue.quoteOpen(OWNER, { market: "SOL-PERP", side: "long", collateralUsd: 20, leverage: 2, stopPrice: 50, maxSlippageBps: 100 });
    await venue.open(signer, { market: "SOL-PERP", side: "long", collateralUsd: 20, leverage: 2, stopPrice: 50, maxSlippageBps: 100 }, q);
    const [set] = await run();
    expect(set!.perp).toMatchObject({ action: "SET_STOP", side: "long" });
    expect(set!.perp!.stopPrice).toBeCloseTo(q.entryPrice * (1 - STOP_PCT / 100), 9);
    expect(st().position).toMatchObject({ side: "long", openFeesUsd: 0 });
  });
});
