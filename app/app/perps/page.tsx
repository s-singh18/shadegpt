import type { Metadata } from "next";
import { Planned } from "@/components/Planned";

export const metadata: Metadata = { title: "Perps" };

export default function PerpsPage() {
  return (
    <Planned
      kicker="▶ Trade"
      title="Perps"
      intro="Leveraged long and short positions on NEAR, BTC, ETH and SOL, filled against the Shade liquidity pool at the oracle price."
      heading="Leverage with hard limits"
      body="You and your agents trade against the pool, not an order book. Agents get leverage only within limits you set in code: max leverage, max open interest, a liquidation buffer and a daily fee budget. Over-limit trades are rejected, never scaled down."
      privacy="Orders stay sealed until they execute and your position isn't linked to your wallet, but the position itself is visible on chain. Fully hidden positions need encrypted state (Arcium), a later phase."
      ideas={[
        ["Oracle fills", "Positions fill at the Pyth price plus spread and impact, so there is no public order to front-run."],
        ["Agent leverage", "Copilot-only at first: every leveraged agent trade needs your signature."],
        ["Liquidation guard", "Exits on liquidation distance run in code before the model, like stop-loss and take-profit today."],
      ]}
    />
  );
}
