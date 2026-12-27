// A perp strategy's own state, sealed with the rest of the strategy's checkpoint. It lives here,
// not in state.ts, while other sessions edit that file: the wiring adds `perp: PerpState.optional()`
// to StrategyState. This file must never import from "../state": state.ts will import it, and a
// cycle would leave PerpState undefined when StrategyState is built.
import { PerpBtcReading, PerpPositionSummary, PerpSide } from "@shade/shared";
import { z } from "zod";

/** The position the agent believes is open: re-read from the chain every evaluation. */
export const PerpHeldPosition = z.object({
  /** The position account (Jupiter: the position PDA, one per side and reused); "" until the venue names it. */
  address: z.string().max(64),
  side: PerpSide,
  entryPrice: z.number(),
  /**
   * The stop fixed at entry, never moved. null for a position the agent adopted from the chain with
   * no stop resting on it: the rules then recompute one from the entry.
   */
  stopPrice: z.number().nullable(),
  sizeUsd: z.number(),
  /** Collateral after the open's fees, as the venue holds it. */
  collateralUsd: z.number(),
  liquidationPrice: z.number(),
  /** As last read from the chain: borrow owed, and the P&L at the mark after the close fee and borrow, USD. */
  borrowOwedUsd: z.number(),
  unrealizedPnlUsd: z.number(),
  /** What the open cost: the collateral posted less what reached the position (0 when adopted), USD. */
  openFeesUsd: z.number(),
  openedAt: z.number().nullable(),
});
export type PerpHeldPosition = z.infer<typeof PerpHeldPosition>;

/**
 * A perp strategy's state. The chain is the source of truth for the position and the wallet: this
 * keeps what the chain cannot say (the stop fixed at entry, a side blocked after a stop-out, today's
 * opens, a transaction still in flight, the first funded equity, running totals for the dashboard).
 */
export const PerpState = z.object({
  /** The agent's perp wallet: public, as is the position on it. */
  wallet: z.string().max(44).nullable(),
  /**
   * The address whose chain state the evaluations read: the wallet, or another funded address in a
   * dry run (PERP_SIMULATE_AS). When it changes, the state starts again. Null in states from before.
   */
  readsAs: z.string().max(44).nullable().default(null),
  /**
   * The venue the record comes from. The mock and Jupiter read the same wallet address, so a switch
   * (the mock run, then the dry run) starts the state again too. Null in states from before: those
   * come from the mock, the only venue that ran before this field.
   */
  venue: z.enum(["mock", "jupiter"]).nullable().default(null),
  position: PerpHeldPosition.nullable(),
  /**
   * After a stop-out or a liquidation: the side that may not be re-entered until the held signal is
   * something other than it (the backtest engine's `blocked`), and when the position closed.
   */
  blockedSide: PerpSide.nullable(),
  blockedAt: z.number().nullable(),
  /** The last fresh reading: the signal, its trend readings (fractions) and the decision bar's open time, ms. */
  signal: z.number().int().min(-1).max(1).nullable(),
  readings: z.array(z.number()).max(5),
  signalBarAt: z.number().nullable(),
  /** Daily σ at that decision bar (a fraction), for the dashboard's stop preview. */
  sigma: z.number().nullable().default(null),
  /** BTC's return at that decision bar, for the short filter; null when it is off or unread. */
  btc: PerpBtcReading.nullable().default(null),
  /** Opens on opensDay (simulated ones count, so a dry run stops where mainnet would). */
  opensToday: z.number().int().min(0),
  opensDay: z.string().nullable(),
  /** Equity when the wallet was first funded (at least $10): the loss limit counts from here. */
  startEquityUsd: z.number().nullable(),
  /** A transaction sent but not yet confirmed or failed: no new action until it resolves. */
  pendingSignature: z.string().max(100).nullable(),
  pendingSince: z.number().nullable(),
  /**
   * What that transaction was. Kept after the signature resolves until the next read of the chain,
   * which says what became of it: an open that never landed, or a close that did.
   */
  pendingAction: z.enum(["OPEN", "CLOSE", "SET_STOP"]).nullable(),
  /** When the position was first seen with no stop resting on the venue; null while it has one. */
  stopMissingSince: z.number().nullable(),
  /** Running totals, USD: closed trades' P&L after all fees and borrow, fees paid, borrow paid. */
  realizedPnlUsd: z.number(),
  feesPaidUsd: z.number(),
  borrowPaidUsd: z.number(),
  /** The last hold's reason code: a hold writes a receipt only when its reason changes. */
  lastHoldCode: z.string().max(40).nullable(),
  lastActionAt: z.number().nullable(),
  /** When the chain was last read: closes the venue reports from here on are new (Jupiter reuses position accounts). */
  lastClosedCheckAt: z.number().nullable(),
  /** The last evaluation's dashboard summary (sealed in the snapshot). */
  summary: PerpPositionSummary.nullable(),
});
export type PerpState = z.infer<typeof PerpState>;

export function freshPerpState(): PerpState {
  return {
    wallet: null,
    readsAs: null,
    venue: null,
    position: null,
    blockedSide: null,
    blockedAt: null,
    signal: null,
    readings: [],
    signalBarAt: null,
    sigma: null,
    btc: null,
    opensToday: 0,
    opensDay: null,
    startEquityUsd: null,
    pendingSignature: null,
    pendingSince: null,
    pendingAction: null,
    stopMissingSince: null,
    realizedPnlUsd: 0,
    feesPaidUsd: 0,
    borrowPaidUsd: 0,
    lastHoldCode: null,
    lastActionAt: null,
    lastClosedCheckAt: null,
    summary: null,
  };
}
