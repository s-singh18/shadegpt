// The leverage agent's rules: pure, deterministic, no I/O. They choose the action; validatePerpAction
// (packages/shared/src/guardrails.ts) decides whether it may be signed. They reproduce the backtest
// engine (findings/research/perp-backtest/harness.py, s_ens and simulate): the signal is read on the
// close of the day's decision bar and held until the next; a position leaves when the held signal no
// longer matches its side, or at its stop, which is fixed at entry and never moved; after a stop-out
// the same side waits until the held signal has been something else. The short filter is family 3's
// winner (family3_filters.py, run_filter with btc="sign", btc_k=720, btc_side=-1, mode "recheck"):
// a new short opens only while BTC's return at the same decision bar is not up; a refused short is
// asked again each day the signal holds; an open short is left alone; the stop-out block follows the
// raw signal, never the filter.
//
// One action per evaluation: where the engine closes and re-opens on one bar (a flip to the other
// side), the agent closes now and opens the other side on a later evaluation.
import {
  HOLD_PERP,
  PERP_FEE_RESERVE_SOL,
  PERP_LOCAL_WALLET_CAP_USD,
  PERP_MAX_SIGNAL_AGE_MS,
  PERP_MIN_COLLATERAL_USD,
  PERP_STOP_GRACE_MS,
  type PerpAction,
  type PerpConfig,
  type PerpSide,
  perpBtcTrend,
  perpDailySigma,
  perpDecisionBarIndex,
  perpLossLimitHit,
  perpRiskSizeUsd,
  perpRoundTripCostPct,
  perpSideOf,
  perpStopPct,
  perpStopPrice,
  perpTrendReadings,
  perpTrendSignal,
} from "@shade/shared";
import type { Candle } from "../adapters/candles";
import type { PerpBalances, PerpMarketState, PerpOpenQuote, PerpOpenRequest, PerpPositionState } from "../adapters/perpVenue";
import { utcDay } from "../state";
import { btcMoveText, lookbackLabel, px, readingsText, usd } from "./brief";
import type { PerpHeldPosition, PerpState } from "./state";

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Sizing lands this far under the risk, exposure and position caps: the limits reject, never shrink. */
export const PERP_SIZING_MARGIN = 0.01;
/** SOL kept on top of the fee reserve before an open, so its fees never trip perp_fee_reserve. */
export const PERP_SIZING_MARGIN_SOL = 0.005;
/** An open's network fees, SOL (generous). The rent its accounts lock comes out of the reserve and back on close. */
export const PERP_OPEN_FEE_SOL = 0.0001;

export interface PerpPolicyInput {
  config: PerpConfig;
  /** The venue's mark price and borrow rates. */
  market: PerpMarketState;
  /** The owner's open positions in the market, as the chain has them now. */
  positions: readonly PerpPositionState[];
  balances: PerpBalances;
  /** Closed hourly candles, oldest first; empty when they could not be read. */
  candles: readonly Candle[];
  /** BTC's closed hourly candles, oldest first, for the short filter; empty when it is off or they could not be read. */
  btcCandles: readonly Candle[];
  /** Account equity now (perpEquityUsd), USD. */
  equityUsd: number;
  /** After this evaluation's reconcile with the chain. */
  state: PerpState;
  localWallet: boolean;
  now: number;
}

/** The signal as read this evaluation. */
export interface PerpReading {
  lookbacksH: number[];
  /** Open time of the decision bar the signal is read on, ms; null when the candles hold none. */
  barAt: number | null;
  /** At the decision bar, never a later one: the trend readings (fractions), the signal, daily σ. Null when the history is too short. */
  readings: number[] | null;
  signal: -1 | 0 | 1 | null;
  sigma: number | null;
  /** BTC at the same decision bar, when the strategy filters shorts on it (perpBtcTrend); null when off, or unread (stale or missing BTC candles). */
  btc: { lookbackH: number; ret: number; up: boolean } | null;
  /** How old the newest candle is (now less its close), ms; null with no candles. */
  ageMs: number | null;
  /** No candles, or the newest is older than PERP_MAX_SIGNAL_AGE_MS: no open, and no exit on the signal. */
  stale: boolean;
}

