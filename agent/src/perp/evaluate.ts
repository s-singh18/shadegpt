// One perp evaluation: read the chain → rules → guardrails → venue → receipt → state.
// The chain is the source of truth: the positions and the wallet are re-read every evaluation, so
// an open that failed leaves the USDC in the wallet and the next evaluation starts from there. A
// transaction sent but not confirmed blocks new actions until it resolves. A position the agent
// remembers that is gone (its stop fired, it was liquidated, or someone closed it) gets one receipt
// saying so, and the state follows the chain.
import {
  HOLD_PERP,
  PERP_MIN_COLLATERAL_USD,
  type PerpConfig,
  type PerpPositionSummary,
  type PerpReceipt,
  type ReceiptStatus,
  type Violation,
  perpMarket,
  validatePerpAction,
} from "@shade/shared";
import { type Candle, type CandleSource, PERP_CANDLES_NEEDED } from "../adapters/candles";
import type {
  PerpBalances,
  PerpMarketState,
  PerpOpenQuote,
  PerpOpenRequest,
  PerpPositionState,
  PerpSigner,
  PerpTxResult,
  PerpTxStatus,
  PerpVenue,
} from "../adapters/perpVenue";
import type { UsdOracle } from "../adapters/usdOracle";
import { utcDay } from "../state";
import { perpBrief, perpEventBrief, usd } from "./brief";
import {
  type PerpPlan,
  perpEquityUsd,
  perpMainPosition,
  perpOpenRequest,
  perpOpensToday,
  perpSamePosition,
  perpWithQuote,
  proposePerpAction,
} from "./policy";
import { type PerpHeldPosition, type PerpState, freshPerpState } from "./state";

export interface PerpDeps {
  venue: PerpVenue;
  /** Hourly candles (Binance's public mirror, or the mock): SOL for the signal, BTC for the short filter. */
  candles: CandleSource;
  /** The position is on a local wallet (dev custody): the $100 collateral cap applies. */
  localWallet: boolean;
  /**
   * Pyth (or, with the mock venue, a price that follows it): an open is refused when the venue's
   * mark or quoted entry strays from it, or when it has no fresh price (perp_oracle_divergence).
   */
  oracle: UsdOracle;
}

export interface PerpReceiptFields {
  status: ReceiptStatus;
  note: string | null;
  intentHash: string | null;
  portfolioValueUsd: number;
  perp?: PerpReceipt;
  perpViolations?: Violation[];
}

/** The part of StrategyState a perp evaluation reads and writes. */
export interface PerpEvalState {
  lastEvalAt: number | null;
  consecutiveFailed: number;
  consecutiveBlocked: number;
  perp?: PerpState;
}

export interface PerpEvalContext {
  accountId: string;
  config: PerpConfig;
  state: PerpEvalState;
  now: number;
  /** The strategy's evaluation interval (the dev override applies), ms. */
  intervalMs: number;
  signer: PerpSigner;
  addReceipt: (r: PerpReceiptFields) => void;
  /** Pause the strategy with one receipt saying why. "drawdown" is the loss limit. */
  standDown: (reason: "blocked" | "failing" | "drawdown", status: ReceiptStatus, note: string, valueUsd: number) => void;
}

/** A transaction not confirmed after this long had its blockhash expire: drop it and re-read the chain (as LP). */
export const PERP_PENDING_TIMEOUT_MS = 3 * 60_000;
export const PERP_STAND_DOWN_AFTER_BLOCKED = 10;
export const PERP_STAND_DOWN_AFTER_FAILED = 3;

const NO_MONEY = { feesUsd: 0, borrowUsd: 0, pnlUsd: null as number | null };
/** Closes the venue reports are matched from a little before the last read: its clock and ours may differ. */
const CLOSE_TIME_SLACK_MS = 2 * 60_000;

const PERP_VENUE_NAME = { mock: "the mock venue", jupiter: "Jupiter" } as const;

