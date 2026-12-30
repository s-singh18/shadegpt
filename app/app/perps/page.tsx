import type { Metadata } from "next";
import { PageTitle } from "@/components/game";
import { PerpsPage } from "@/components/perps/PerpsPage";

export const metadata: Metadata = { title: "Perps" };

export default function Page() {
  return (
    <>
      <PageTitle kicker="▶ Trade" title="Perps">
        Long or short SOL, BTC and ETH with up to 3x leverage, backed by one shared pool.
      </PageTitle>
      <PerpsPage />
    </>
  );
}
