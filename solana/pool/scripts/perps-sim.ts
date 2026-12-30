// Is the leverage pool safe when many positions must be liquidated at once? (Perps M2)
//
//   agent/node_modules/.bin/tsx solana/pool/scripts/perps-sim.ts [--data DIR] [--json FILE]
//
// Replays every minute of SOL, BTC and ETH since September 2020 (Binance's public archive, about 430 MB,
// downloaded once into DIR) and the worst days second by second. The rules are packages/shared/src/perps.ts.
//
//   1. gap      after a position becomes liquidatable, how far has the price ever moved against it in the
//               next N seconds? Past the maintenance margin, the collateral no longer covers the loss.
//   2. crowd    everyone on one side at the same entry, placed where that day's move hurts most. The
//               cluster closes one position every few seconds. How much loss is left uncovered?
//   3. sizes    the same with unequal positions: closing the largest first against first come, first served
//   4. pool     each year with a one-sided crowd at the utilization limit: does the reserve always cover
//               what it owes, and what do LPs make or lose against simply holding the reserve?
//
// An uncovered loss is money the LPs should have won and didn't. It never takes the reserve below what it
// owes other traders: a payout is floored at zero, and every possible profit is locked when a position opens.
//
// Not modelled: Pyth differs from Binance's last trade and is usually smoother; a confidence too wide to
// liquidate on; a halted Solana or Arcium cluster; other computations sharing the queue.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as P from "../../../packages/shared/src/perps";

const arg = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const DIR = arg("--data") ?? path.join(os.homedir(), ".cache", "shadegpt-perps-sim");
const COINS = ["SOL", "BTC", "ETH"] as const;
const FROM = Date.UTC(2020, 8, 1);
/** The last complete month in the archive when this was written. */
const TO = Date.UTC(2026, 11, 1);
const MIN = 60_000;
const DAY = 86_400_000;
const MARGINS = [500, 750, 1000];
/** From a price moving to the first liquidation landing: the keeper's 1.5 s loop, about 2 s to post, 3 s to run. */
const FIRST_SECS = 7;
/** Seconds per liquidation after that: 3 fits what the keeper took on localnet (8 in 27.5 s); devnet may be slower. */
const EACH_SECS = [3, 5];

// ---- data ---------------------------------------------------------------------------------------

interface Bars {
  start: number;
  stepMs: number;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
}

function download(urls: string[]) {
  const missing = urls.filter((u) => !fs.existsSync(path.join(DIR, path.basename(u))));
  if (missing.length === 0) return;
  console.error(`downloading ${missing.length} files…`);
  // To a temporary name first, so an interrupted run leaves no half file behind.
  execFileSync("xargs", ["-P", "12", "-I", "{}", "sh", "-c", 'f=$(basename "$1"); curl -sf -m 120 -o "$f.part" "$1" && mv "$f.part" "$f"', "_", "{}"], { cwd: DIR, input: missing.join("\n"), stdio: ["pipe", "inherit", "inherit"] });
}

/** Klines (time, open, high, low, close, …) on a fixed grid. Missing bars repeat the last close. */
function load(files: string[], start: number, end: number, stepMs: number): Bars {
  const n = Math.round((end - start) / stepMs);
  const [high, low, close] = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  for (const f of files) {
    const csv = execFileSync("unzip", ["-p", path.join(DIR, f)], { maxBuffer: 1 << 30 });
    let i = 0;
    /** The next number, exact enough for prices, without making strings for ten million rows. */
    const num = () => {
      let v = 0;
      let scale = 0;
      for (; csv[i] !== 44 && csv[i] !== 10; i++) {
        if (csv[i] === 46) scale = 1;
        else {
          v = v * 10 + (csv[i]! - 48);
          scale *= 10;
        }
      }
      i++;
      return scale > 1 ? v / scale : v;
    };
    while (i < csv.length) {
      if (csv[i]! < 48 || csv[i]! > 57) {
        i = csv.indexOf(10, i) + 1 || csv.length; // a header row
        continue;
      }
      let t = num();
      if (t > 1e14) t /= 1000; // microseconds since 2025
      num();
      const k = Math.round((t - start) / stepMs);
      const [h, l, c] = [num(), num(), num()];
      if (k >= 0 && k < n) [high[k], low[k], close[k]] = [h, l, c];
      i = csv.indexOf(10, i) + 1 || csv.length;
    }
  }
  for (let k = 1; k < n; k++) if (close[k] === 0) high[k] = low[k] = close[k] = close[k - 1]!;
  return { start, stepMs, high, low, close };
}

