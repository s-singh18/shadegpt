import type { Metadata } from "next";
import { PageTitle, PreviewNote } from "@/components/game";
import { PerpsPage } from "@/components/perps/PerpsPage";

export const metadata: Metadata = { title: "Perps" };

export default function Page() {
  return (
    <>
      <PageTitle kicker="▶ Trade" title="Perps">
        Long or short SOL, BTC and ETH with up to 3x leverage, backed by one shared pool.
      </PageTitle>
      <PreviewNote>
        Prices are live. The balance, the pool and every position are sample data. Nothing is signed or sent, no real funds move, and reloading the page starts over.
      </PreviewNote>
      <PerpsPage />
    </>
  );
}
