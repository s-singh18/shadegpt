"use client";
// What YOUR OWN NEAR account holds, read straight from the chain. The agent holds no key for this
// account and cannot touch any of it; the capital it can actually trade lives on the separate
// trading account below.
//
// NEAR is the chain's own `view_account` figure. A wallet may show slightly less: Meteor, for
// one, subtracts the account's storage stake and a 0.2 NEAR buffer of its own. Only the tokens
// the agent can trade are listed, so this total is not the whole wallet.
import type { AccountHoldings } from "@/lib/client/testnetSetup";
import { ChainHoldings } from "./ChainHoldings";

export function WalletHoldings({ data, hidden }: { data: AccountHoldings | null; hidden: boolean }) {
  return (
    <ChainHoldings
      data={data}
      hidden={hidden}
      testId="wallet-holdings"
      note="Your own account, read from the chain · NEAR includes wrapped NEAR · priced from Rhea's testnet pool · tradeable assets only"
    />
  );
}
