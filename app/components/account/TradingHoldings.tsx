"use client";
// What the agent's trading account holds, read from the chain. Only NEAR and USDC: the other
// assets have no testnet market.
//
// Every figure comes from one call, so native and wrapped NEAR are always read at the same block.
// Reading them from two separate polls would double-count or lose the balance for a whole
// interval whenever a near_deposit landed between the two.
import { TESTNET_GAS_RESERVE_NEAR } from "@shade/shared";
import { useAccountHoldings } from "@/lib/client/hooks";
import { MIN_FUNDING_NEAR } from "@/lib/client/testnetSetup";
import { fmtUnits } from "../ui";
import { ChainHoldings, chainAmounts } from "./ChainHoldings";

export function TradingHoldings({ rpcUrl, tradingAccountId, activating, hidden }: { rpcUrl: string; tradingAccountId: string; activating: boolean; hidden: boolean }) {
  const { data } = useAccountHoldings(rpcUrl, tradingAccountId);
  const near = chainAmounts(data).NEAR;
  // The agent subtracts the gas reserve before it ever sees a balance, so the number it trades
  // against is lower than the one on chain. Say so here rather than let the two look like a bug.
  const tradeable = near === null ? null : Math.max(0, near - TESTNET_GAS_RESERVE_NEAR);

  return (
    <div>
      <ChainHoldings
        data={data}
        hidden={hidden}
        testId="trading-holdings"
        note={
          <>
            <span className="block">Read from the chain · NEAR includes wrapped NEAR · priced from Rhea&apos;s testnet pool</span>
            <span className="block">About {MIN_FUNDING_NEAR} NEAR is account storage and the gas reserve the agent never trades.</span>
          </>
        }
      />
      {!hidden && near !== null && (
        <p className="mt-1 text-xs text-faint" data-testid="trading-tradeable">
          {fmtUnits(near)} NEAR held · <span className="text-dim">{fmtUnits(tradeable!)} tradeable</span> · {TESTNET_GAS_RESERVE_NEAR} kept back for gas
        </p>
      )}
      {activating && (
        <p className="mt-1 text-xs text-faint">
          The agent reports this account as empty until your recovery key is on it, so its own figures stay at $0 until activation finishes.
        </p>
      )}
    </div>
  );
}