const monthly = (coin: string) => {
  const out: string[] = [];
  for (let d = new Date(FROM); +d < TO; d.setUTCMonth(d.getUTCMonth() + 1)) out.push(`${coin}USDT-1m-${d.toISOString().slice(0, 7)}.zip`);
  return out;
};
const url = (f: string) => {
  const [pair, step, y, m, d] = f.replace(".zip", "").split("-");
  return `https://data.binance.vision/data/spot/${d ? "daily" : "monthly"}/klines/${pair}/${step}/${[pair, step, y, m, ...(d ? [d] : [])].join("-")}.zip`;
};

// ---- 1. gap ---------------------------------------------------------------------------------------

type Side = "long" | "short";
/** Adverse move of `now` from `then`, as a fraction: a fall hurts longs, a rise hurts shorts. */
const adverse = (side: Side, then: number, now: number) => (side === "long" ? 1 - now / then : now / then - 1);

/** For each bar, the worst adverse move from it within `w` bars after (the bar itself included). */
function worstWithin(b: Bars, side: Side, w: number): Float64Array {
  const ext = side === "long" ? b.low : b.high;
  const from = side === "long" ? b.high : b.low;
  const better = (x: number, y: number) => (side === "long" ? x <= y : x >= y);
  const n = from.length;
  const out = new Float64Array(n);
  const q = new Int32Array(n); // a monotonic queue over the window ahead
  let [head, tail] = [0, 0];
  for (let i = n - 1; i >= 0; i--) {
    while (tail > head && better(ext[i]!, ext[q[tail - 1]!]!)) tail--;
    q[tail++] = i;
    while (q[head]! > i + w) head++;
    out[i] = from[i] ? adverse(side, from[i]!, ext[q[head]!]!) : 0;
  }
  return out;
}
const maxOf = (a: Float64Array) => a.reduce((x, y) => (y > x ? y : x), 0);

// ---- 2 and 3. crowds ------------------------------------------------------------------------------

/**
 * The uncovered loss as a share of the crowd's value, when positions that all become liquidatable at `level` are
 * closed in the order of `sizes`, one every `each` seconds. Bankruptcy is the maintenance margin past the level.
 */
function uncovered(b: Bars, side: Side, at: number, level: number, marginBps: number, each: number, sizes: number[]): number {
  const m = marginBps / 10_000;
  const bankrupt = side === "long" ? level * (1 - m) : level * (1 + m);
  let lost = 0;
  let total = 0;
  sizes.forEach((s, i) => {
    const t = Math.min(at + Math.ceil(FIRST_SECS + i * each), b.close.length - 1);
    const p = side === "long" ? b.low[t]! : b.high[t]!;
    lost += s * Math.max(0, side === "long" ? bankrupt - p : p - bankrupt);
    total += s * level;
  });
  return lost / total;
}

/** The worst place that day for the crowd's liquidation level, over a grid of the day's prices. */
function worstCrowd(b: Bars, side: Side, marginBps: number, each: number, sizes: number[], levels = 60): number {
  const lo = b.low.reduce((x, y) => Math.min(x, y), Infinity);
  const hi = maxOf(b.high);
  let worst = 0;
  for (let k = 1; k < levels; k++) {
    const level = lo + ((hi - lo) * k) / levels;
    // The first second it trades through the level, coming from the healthy side.
    let armed = false;
    for (let t = 0; t < b.close.length; t++) {
      const under = side === "long" ? b.low[t]! < level : b.high[t]! > level;
      if (!under) armed = true;
      else if (armed) {
        worst = Math.max(worst, uncovered(b, side, t, level, marginBps, each, sizes));
        break;
      }
    }
  }
  return worst;
}

// ---- 4. pool --------------------------------------------------------------------------------------

const U = 1_000_000n;
const E9 = 1_000_000_000n;
const px = (x: number) => BigInt(Math.round(x * 1e6));