/** Returns false when nothing was due. */
export async function evaluatePerp(c: PerpEvalContext, deps: PerpDeps): Promise<boolean> {
  const { config, state, now } = c;
  const st: PerpState = (state.perp ??= freshPerpState());
  const owner = c.signer.publicKey;
  st.wallet = owner;
  // A dry run may read another funded address (PERP_SIMULATE_AS), and the mock and Jupiter read the
  // same wallet address. Positions, today's opens and equity read elsewhere are not this wallet's:
  // when the address read or the venue changes, the perp state starts again, so neither a dry run's
  // equity nor the mock's becomes the live loss limit's baseline. A state from before the venue was
  // kept comes from the mock.
  const readsAs = deps.venue.readsAs(owner);
  const venue = deps.venue.kind;
  if (st.readsAs !== null) {
    const fromVenue = st.venue ?? "mock";
    const why =
      fromVenue !== venue ? `Now on ${PERP_VENUE_NAME[venue]} instead of ${PERP_VENUE_NAME[fromVenue]}` : st.readsAs !== readsAs ? `Now reading ${readsAs} instead of ${st.readsAs}` : null;
    if (why) {
      Object.assign(st, freshPerpState(), { wallet: owner, readsAs, venue });
      c.addReceipt({
        status: "hold",
        note: `${why}: the record of positions, today's opens and the loss limit's baseline start again.`,
        intentHash: null,
        portfolioValueUsd: 0,
      });
    }
  }
  st.readsAs = readsAs;
  st.venue = venue;

  // A transaction in flight is checked every tick, not only when an evaluation is due. What became
  // of it (an open that never landed, a close that did) is read from the chain below.
  if (st.pendingSignature) {
    const s = await deps.venue.signatureStatus(st.pendingSignature).catch(() => "unknown" as const);
    if (s === "confirmed" || s === "failed" || (st.pendingSince !== null && now - st.pendingSince > PERP_PENDING_TIMEOUT_MS)) {
      if (s === "failed") state.consecutiveFailed++;
      st.pendingSignature = null;
      st.pendingSince = null;
    }
  }

  // Exit mode with a position, and a position without its stop, are seen to every tick.
  const urgent = (config.mode === "exit" && st.position !== null) || st.stopMissingSince !== null;
  const due = state.lastEvalAt === null || now - state.lastEvalAt >= c.intervalMs || urgent;
  if (!due) return false;
  state.lastEvalAt = now;

  // The venue refused this machine on location: stand down, and never route around it.
  const refused = (valueUsd: number): boolean => {
    const why = deps.venue.refusedReason();
    if (why === null) return false;
    c.standDown("blocked", "paused_blocked", `${why}${st.position ? " A position is still open on the venue." : ""}`.slice(0, 500), valueUsd);
    return true;
  };
  if (refused(st.summary?.equityUsd ?? 0)) return true;

  const reads = await Promise.all([
    deps.venue.market(config.market),
    deps.venue.positions(owner, config.market),
    deps.venue.balances(owner),
    deps.candles.hourly(PERP_CANDLES_NEEDED, now).catch((): Candle[] => []),
    // BTC only when the strategy filters shorts on it. Unread, the filter opens no short.
    config.shortNeedsBtcDownH !== null ? deps.candles.hourly(PERP_CANDLES_NEEDED, now, "BTCUSDT").catch((): Candle[] => []) : Promise.resolve<Candle[]>([]),
    // Unread, Pyth gives no price and the limits refuse any open; closes and stops go ahead.
    oraclePrice(deps.oracle, config.market),
  ]).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
  if (reads instanceof Error) {
    if (refused(st.summary?.equityUsd ?? 0)) return true;
    throw reads;
  }
  const [market, positions, balances, candles, btcCandles, pyth] = reads;
  const P = market.price;
  const equity = perpEquityUsd(balances, positions, P);

  await reconcile(c, deps, st, market, positions, equity);
  if (st.startEquityUsd === null && equity >= PERP_MIN_COLLATERAL_USD) st.startEquityUsd = equity;

  const plan = proposePerpAction({ config, market, positions, balances, candles, btcCandles, equityUsd: equity, state: st, localWallet: deps.localWallet, now });
  const { reading } = plan;
  const btc = reading.btc ? { lookbackH: reading.btc.lookbackH, ret: reading.btc.ret } : null;
  if (!reading.stale && reading.barAt !== null) {
    st.signal = reading.signal;
    st.readings = reading.readings ?? [];
    st.signalBarAt = reading.barAt;
    st.sigma = reading.sigma;
    st.btc = btc;
  }
  if (plan.blockedSide === null && st.blockedSide !== null) {
    st.blockedSide = null;
    st.blockedAt = null;
  }

  // An open is quoted: the venue's entry, liquidation price, size, impact and borrow go into the
  // action, and the stop is set from the quoted entry.
  let action = plan.action;
  let req: PerpOpenRequest | null = null;
  let quote: PerpOpenQuote | null = null;
  if (action.kind === "OPEN") {
    req = perpOpenRequest(config, action);
    const q = await deps.venue.quoteOpen(owner, req).catch(() => null);
    if (!q || q.side !== req.side) {
      if (refused(equity)) return true;
      const note = "The venue gave no quote for the open; holding.";
      st.summary = summarizePerp(config, deps, market, positions, balances, st, note);
      // Said once, like a hold, until something else happens.
      if (st.lastHoldCode !== "no_quote") {
        st.lastHoldCode = "no_quote";
        c.addReceipt({ status: "error", note, intentHash: null, portfolioValueUsd: equity });
      }
      return true;
    }
    quote = q;
    action = perpWithQuote(plan, q);
    req = { ...req, stopPrice: action.stopPrice ?? req.stopPrice };
  }
  let done: PerpPlan = { ...plan, action };
  let g = validatePerpAction(action, {
    config,
    paused: false, // the loop never evaluates a paused strategy
    localWallet: deps.localWallet,
    now,
    opensToday: perpOpensToday(st, now),
    pendingTx: st.pendingSignature !== null,
    equityUsd: equity,
    startEquityUsd: st.startEquityUsd,
    signalAgeMs: reading.ageMs,
    markPrice: P,
    oraclePrice: pyth,
  });
  // An open refused only because the quoted liquidation price sits too close to the stop (high
  // leverage with a wide stop) holds with that reason: nothing changes until the leverage or the stop
  // bounds do, so it does not count toward a stand-down the way a refusal would.
  if (action.kind === "OPEN" && !g.ok && g.violations.every((v) => v.rule === "perp_liq_buffer")) {
    const reason = `${g.violations[0]!.message} Holding: lower the leverage or the stop bounds to open.`.slice(0, 400);
    done = { ...plan, action: HOLD_PERP(config.market, reason, balances.sol), code: "liq_buffer" };
    action = done.action;
    g = { ...g, ok: true, violations: [] };
  }
  // An open refused only because Pyth can't vouch for the venue's price holds with that reason too:
  // it is the market, not the strategy, so it says so once and never stands the strategy down.
  if (action.kind === "OPEN" && !g.ok && g.violations.every((v) => v.rule === "perp_oracle_divergence")) {
    const reason = `${g.violations.map((v) => v.message).join(" ")} Holding: no new position until the prices agree.`.slice(0, 400);
    // Two codes, so a change from "no price" to "prices disagree" is said too.
    done = { ...plan, action: HOLD_PERP(config.market, reason, balances.sol), code: pyth === null ? "pyth_unread" : "pyth_divergence" };
    action = done.action;
    g = { ...g, ok: true, violations: [] };
  }
  const kind = action.kind;

  const shown = perpMainPosition(positions, st.position);
  const receiptPerp = (status: PerpTxStatus | "hold" | "blocked", sigs: string[], money = NO_MONEY): PerpReceipt => {
    const p = done.position ?? shown;
    const opening = kind === "OPEN";
    return {
      action: kind,
      market: config.market,
      side: action.side ?? p?.side ?? null,
      sizeUsd: opening ? action.sizeUsd : (p?.sizeUsd ?? 0),
      collateralUsd: opening ? action.collateralUsd : (p?.collateralUsd ?? 0),
      leverage: opening ? action.leverage : p && p.collateralUsd > 0 ? p.sizeUsd / p.collateralUsd : null,
      price: P,
      entryPrice: opening ? action.entryPrice : (p?.entryPrice ?? null),
      stopPrice: action.stopPrice ?? p?.stop?.price ?? null,
      liquidationPrice: opening ? action.liquidationPrice : (p?.liquidationPrice ?? null),
      feesUsd: money.feesUsd,
      borrowUsd: money.borrowUsd,
      pnlUsd: money.pnlUsd,
      signal: reading.signal,
      readings: (reading.readings ?? []).slice(0, 5),
      btc,
      signatures: sigs.slice(0, 6),
      brief: perpBrief(done, status, money.pnlUsd),
      engine: "rules",
    };
  };

  if (kind === "HOLD") {
    st.summary = summarizePerp(config, deps, market, positions, balances, st, perpBrief(done, "hold"));
    if (done.code === "loss_limit") {
      // Out of the market past the loss limit: stand down, with one receipt saying why.
      st.lastHoldCode = done.code;
      c.standDown("drawdown", "paused_drawdown", lossNote(config, equity, st, false), equity);
      return true;
    }
    // A hold writes a receipt only when its reason changes: the log shows changes, not every tick.
    if (done.code !== st.lastHoldCode) {
      st.lastHoldCode = done.code;
      c.addReceipt({ status: "hold", note: action.reason, intentHash: null, portfolioValueUsd: equity, perp: receiptPerp("hold", []) });
    }
    return true;
  }
  st.lastHoldCode = null;

  if (!g.ok) {
    state.consecutiveBlocked++;
    st.summary = summarizePerp(config, deps, market, positions, balances, st, perpBrief(done, "blocked"));
    const note = g.violations.map((v) => v.message).join(" ").slice(0, 500);
    c.addReceipt({ status: "blocked", note, intentHash: null, portfolioValueUsd: equity, perp: receiptPerp("blocked", []), perpViolations: g.violations });
    if (state.consecutiveBlocked >= PERP_STAND_DOWN_AFTER_BLOCKED) {
      c.standDown("blocked", "paused_blocked", `The limits refused ${state.consecutiveBlocked} perp actions in a row (latest: ${g.violations[0]!.rule}). Adjust the strategy, then resume.`, equity);
    }
    return true;
  }

  const r = await execute(deps.venue, c.signer, config, done, req, quote).catch(
    (e: unknown): PerpTxResult => ({ status: "failed", signatures: [], settled: false, note: `The venue failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) }),
  );
  const sigs = r.signatures;
  const failed = r.status === "failed";
  if (r.status === "submitted" && !r.settled && sigs.length) {
    st.pendingSignature = sigs.at(-1)!;
    st.pendingSince = now;
    st.pendingAction = kind;
  }

  let money = NO_MONEY;
  if (kind === "OPEN" && req && quote && !failed) {
    // An open that went through, or was simulated, counts toward today's limit.
    st.opensToday = perpOpensToday(st, now) + 1;
    st.opensDay = utcDay(now);
    money = { ...NO_MONEY, feesUsd: Math.max(0, req.collateralUsd - quote.collateralUsd) };
    if (r.status === "submitted") {
      st.feesPaidUsd += money.feesUsd;
      st.position = {
        address: r.position ?? "",
        side: quote.side,
        entryPrice: quote.entryPrice,
        stopPrice: action.stopPrice,
        sizeUsd: quote.sizeUsd,
        collateralUsd: quote.collateralUsd,
        liquidationPrice: quote.liquidationPrice,
        borrowOwedUsd: 0,
        unrealizedPnlUsd: 0,
        openFeesUsd: money.feesUsd,
        openedAt: now,
      };
      st.stopMissingSince = null;
    }
  }
  if (kind === "SET_STOP" && r.status === "submitted" && st.position && done.position && perpSamePosition(done.position, st.position)) {
    st.position.stopPrice = action.stopPrice;
  }
  if (kind === "CLOSE" && done.position) {
    const p = done.position;
    const held = st.position && perpSamePosition(p, st.position) ? st.position : null;
    money = { feesUsd: closeFeeUsd(p.sizeUsd, market.feePct), borrowUsd: p.borrowOwedUsd, pnlUsd: closedPnl(held, p.unrealizedPnlUsd) };
    // A close of the remembered position that is not yet confirmed is booked once the chain shows it gone.
    if (r.status === "submitted" && (r.settled || !held)) {
      book(st, money);
      if (held) {
        st.position = null;
        st.stopMissingSince = null;
      }
    }
  }
  if (!failed) st.lastActionAt = now;

  // Re-read the chain for the dashboard after a real action. The open carries its stop: one that
  // landed without it starts the grace period now.
  let pos2 = positions;
  let bal2 = balances;
  if (r.status === "submitted" || (failed && sigs.length)) {
    const again = await Promise.all([deps.venue.positions(owner, config.market), deps.venue.balances(owner)]).catch(() => null);
    if (again) [pos2, bal2] = again;
    const held = st.position;
    const live = held ? pos2.find((p) => perpSamePosition(p, held)) : undefined;
    if (held && live) {
      held.address = live.address;
      st.stopMissingSince = live.stop ? null : (st.stopMissingSince ?? now);
    }
  }
  const equity2 = perpEquityUsd(bal2, pos2, P);
  st.summary = summarizePerp(config, deps, market, pos2, bal2, st, perpBrief(done, r.status, money.pnlUsd));
  const note = failed ? (r.note ?? "A perp transaction failed.") : r.note;
  c.addReceipt({ status: r.status, note: note?.slice(0, 500) ?? null, intentHash: sigs.at(-1) ?? null, portfolioValueUsd: equity2, perp: receiptPerp(r.status, sigs, money) });

  if (failed) {
    if (refused(equity2)) return true;
    // A stop that fails to land is bounded by the grace period, and the close after it does count.
    if (kind !== "SET_STOP") {
      state.consecutiveFailed++;
      if (state.consecutiveFailed >= PERP_STAND_DOWN_AFTER_FAILED) {
        const open = st.position ? " A position is still open on the venue." : "";
        c.standDown("failing", "paused_failing", `Perp transactions failed ${state.consecutiveFailed} times in a row, so the agent paused.${open} Check the perp wallet, then resume.`, equity2);
      }
    }
    return true;
  }
  state.consecutiveFailed = 0;
  state.consecutiveBlocked = 0;
  // Past the loss limit the position is closed first, then the agent stands down.
  if (plan.code === "loss_limit") c.standDown("drawdown", "paused_drawdown", lossNote(config, equity2, st, true), equity2);
  return true;
}

/**
 * Follow the chain. A remembered position that is gone (with no transaction in flight) was an open
 * that never landed, the agent's own close confirming late, or a close without the agent: that last
 * one gets one receipt with its event, and a stop-out or liquidation blocks its side. A position the
 * agent does not know is adopted, with the stop resting on it if any.
 */
async function reconcile(c: PerpEvalContext, deps: PerpDeps, st: PerpState, market: PerpMarketState, positions: readonly PerpPositionState[], equity: number): Promise<void> {
  const settled = st.pendingSignature === null;
  const held = st.position;
  if (held && settled && !positions.some((p) => perpSamePosition(p, held))) {
    if (st.pendingAction === "CLOSE") book(st, { feesUsd: closeFeeUsd(held.sizeUsd, market.feePct), borrowUsd: held.borrowOwedUsd, pnlUsd: closedPnl(held, held.unrealizedPnlUsd) });
    else if (st.pendingAction !== "OPEN") await recordGone(c, deps, st, held, market, equity); // an open that never landed leaves nothing to record
    st.position = null;
    st.stopMissingSince = null;
  }
  if (settled) st.pendingAction = null;

  const main = perpMainPosition(positions, st.position);
  if (main) {
    const known = st.position && perpSamePosition(main, st.position) ? st.position : null;
    st.position = {
      address: main.address,
      side: main.side,
      entryPrice: main.entryPrice,
      stopPrice: known?.stopPrice ?? main.stop?.price ?? null,
      sizeUsd: main.sizeUsd,
      collateralUsd: main.collateralUsd,
      liquidationPrice: main.liquidationPrice,
      borrowOwedUsd: main.borrowOwedUsd,
      unrealizedPnlUsd: main.unrealizedPnlUsd,
      openFeesUsd: known?.openFeesUsd ?? 0,
      openedAt: known?.openedAt ?? main.openedAt ?? c.now,
    };
    st.stopMissingSince = main.stop ? null : (st.stopMissingSince ?? c.now);
  } else if (settled) {
    st.position = null;
    st.stopMissingSince = null;
  }
  st.lastClosedCheckAt = c.now;
}

/** A remembered position closed without the agent: say what happened, once. */
async function recordGone(c: PerpEvalContext, deps: PerpDeps, st: PerpState, held: PerpHeldPosition, market: PerpMarketState, equity: number): Promise<void> {
  const P = market.price;
  // Jupiter reuses a side's position account: only a close after the agent last saw this one open is its close.
  const from = Math.max(0, Math.max(st.lastClosedCheckAt ?? 0, held.openedAt ?? 0) - CLOSE_TIME_SLACK_MS);
  const reported = await deps.venue.closedSince(c.signer.publicKey, c.config.market, from).catch(() => []);
  const closed = reported.filter((x) => perpSamePosition(x, held) && x.closedAt >= from).at(-1) ?? null;
  // A venue that reports nothing: read it from the price, through the liquidation price or the stop.
  const through = (level: number | null) => level !== null && (held.side === "long" ? P <= level : P >= level);
  const event = closed?.reason ?? (through(held.liquidationPrice) ? "liquidated" : through(held.stopPrice) ? "stop_out" : "closed_elsewhere");
  const venuePnl = closed?.pnlUsd ?? (event === "liquidated" ? -held.collateralUsd : null);
  const money = { feesUsd: closeFeeUsd(held.sizeUsd, market.feePct), borrowUsd: held.borrowOwedUsd, pnlUsd: venuePnl === null ? null : closedPnl(held, venuePnl) };
  book(st, money);
  if (event !== "closed_elsewhere") {
    st.blockedSide = held.side;
    st.blockedAt = closed?.closedAt ?? c.now;
  }
  const brief = perpEventBrief(event, held.side, closed?.exitPrice ?? null, money.pnlUsd);
  c.addReceipt({
    // The agent sent nothing now: its stop filled (a trade, filed with the trades), the position was
    // liquidated (its protection failed), or someone else closed it.
    status: event === "stop_out" ? "submitted" : event === "liquidated" ? "failed" : "hold",
    note: brief,
    intentHash: null,
    portfolioValueUsd: equity,
    perp: {
      action: "CLOSE",
      market: c.config.market,
      side: held.side,
      sizeUsd: held.sizeUsd,
      collateralUsd: held.collateralUsd,
      leverage: held.collateralUsd > 0 ? held.sizeUsd / held.collateralUsd : null,
      price: P,
      entryPrice: held.entryPrice,
      stopPrice: held.stopPrice,
      liquidationPrice: held.liquidationPrice,
      ...money,
      signal: st.signal,
      readings: st.readings.slice(0, 5),
      btc: st.btc,
      event,
      signatures: [],
      brief,
      engine: "rules",
    },
  });
}

/** A closed trade's P&L: the venue's (after the close fee and borrow) less what the open cost. */
const closedPnl = (held: PerpHeldPosition | null, venuePnlUsd: number) => venuePnlUsd - (held?.openFeesUsd ?? 0);
const closeFeeUsd = (sizeUsd: number, feePct: number) => (sizeUsd * feePct) / 100;

function book(st: PerpState, m: { feesUsd: number; borrowUsd: number; pnlUsd: number | null }): void {
  if (m.pnlUsd !== null) st.realizedPnlUsd += m.pnlUsd;
  st.feesPaidUsd += m.feesUsd;
  st.borrowPaidUsd += m.borrowUsd;
}

function lossNote(config: PerpConfig, equityUsd: number, st: PerpState, closed: boolean): string {
  const did = closed ? "closed the position and stood down" : "stays out and stood down";
  return `Equity ${usd(equityUsd)} is ${config.maxLossPct}% or more under the first funded ${usd(st.startEquityUsd ?? 0)}, so the agent ${did}. Edit the strategy to start again.`;
}

/** Carry out a plan that passed the limits: the open (with its stop), the stop, or the close. */
async function execute(venue: PerpVenue, signer: PerpSigner, config: PerpConfig, plan: PerpPlan, req: PerpOpenRequest | null, quote: PerpOpenQuote | null): Promise<PerpTxResult> {
  const a = plan.action;
  if (a.kind === "OPEN" && req && quote) return venue.open(signer, req, quote);
  if (a.kind === "SET_STOP" && plan.position && a.stopPrice !== null) return venue.setStop(signer, plan.position, a.stopPrice);
  if (a.kind === "CLOSE" && plan.position) return venue.close(signer, plan.position, config.maxSlippageBps);
  return { status: "failed", signatures: [], settled: false, note: `Nothing to carry out for ${a.kind}.` };
}

/** The dashboard's view of the account (sealed to the user in the snapshot). */
export function summarizePerp(
  config: PerpConfig,
  deps: Pick<PerpDeps, "venue">,
  market: PerpMarketState,
  positions: readonly PerpPositionState[],
  balances: PerpBalances,
  st: PerpState,
  brief: string,
): PerpPositionSummary {
  const main = perpMainPosition(positions, st.position);
  const held = main && st.position && perpSamePosition(main, st.position) ? st.position : null;
  return {
    market: config.market,
    venue: deps.venue.kind,
    wallet: st.wallet,
    side: main?.side ?? null,
    sizeUsd: main?.sizeUsd ?? 0,
    collateralUsd: main?.collateralUsd ?? 0,
    leverage: main && main.collateralUsd > 0 ? main.sizeUsd / main.collateralUsd : null,
    entryPrice: main?.entryPrice ?? null,
    markPrice: market.price,
    liquidationPrice: main?.liquidationPrice ?? null,
    stopPrice: main?.stop?.price ?? null,
    // After every fee, as realized P&L counts it: the venue's figure less what the open cost.
    unrealizedPnlUsd: positions.reduce((s, p) => s + p.unrealizedPnlUsd, 0) - (held?.openFeesUsd ?? 0),
    realizedPnlUsd: st.realizedPnlUsd,
    feesPaidUsd: st.feesPaidUsd,
    borrowPaidUsd: st.borrowPaidUsd,
    equityUsd: perpEquityUsd(balances, positions, market.price),
    startEquityUsd: st.startEquityUsd,
    readings: st.readings.slice(0, 5),
    signal: st.signal,
    signalBarAt: st.signalBarAt,
    dailySigma: st.sigma,
    borrowPctPerHour: { long: market.borrowPctPerHour.long, short: market.borrowPctPerHour.short },
    btc: st.btc,
    brief: brief.slice(0, 400),
  };
}

/** Pyth's fresh price for the market's asset, or null (unknown market, stale, or unreachable). */
async function oraclePrice(oracle: UsdOracle, market: string): Promise<number | null> {
  const symbol = perpMarket(market)?.pythSymbol;
  if (!symbol) return null;
  const q = await oracle.usd([symbol]).catch(() => ({}) as Awaited<ReturnType<UsdOracle["usd"]>>);
  return q[symbol]?.price ?? null;
}
