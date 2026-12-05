import type { Metadata } from "next";
import { EarnMarkets } from "@/components/earn/EarnMarkets";
import { PageTitle } from "@/components/game";

export const metadata: Metadata = { title: "Earn" };

export default function EarnPage() {
  return (
    <>
      <PageTitle kicker="▶ Private yield" title="Earn">
        Lend and borrow NEAR and USDC without showing anyone your position. Balances live sealed inside the enclave; only pool totals are public.
      </PageTitle>
      <EarnMarkets />
    </>
  );
}