/** What to do, and what carrying it out needs. */
export interface PerpPlan {
  action: PerpAction;
  /** A short machine code for the reason (receipts, the hold-dedupe, tests). */
  code: string;
  /** CLOSE / SET_STOP: the position acted on (with two open, the extra one is closed). */
  position: PerpPositionState | null;
  reading: PerpReading;
  /** OPEN: the stop's distance, fixed now from σ at the decision bar; the stop price is set from the quoted entry. */
  stopPct: number | null;
  /** The side still blocked after this evaluation: a stop-out's block clears once the signal is something else. */
  blockedSide: PerpSide | null;
}

/** Account equity: USDC, each position's collateral plus its P&L at the mark, and SOL above the fee reserve. */
export function perpEquityUsd(balances: PerpBalances, positions: readonly PerpPositionState[], price: number): number {
  const inPositions = positions.reduce((s, p) => s + p.collateralUsd + p.unrealizedPnlUsd, 0);
  return balances.usdc + inPositions + Math.max(0, balances.sol - PERP_FEE_RESERVE_SOL) * price;
}

export function perpOpensToday(state: Pick<PerpState, "opensToday" | "opensDay">, now: number): number {
  return state.opensDay === utcDay(now) ? state.opensToday : 0;
}

/** The same position: same side, and the same account unless the agent has not learnt it yet (Jupiter reuses one per side). */
export function perpSamePosition(p: Pick<PerpPositionState, "address" | "side">, held: Pick<PerpHeldPosition, "address" | "side">): boolean {
  return p.side === held.side && (held.address === "" || p.address === held.address);
}

/** The position the agent manages: the one it remembers, else the oldest. Any other is an extra it closes. */
export function perpMainPosition(positions: readonly PerpPositionState[], held: PerpHeldPosition | null): PerpPositionState | null {
  const known = held ? positions.find((p) => perpSamePosition(p, held)) : undefined;
  if (known) return known;
  let main: PerpPositionState | null = null;
  for (const p of positions) if (!main || (p.openedAt ?? Infinity) < (main.openedAt ?? Infinity)) main = p;
  return main;
}

/**
 * The signal on the close of the newest bar that opens at config.decisionHourUtc, held until the
 * next: readings, signal and daily σ are all read at that bar's index (a tie counts as down), and
 * so is BTC's trend for the short filter.
 */
export function readPerpSignal(
  config: Pick<PerpConfig, "lookbacksH" | "entryRule" | "decisionHourUtc" | "shortNeedsBtcDownH">,
  candles: readonly Candle[],
  now: number,
  btcCandles: readonly Candle[] = [],
): PerpReading {
  const last = candles.at(-1);
  const ageMs = last ? now - (last.t + HOUR) : null;
  const stale = ageMs === null || ageMs > PERP_MAX_SIGNAL_AGE_MS;
  const lookbacksH = [...config.lookbacksH];
  const times = candles.map((c) => c.t);
  const i = perpDecisionBarIndex(times, config.decisionHourUtc);
  if (i < 0) return { lookbacksH, barAt: null, readings: null, signal: null, sigma: null, btc: null, ageMs, stale };
  const closes = candles.map((c) => c.c);
  const k = config.shortNeedsBtcDownH;
  const b = k !== null ? perpBtcTrend(times, btcCandles, k, i) : null;
  return {
    lookbacksH,
    barAt: candles[i]!.t,
    readings: perpTrendReadings(closes, lookbacksH, i),
    signal: perpTrendSignal(closes, lookbacksH, config.entryRule, i),
    sigma: perpDailySigma(closes, i),
    btc: b && k !== null ? { lookbackH: k, ...b } : null,
    ageMs,
    stale,
  };
}

/**
 * Why the short filter refuses a new short at this reading, or null when it lets one open (or is
 * off): BTC up over the lookback, or BTC's trend unread. `brief` is the clause a flip's close uses.
 */
export function perpShortRefusal(config: Pick<PerpConfig, "shortNeedsBtcDownH">, reading: Pick<PerpReading, "btc">): { code: string; reason: string; brief: string } | null {
  const k = config.shortNeedsBtcDownH;
  if (k === null) return null;
  const label = lookbackLabel(k);
  if (reading.btc === null) {
    return { code: "btc_unread", reason: `BTC's ${label} trend could not be read: no new short without it`, brief: `no new short until BTC's ${label} trend can be read` };
  }
  if (reading.btc.up) {
    const move = btcMoveText(reading.btc);
    return { code: "btc_up", reason: `BTC is up ${move}: no new short while it is`, brief: `no new short while BTC is up ${move}` };
  }
  return null;
}