type Crowd = "always long" | "follows the week's trend" | "against the week's trend";

/**
 * A crowd that keeps every market filled to the limit for a week at a time at 3x, through the spec's own
 * functions, settling hourly. A position is closed at the worst price of the minute it goes under water.
 */
function replayPool(bars: Bars[], crowd: Crowd, first: number, n: number) {
  // Caps far above what fits, so the reserve is the limit, as the worst case for LPs needs.
  const p: P.PerpParams = { ...P.DEVNET_PERP_PARAMS, markets: P.DEVNET_PERP_PARAMS.markets.map((m) => ({ ...m, maxSideValueQuote: 1_000_000_000_000n })) };
  const conf = 5n;
  const start: P.Reserves = { base: 100_000n * E9, quote: 0n };
  start.quote = (start.base * px(bars[0]!.close[first]!)) / E9;
  const side: P.PoolSide = { reserves: { ...start }, limits: { openCapQuote: 0n, holdQuote: 0n, holdBase: 0n }, flow: P.EMPTY_FLOW, book: P.emptyBook(p) };
  const idx: P.BorrowIndexes = { quote: 0n, base: 0n };
  let open: P.Position[] = [];
  let [liquidations, uncoveredUsd, minCover] = [0, 0, Infinity];
  // LP value over holding the same starting reserve, at each settle.
  let [peak, drawdown, ratio] = [1, 0, 1];
  const settle = (mids: bigint[]) => {
    const f = side.flow;
    side.reserves = { quote: side.reserves.quote + f.quoteIn - f.quoteOut, base: side.reserves.base + f.baseIn - f.baseOut };
    side.flow = P.EMPTY_FLOW;
    const t = P.bookTotals(side.book, p);
    if (side.reserves.quote < t.collateral + t.lockedQuote || side.reserves.base < t.lockedBase) throw new Error("the reserve no longer covers what traders may be owed");
    side.limits = P.epochLimits(side.reserves, t, p);
    const u = P.poolUtilization(side.reserves, t);
    idx.quote = P.advanceBorrowIndex(idx.quote, 3_600n, u.quote, p);
    idx.base = P.advanceBorrowIndex(idx.base, 3_600n, u.base, p);
    const value = (r: P.Reserves) => r.quote + (r.base * mids[0]!) / E9;
    const owed = P.traderLiability(side.book, mids, p);
    if (owed > 0n) minCover = Math.min(minCover, Number(value(side.reserves)) / Number(owed));
    ratio = Number(P.lpNav(value(side.reserves), side.book, mids, p)) / Number(value(start));
    peak = Math.max(peak, ratio);
    drawdown = Math.max(drawdown, 1 - ratio / peak);
  };
  const midsAt = (i: number) => bars.map((b) => px(b.close[i]!));
  settle(midsAt(first));
  let liq: number[] = [];
  for (let i = first; i < n; i++) {
    for (let k = open.length - 1; k >= 0; k--) {
      const pos = open[k]!;
      const b = bars[pos.market]!;
      const worst = pos.isLong ? b.low[i]! : b.high[i]!;
      if (pos.isLong ? worst > liq[k]! * 1.001 : worst < liq[k]! * 0.999) continue;
      const mids = midsAt(i);
      mids[pos.market] = px(worst);
      const r = P.liquidate(pos, side, mids, idx, p);
      if (!r.liquidated) continue;
      const eq = P.equityAt(pos, mids[pos.market]!, idx, p);
      if (eq < 0n) uncoveredUsd += Number(-eq) / 1e6;
      liquidations++;
      [side.flow, side.book] = [r.flow, r.book];
      open.splice(k, 1);
      liq.splice(k, 1);
    }
    if (i % 60 !== 0) continue;
    const mids = midsAt(i);
    settle(mids);
    if ((i - first) % (7 * 1440) !== 0) {
      // Borrow owed moves the level a little, so it is worked out again as often as it settles.
      liq = open.map((pos) => Number(P.liquidationPrice(pos, idx, p)) / 1e6);
      continue;
    }
    const quotes = mids.map((m, k) => P.perpQuote(m, conf, p.markets[k]!, p));
    for (const pos of open) {
      const r = P.closePosition(pos, side, quotes, idx, p);
      [side.flow, side.book] = [r.flow, r.book];
    }
    open = [];
    settle(mids);
    for (let market = 0; market < 3; market++) {
      const up = bars[market]!.close[i]! >= bars[market]!.close[i - 7 * 1440]!;
      const isLong = crowd === "always long" || up === (crowd === "follows the week's trend");
      // The limit is shared, so each market takes its part of what is left.
      const value = P.availableToOpen(market, isLong, side, quotes, p) / BigInt(market === 0 ? 1 : 3 - market);
      const size = (((value * 99n) / 100n) * E9) / P.openFillPrice(isLong, quotes[market]!);
      const r = P.openPosition(P.NO_POSITION, side, { market, isLong, size, collateral: value / 3n, quotes, idx, custodyQuote: P.U64_MAX, isDelegate: false }, p);
      if (!r.ok) throw new Error(`open refused: ${r.refusal}`);
      open.push(r.position);
      [side.flow, side.book] = [r.flow, r.book];
    }
    settle(mids);
    liq = open.map((pos) => Number(P.liquidationPrice(pos, idx, p)) / 1e6);
  }
  return { liquidations, uncovered: uncoveredUsd / (Number(start.quote) / 1e6) / 2, lpVsHolding: ratio, worstLpDrawdown: drawdown, minCover };
}

