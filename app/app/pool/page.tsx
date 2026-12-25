import type { Metadata } from "next";
import { Suspense } from "react";
import { Planned } from "@/components/Planned";
import { LiquidityPanel } from "@/components/pool/LiquidityPanel";

export const metadata: Metadata = { title: "Pool" };

export default function PoolPage() {
  return (
    <Planned
      kicker="▶ Trade"
      title="Pool"
      intro="Deposit into the Shade liquidity pool (SHLP, working name). The pool is the counterparty to perps and provides swap liquidity."
      heading="You hold the shares"
      body="The pool is a smart contract, not an account we control. You mint pool shares when you deposit and burn them to withdraw, without us. No admin key can move pool funds; our agent only runs keeper jobs anyone could run."
      privacy="Deposits are public for now. Hiding each depositor's share needs an Arcium encrypted ledger, a later phase. Pool size and open interest stay public, because they set the share price."
      live={
        <Suspense>
          <LiquidityPanel />
        </Suspense>
      }
      ideas={[
        ["Yield", "A share of open, close, borrow and swap fees and liquidation remainders. Traders' profits are the pool's loss, so it carries real risk."],
        ["AI credits", "Part of the fees accrues to depositors as credits for running agents. Not a token and not redeemable for cash."],
        ["Assets", "USDC, SOL, BTC and ETH, each with a target weight and open-interest caps."],
      ]}
    />
  );
}
