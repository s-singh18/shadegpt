// A fixed plain-language line for each perp action, shown on the position card and in the activity
// log. Deterministic: written from the numbers, never by a model.
import { type PerpReceipt, type PerpSide, perpStopDistancePct } from "@shade/shared";
import type { PerpTxStatus } from "../adapters/perpVenue";
import type { PerpPlan, PerpReading } from "./policy";

export const usd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toFixed(2)}`;
export const px = (n: number) => `$${n.toFixed(2)}`;
/** A lookback as the card says it: 168 h is 7d. */
export const lookbackLabel = (h: number) => (h % 24 === 0 ? `${h / 24}d` : `${h}h`);
const signedPct = (f: number) => `${f < 0 ? "−" : "+"}${Math.abs(f * 100).toFixed(1)}%`;
const clip = (s: string) => s.slice(0, 400);

/** The trend readings as percentages ("7d +3.4%, 14d +7.0%, 30d +15.5%"); "" when there are none. */
export function readingsText(reading: Pick<PerpReading, "lookbacksH" | "readings">): string {
  const r = reading.readings;
  if (!r || r.length !== reading.lookbacksH.length) return "";
  return r.map((x, k) => `${lookbackLabel(reading.lookbacksH[k]!)} ${signedPct(x)}`).join(", ");
}

/** BTC's move for the short filter, as the reasons say it: "+4.1% over 30d". */
export function btcMoveText(b: { lookbackH: number; ret: number }): string {
  return `${signedPct(b.ret)} over ${lookbackLabel(b.lookbackH)}`;
}

/** Holds that end with the trend readings. The reasons about the signal itself already carry them. */
const TREND_CODES = new Set(["blocked", "daily_limit", "borrow_high", "under_min_collateral", "no_fee_sol"]);

export function perpBrief(plan: PerpPlan, status: PerpTxStatus | "hold" | "blocked", pnlUsd: number | null = null): string {
  const a = plan.action;
  const dry = status === "simulated" ? " (simulated, not sent)" : "";
  const trends = TREND_CODES.has(plan.code) ? readingsText(plan.reading) : "";
  const trendLine = trends ? ` Trends: ${trends}.` : "";
  const what = a.kind === "SET_STOP" ? "stop" : a.kind.toLowerCase();
  if (status === "blocked") return clip(`Proposed ${what} refused by the limits. ${a.reason}`);
  if (status === "failed") {
    const left = a.kind === "OPEN" ? "the USDC stays in the wallet" : a.kind === "CLOSE" ? "the position is still open" : "the position has no stop yet";
    const head = a.kind === "SET_STOP" ? "Placing the stop" : what[0]!.toUpperCase() + what.slice(1);
    return clip(`${head} failed; ${left}. ${a.reason}`);
  }
  switch (a.kind) {
    case "HOLD":
      return clip(`${a.reason}${trendLine}`);
    case "OPEN": {
      const side = a.side ?? "long";
      const away = a.entryPrice !== null ? perpStopDistancePct(a.entryPrice, side, a.stopPrice) : null;
      const entry = a.entryPrice !== null ? ` at ${px(a.entryPrice)}` : "";
      const stop = a.stopPrice !== null ? `stop ${px(a.stopPrice)}${away !== null ? ` (${away.toFixed(1)}% away)` : ""}` : "no stop";
      const liq = a.liquidationPrice !== null ? `, liquidation ${px(a.liquidationPrice)}` : "";
      return clip(`Opened a ${a.leverage.toFixed(1)}x ${side} of ${usd(a.sizeUsd)} with ${usd(a.collateralUsd)} collateral${entry}${dry}; ${stop}${liq}. ${a.reason}`);
    }
    case "CLOSE": {
      const size = plan.position ? ` of ${usd(plan.position.sizeUsd)}` : "";
      const pnl = pnlUsd !== null ? `, P&L ${usd(pnlUsd)}` : "";
      return clip(`Closed the ${a.side ?? "position"}${size}${pnl}${dry}. ${a.reason}`);
    }
    case "SET_STOP": {
      const away = a.entryPrice !== null && a.side ? perpStopDistancePct(a.entryPrice, a.side, a.stopPrice) : null;
      const where = a.stopPrice !== null ? ` at ${px(a.stopPrice)}` : "";
      const from = away !== null && a.entryPrice !== null ? `, ${away.toFixed(1)}% from the ${px(a.entryPrice)} entry` : "";
      return clip(`Placed the stop${where}${from}${dry}: none was resting on the venue.`);
    }
  }
}

/** A position that closed without the agent, as the chain showed it. */
export function perpEventBrief(event: NonNullable<PerpReceipt["event"]>, side: PerpSide, exitPrice: number | null, pnlUsd: number | null): string {
  const at = exitPrice !== null ? ` at ${px(exitPrice)}` : "";
  const pnl = pnlUsd !== null ? `, P&L ${usd(pnlUsd)}` : "";
  switch (event) {
    case "stop_out":
      return clip(`The stop closed the ${side}${at}${pnl}. No new ${side} until the signal changes.`);
    case "liquidated":
      return clip(`The ${side} was liquidated${at}${pnl}. No new ${side} until the signal changes.`);
    case "closed_elsewhere":
      return clip(`The ${side} was closed outside the agent${at}${pnl}; the agent follows the chain.`);
  }
}
