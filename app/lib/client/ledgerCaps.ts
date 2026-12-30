// The limits the owner set on chain for the agent (Agent access): the enclave refuses a trade over
// them before sending, so a Copilot card can say so before you approve one that can't execute.
import type { PrivateAccount } from "@shade/shared/privateAccount";

const DECIMALS = { SOL: 9, USDC: 6 } as const;
const SECONDS_PER_DAY = 86_400;

type Caps = Pick<PrivateAccount, "maxInBase" | "maxInQuote" | "maxTradesPerDay" | "day" | "tradesToday">;

/**
 * Why the on-chain caps would refuse this proposal, or null when they allow it (or don't apply:
 * an asset other than SOL/USDC, or no agent caps set). The token amount is the card's estimate;
 * the enclave re-prices at execution, so a trade right at the cap can still go either way.
 */
export function ledgerCapIssue(p: { fromAsset: string; amountIn: number }, l: Caps | null, nowMs: number): string | null {
  if (!l || l.maxTradesPerDay === 0) return null;
  if (p.fromAsset !== "SOL" && p.fromAsset !== "USDC") return null;
  const d = DECIMALS[p.fromAsset];
  const cap = p.fromAsset === "SOL" ? l.maxInBase : l.maxInQuote;
  const capText = `${(Number(cap) / 10 ** d).toLocaleString("en-US", { maximumFractionDigits: d })} ${p.fromAsset}`;
  if (Math.round(p.amountIn * 10 ** d) > Number(cap)) return `Over the per-trade cap on your private balance (${capText}).`;
  const today = BigInt(Math.floor(nowMs / 1000 / SECONDS_PER_DAY));
  if (l.day === today && l.tradesToday >= l.maxTradesPerDay) return `Today's ${l.maxTradesPerDay} agent trades on your private balance are used up.`;
  return null;
}