/**
 * The side still blocked after a stop-out, by the engine's rule: side X stays blocked until the held
 * signal is something other than X. Read at the decision bar held when the position closed and at
 * every decision bar since, so the block clears even if the agent missed the day the signal changed.
 */
export function perpBlockAfter(
  config: Pick<PerpConfig, "lookbacksH" | "entryRule" | "decisionHourUtc">,
  candles: readonly Candle[],
  blockedSide: PerpSide | null,
  blockedAt: number | null,
): PerpSide | null {
  if (blockedSide === null) return null;
  const closes = candles.map((c) => c.c);
  const hour = config.decisionHourUtc * HOUR;
  for (let i = candles.length - 1; i >= 0; i--) {
    const t = candles[i]!.t;
    if (t % DAY !== hour) continue;
    const s = perpTrendSignal(closes, config.lookbacksH, config.entryRule, i);
    if (s !== null && perpSideOf(s) !== blockedSide) return null;
    if (blockedAt === null || t <= blockedAt) break; // the bar held when it closed: none before it counts
  }
  return blockedSide;
}

const dir = (side: PerpSide) => (side === "long" ? "up" : "down");
const hours = (ms: number) => (ms / HOUR).toFixed(1);

export function proposePerpAction(i: PerpPolicyInput): PerpPlan {
  const { config, state: st, now } = i;
  const reading = readPerpSignal(config, i.candles, now, i.btcCandles);
  const blockedSide = perpBlockAfter(config, i.candles, st.blockedSide, st.blockedAt);
  const hold = (code: string, reason: string): PerpPlan => ({
    action: HOLD_PERP(config.market, reason, i.balances.sol),
    code,
    position: null,
    reading,
    stopPct: null,
    blockedSide,
  });

  // The reasons that are about the signal carry its readings.
  const trends = readingsText(reading);
  const why = trends ? ` (${trends})` : "";

  // A transaction in flight blocks every action until it resolves.
  if (st.pendingSignature) return hold("pending", "Waiting for the last transaction to confirm.");
  const lossReason = `Equity ${usd(i.equityUsd)} is ${config.maxLossPct}% or more under the first funded ${usd(st.startEquityUsd ?? 0)}.`;
  const lossHit = perpLossLimitHit(config, i.equityUsd, st.startEquityUsd);
  const main = perpMainPosition(i.positions, st.position);

  if (main) {
    const P = i.market.price;
    const close = (p: PerpPositionState, code: string, reason: string): PerpPlan => ({
      action: {
        ...HOLD_PERP(config.market, reason, i.balances.sol),
        kind: "CLOSE",
        side: p.side,
        entryPrice: p.entryPrice > 0 ? p.entryPrice : null,
        liquidationPrice: p.liquidationPrice > 0 ? p.liquidationPrice : null,
        stopPrice: p.stop && p.stop.price > 0 ? p.stop.price : null,
      },
      code,
      position: p,
      reading,
      stopPct: null,
      blockedSide,
    });
    if (config.mode === "exit") return close(main, "exit", "Exit requested: closing the position, back to USDC in the wallet.");
    const extra = i.positions.find((p) => p !== main);
    if (extra) return close(extra, "extra_position", `A second position (${extra.side}) is open: closing it, as the agent holds one at a time.`);
    if (lossHit) return close(main, "loss_limit", `${lossReason} Closing, then standing down.`);
    const stop = stopFor(i, reading, main);
    if (main.side === "long" ? P <= stop : P >= stop) {
      return close(main, "stop_crossed", `The price ${px(P)} is through the ${px(stop)} stop but the position is still open: closing at market.`);
    }
    if (!main.stop) {
      const missing = now - (st.stopMissingSince ?? now);
      if (missing >= PERP_STOP_GRACE_MS) return close(main, "stop_missing", `No stop has rested on the venue for ${Math.floor(missing / 60_000)} minutes: closing the position.`);
      return {
        action: {
          ...HOLD_PERP(config.market, `No stop is resting on the venue: placing it at ${px(stop)}.`, i.balances.sol),
          kind: "SET_STOP",
          side: main.side,
          entryPrice: main.entryPrice > 0 ? main.entryPrice : null,
          liquidationPrice: main.liquidationPrice > 0 ? main.liquidationPrice : null,
          stopPrice: stop,
        },
        code: "set_stop",
        position: main,
        reading,
        stopPct: null,
        blockedSide,
      };
    }
    // No change on a missing signal: stale or missing candles never close a position.
    if (reading.ageMs === null) return hold("no_candles", `No hourly candles could be read: holding the ${main.side}, no change on a missing signal.`);
    if (reading.stale) return hold("stale_signal", `The newest candle is ${hours(reading.ageMs)} h old: holding the ${main.side}, no change on a stale signal.`);
    if (reading.signal === null) return hold("no_signal", `Too little candle history to read every trend: holding the ${main.side}.`);
    const want = perpSideOf(reading.signal);
    if (want === null) return close(main, "signal_exit", `The signal no longer points ${dir(main.side)}${why}: closing the ${main.side}.`);
    if (want !== main.side) {
      const refusal = want === "short" ? perpShortRefusal(config, reading) : null;
      const next = !config.sides.includes(want) ? `; this strategy does not open ${want}s` : refusal ? `; ${refusal.brief}` : `; a ${want} can open on a later evaluation`;
      return close(main, "signal_flip", `The signal now points ${dir(want)}${why}: closing the ${main.side}${next}.`);
    }
    return hold("in_position", `Holding the ${main.side}: the signal still points ${dir(want)}${why}, with the stop at ${px(stop)}.`);
  }

  if (config.mode === "exit") return hold("exit_done", "Exit requested and no position is open.");
  if (lossHit) return hold("loss_limit", `${lossReason} The agent stays out.`);
  if (reading.ageMs === null) return hold("no_candles", "No hourly candles could be read, so the agent holds: no change on a missing signal.");
  if (reading.stale) return hold("stale_signal", `The newest candle is ${hours(reading.ageMs)} h old, so the agent holds: no change on a stale signal.`);
  if (reading.signal === null || reading.sigma === null) {
    return hold("no_signal", `Too little candle history to read the ${lookbackLabel(Math.max(...config.lookbacksH))} trend; holding.`);
  }
  const side = perpSideOf(reading.signal);
  if (side === null) return hold("flat", `${config.entryRule === "all" ? "The trends do not all agree" : "The trend vote is tied"}${why}, so the agent stays flat.`);
  if (!config.sides.includes(side)) return hold("side_not_allowed", `The signal points ${dir(side)}${why}, but this strategy does not open ${side}s.`);
  if (blockedSide === side) return hold("blocked", `The stop closed the last ${side}: no new ${side} until the signal changes.`);
  const refusal = side === "short" ? perpShortRefusal(config, reading) : null;
  if (refusal) return hold(refusal.code, `The signal points down${why}, but ${refusal.reason}.`);
  const today = perpOpensToday(st, now);
  if (today >= config.maxOpensPerDay) return hold("daily_limit", `${today} of ${config.maxOpensPerDay} opens used today.`);
  const borrow = i.market.borrowPctPerHour[side];
  if (borrow > config.maxBorrowPctPerHour) {
    return hold("borrow_high", `Borrow for ${side}s is ${borrow.toFixed(4)}%/h, over the ${config.maxBorrowPctPerHour}%/h ceiling.`);
  }

  // Size: a stop-out loses riskPerTradePct of the equity (capped for a local wallet), fees included,
  // 1% under every cap; collateral is size ÷ leverage in whole cents, and never more than the USDC.
  const stopPct = perpStopPct(reading.sigma, config.stopSigmaK, config.minStopPct, config.maxStopPct);
  const equityUsd = i.localWallet ? Math.min(i.equityUsd, PERP_LOCAL_WALLET_CAP_USD) : i.equityUsd;
  const roundTripCostPct = perpRoundTripCostPct(side, config.leverage);
  const target = Math.min(perpRiskSizeUsd(equityUsd, config.riskPerTradePct, stopPct, roundTripCostPct, config.maxExposureX), config.maxPositionUsd) * (1 - PERP_SIZING_MARGIN);
  // USDC is what an open posts (SOL only pays fees): under the minimum, or under the sized collateral, the wallet needs USDC.
  const byUsdc = i.balances.usdc < PERP_MIN_COLLATERAL_USD || i.balances.usdc < target / config.leverage;
  const collateralUsd = Math.max(0, Math.floor(Math.min(target / config.leverage, i.balances.usdc) * 100) / 100);
  if (collateralUsd < PERP_MIN_COLLATERAL_USD) {
    return hold(
      "under_min_collateral",
      byUsdc
        ? `The wallet holds ${usd(i.balances.usdc)} of USDC, under the ${usd(PERP_MIN_COLLATERAL_USD)} minimum collateral: fund it with USDC to open.`
        : `At a ${stopPct.toFixed(1)}% stop the risk budget allows ${usd(collateralUsd)} of collateral, under the ${usd(PERP_MIN_COLLATERAL_USD)} minimum: fund the wallet to open.`,
    );
  }
  const solNeeded = PERP_FEE_RESERVE_SOL + PERP_SIZING_MARGIN_SOL;
  if (i.balances.sol < solNeeded) return hold("no_fee_sol", `The perp wallet needs ${solNeeded.toFixed(3)} SOL for fees and rent before it can open.`);
  const entry = i.market.price;
  const agree = config.entryRule === "all" ? (config.lookbacksH.length === 1 ? "The trend points" : "All the trends point") : "Most trends point";
  return {
    action: {
      kind: "OPEN",
      market: config.market,
      side,
      sizeUsd: collateralUsd * config.leverage,
      collateralUsd,
      leverage: config.leverage,
      entryPrice: entry, // the quote replaces it
      liquidationPrice: null, // from the quote
      stopPrice: perpStopPrice(entry, side, stopPct),
      equityUsd,
      roundTripCostPct,
      borrowPctPerHour: borrow,
      impactBps: 0, // from the quote
      solLeftAfter: i.balances.sol - PERP_OPEN_FEE_SOL,
      reason: `${agree} ${dir(side)}${why}, sized so a stop-out loses at most ${config.riskPerTradePct}% of ${usd(equityUsd)}.`,
    },
    code: "open",
    position: null,
    reading,
    stopPct,
    blockedSide,
  };
}