// ---- run ----------------------------------------------------------------------------------------

const pct = (x: number, d = 2) => `${(100 * x).toFixed(d)}%`;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

function main() {
  const t0 = Date.now();
  const lap = (what: string) => console.error(`[${((Date.now() - t0) / 1000).toFixed(0)} s] ${what}`);
  fs.mkdirSync(DIR, { recursive: true });
  download(COINS.flatMap((c) => monthly(c)).map(url));
  const minutes = COINS.map((c) => load(monthly(c), FROM, TO, MIN));
  lap("loaded the minutes");

  // The days to look at by the second: the worst few by how far the price went in 1, 10 and 30 minutes.
  const picks = COINS.flatMap((coin, c) =>
    (["long", "short"] as Side[]).map((side) => {
      const days = new Set<number>();
      for (const w of [1, 10, 30]) {
        const worst = worstWithin(minutes[c]!, side, w);
        const byDay = new Map<number, number>();
        // A coin's first hour has no fair price yet.
        const listed = worst.findIndex((x) => x > 0) + 1440;
        worst.forEach((x, i) => i > listed && x > 0.02 && byDay.set(Math.floor(i / 1440), Math.max(x, byDay.get(Math.floor(i / 1440)) ?? 0)));
        [...byDay].sort((a, b) => b[1] - a[1]).slice(0, 4).forEach(([d]) => days.add(d));
      }
      return { coin, side, days: [...days].map((d) => FROM + d * DAY) };
    }),
  );
  const file = (coin: string, t: number) => `${coin}USDT-1s-${day(t)}.zip`;
  download([...new Set(picks.flatMap((x) => x.days.map((t) => url(file(x.coin, t)))))]);
  const cache = new Map<string, Bars>();
  const seconds = (coin: string, t: number) => {
    const f = file(coin, t);
    if (!cache.has(f)) cache.set(f, load([f], t, t + DAY, 1000));
    return cache.get(f)!;
  };
  for (const x of picks) for (const t of x.days) seconds(x.coin, t);
  lap(`loaded ${cache.size} days by the second`);

  // 1
  const horizons = [5, 10, 20, 30, 60, 120, 300, 600, 1800, 3600];
  const gap = picks.map(({ coin, side, days }) => ({
    coin,
    side,
    worst: horizons.map((h) => Math.max(...days.map((t) => maxOf(worstWithin(seconds(coin, t), side, h))))),
  }));
  console.log("\n1. The furthest the price has moved against a position within N seconds (worst days since 2020, by the second)\n");
  console.table(Object.fromEntries(gap.map((g) => [`${g.coin} ${g.side}`, Object.fromEntries(horizons.map((h, i) => [h < 60 ? `${h} s` : `${h / 60} min`, pct(g.worst[i]!, 1)]))])));
  const often = MARGINS.map((bps) => ({
    margin: pct(bps / 1e4, 1),
    ...Object.fromEntries(
      COINS.map((coin, c) => {
        const hit = new Set<number>();
        for (const side of ["long", "short"] as Side[]) worstWithin(minutes[c]!, side, 5).forEach((x, i) => i > 43_200 && x > bps / 1e4 && hit.add(Math.floor(i / 1440)));
        return [coin, hit.size];
      }),
    ),
  }));
  console.log("Days since 2020 on which the price moved more than the margin within 5 minutes, either way\n");
  console.table(often);
  lap("gap");

  // 2
  const crowdSizes = [1, 10, 25, 50, 100, 250, 500];
  const crowd = COINS.flatMap((coin) =>
    MARGINS.flatMap((bps) =>
      EACH_SECS.map((each) => {
        const on = picks.filter((x) => x.coin === coin).flatMap((x) => x.days.map((t) => ({ t, side: x.side })));
        const worst = crowdSizes.map((n) => {
          const sizes = Array<number>(n).fill(1);
          return on.map((x) => ({ day: day(x.t), side: x.side, lost: worstCrowd(seconds(coin, x.t), x.side, bps, each, sizes) })).reduce((x, y) => (y.lost > x.lost ? y : x));
        });
        return { coin, bps, each, worst };
      }),
    ),
  );
  console.log("\n2. The worst uncovered loss, as a share of the crowd's position value: everyone liquidatable at the same price, any of those days\n");
  console.table(
    Object.fromEntries(crowd.map((r) => [`${r.coin}, margin ${pct(r.bps / 1e4, 1)}, ${r.each} s each`, { ...Object.fromEntries(crowdSizes.map((n, i) => [`${n}`, pct(r.worst[i]!.lost, 1)])), "worst day (50)": `${r.worst[3]!.day} ${r.worst[3]!.side}` }])),
  );
  lap("crowds");

  // 3. Sizes from a Pareto distribution (a few large, many small), the same draw every run.
  let seed = 1;
  const rand = () => ((seed = (Math.imul(seed, 48_271) >>> 0) % 2_147_483_647) / 2_147_483_647);
  const sizes = Array.from({ length: 500 }, () => Math.min(1_000, (1 - rand()) ** (-1 / 1.16)));
  const orders = { "first come": sizes, "largest first": [...sizes].sort((a, b) => b - a) };
  const bySize = Object.fromEntries(
    Object.entries(orders).map(([name, s]) => [name, Object.fromEntries(MARGINS.map((bps) => [`margin ${pct(bps / 1e4, 1)}`, pct(Math.max(...picks.flatMap((x) => x.days.map((t) => worstCrowd(seconds(x.coin, t), x.side, bps, EACH_SECS[0]!, s, 30)))))]))]),
  );
  console.log("\n3. The same loss for 500 positions of unequal size, 3 s each\n");
  console.table(bySize);
  lap("sizes");

  // 4. Afresh each year: over six, SOL's own rise would drown everything else.
  const pool = (["always long", "follows the week's trend", "against the week's trend"] as Crowd[]).flatMap((crowd) =>
    [2021, 2022, 2023, 2024, 2025, 2026].map((year) => {
      const at = (t: number) => Math.round((Math.min(t, TO) - FROM) / MIN);
      return { crowd, year, ...replayPool(minutes, crowd, at(Date.UTC(year, 0, 1)), at(Date.UTC(year + 1, 0, 1))) };
    }),
  );
  console.log("\n4. The pool each year with a crowd at the limit at 3x, one week at a time, starting half SOL and half USDC\n");
  console.table(pool.map((r) => ({ crowd: r.crowd, year: r.year, liquidations: r.liquidations, "uncovered ÷ starting pool": pct(r.uncovered, 3), "LP value ÷ holding": r.lpVsHolding.toFixed(3), "worst fall against holding": pct(r.worstLpDrawdown, 1), "least reserve ÷ owed": r.minCover.toFixed(2) })));
  lap("pool");

  const out = arg("--json");
  if (out) fs.writeFileSync(out, JSON.stringify({ from: day(FROM), to: day(TO - 1), firstSecs: FIRST_SECS, horizonsSecs: horizons, gap, daysOverMarginIn5Min: often, crowdSizes, crowd, bySize, pool, days: picks.map((x) => ({ ...x, days: x.days.map(day) })) }, null, 2) + "\n");
}

main();
