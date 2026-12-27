// A fixed plain-language line for each LP action, shown on the position card and in the activity
// log. Deterministic: written from the numbers, never by a model (v1).
import { type LpPool, rangeHalfWidthPct } from "@shade/shared";
import type { LpTxStatus } from "../adapters/lpVenue";
import type { LpPlan } from "./policy";

/** What happened to a close's swap back to the deposit mix (see evaluate.ts). */
export type SwapLeg = "done" | "skipped" | "failed" | "refused" | null;

const px = (n: number) => (n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(3) : n.toPrecision(4));

export function lpBrief(plan: LpPlan, pool: LpPool, status: LpTxStatus | "hold" | "blocked", swap: SwapLeg = null): string {
  const a = plan.action;
  const pair = `${pool.symbolB} per ${pool.symbolA}`;
  const dry = status === "simulated" ? " (simulated, not sent)" : "";
  const range = a.lowerPrice !== null && a.upperPrice !== null ? `${px(a.lowerPrice)}–${px(a.upperPrice)} ${pair}` : "";
  const width = a.lowerPrice !== null && a.upperPrice !== null ? `±${rangeHalfWidthPct(a.lowerPrice, a.upperPrice).toFixed(1)}%` : "";
  if (status === "blocked") return `Proposed ${a.kind.toLowerCase()} refused by the limits. ${a.reason}`.slice(0, 400);
  if (status === "failed") return `${a.kind === "HOLD" ? "Action" : a.kind[0] + a.kind.slice(1).toLowerCase()} failed; funds stay in the wallet. ${a.reason}`.slice(0, 400);
  switch (a.kind) {
    case "HOLD":
      return a.reason.slice(0, 400);
    case "OPEN":
      return `Opened ${width} (${range}) with $${a.valueUsd.toFixed(2)}${dry}. ${a.reason}`.slice(0, 400);
    case "REBALANCE":
      return `Recentred to ${width} (${range}) with $${a.valueUsd.toFixed(2)}${dry}. ${a.reason}`.slice(0, 400);
    case "CLOSE": {
      const mix =
        swap === "done" ? ` and swapped $${a.swapUsd.toFixed(2)} back to the deposit's mix${dry}`
        : swap === "skipped" ? `${dry}; the swap back to the deposit's mix waits for the close to settle`
        : swap === "failed" ? `${dry}; the swap back to the deposit's mix failed, so the tokens stay as the position left them`
        : swap === "refused" ? `${dry}; the limits refused the swap back to the deposit's mix, so the tokens stay as the position left them`
        : `${dry}; the tokens are back in the wallet`;
      // The policy's reason ends with the planned swap; the line above already says what happened to it.
      const reason = swap ? a.reason.replace(/ Then swapping .*$/, "") : a.reason;
      return `Closed the position${mix}. ${reason}`.slice(0, 400);
    }
  }
}