/**
 * A position's stop: the one fixed at entry; else the one resting on the venue; else recomputed
 * from the entry at today's σ (the widest allowed when there are no candles).
 */
function stopFor(i: PerpPolicyInput, reading: PerpReading, p: PerpPositionState): number {
  const held = i.state.position && perpSamePosition(p, i.state.position) ? i.state.position.stopPrice : null;
  if (held !== null) return held;
  if (p.stop) return p.stop.price;
  const { config } = i;
  const pct = reading.sigma !== null ? perpStopPct(reading.sigma, config.stopSigmaK, config.minStopPct, config.maxStopPct) : config.maxStopPct;
  return perpStopPrice(p.entryPrice, p.side, pct);
}

/** The request an OPEN quotes and sends; the stop rides with the open. */
export function perpOpenRequest(config: PerpConfig, action: PerpAction): PerpOpenRequest {
  return {
    market: config.market,
    side: action.side ?? "long",
    collateralUsd: action.collateralUsd,
    leverage: config.leverage,
    stopPrice: action.stopPrice ?? 0,
    maxSlippageBps: config.maxSlippageBps,
  };
}

/**
 * An OPEN with the venue's quote filled in: entry, liquidation price, size, price impact and borrow
 * rate are the venue's, and the stop is set from the quoted entry at the distance the plan fixed.
 * The collateral stays what is posted (what leaves the wallet, which the limits cap), so leverage
 * is size ÷ posted collateral.
 */
export function perpWithQuote(plan: PerpPlan, q: PerpOpenQuote): PerpAction {
  const a = plan.action;
  return {
    ...a,
    sizeUsd: q.sizeUsd,
    leverage: a.collateralUsd > 0 ? q.sizeUsd / a.collateralUsd : 0,
    entryPrice: q.entryPrice,
    liquidationPrice: q.liquidationPrice,
    stopPrice: plan.stopPct !== null && a.side ? perpStopPrice(q.entryPrice, a.side, plan.stopPct) : null,
    impactBps: q.impactBps,
    borrowPctPerHour: q.borrowPctPerHour,
  };
}
