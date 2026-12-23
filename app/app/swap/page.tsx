import type { Metadata } from "next";
import { Planned } from "@/components/Planned";

export const metadata: Metadata = { title: "Swap" };

export default function SwapPage() {
  return (
    <Planned
      kicker="▶ Trade"
      title="Swap"
      intro="Swap NEAR, USDC, BTC, ETH and SOL across chains through NEAR Intents, with your agents' trades on the chart."
      heading="Two ways to swap"
      body="Every manual swap is signed by your wallet. Direct sends it from your wallet. Private signs an order that is sealed to the enclave and filled from your agent trading account, so our server never sees it."
      privacy="Direct is public. Private hides the order from our server; settlement is still on chain. Funding through Confidential Intents will also unlink your wallet from the trading account."
      ideas={[
        ["Cross-chain routes", "Quotes from NEAR Intents solvers. Pay on one chain, receive on another."],
        ["Agent trades on the chart", "Markers for each trade your agents made, decrypted in your browser from their receipts, with an equity curve."],
        ["Limit and DCA", "Orders you sign once and the enclave holds until they trigger, under the same guardrails as agents."],
      ]}
    />
  );
}
