import type { Metadata } from "next";
import { Suspense } from "react";
import { PageTitle } from "@/components/game";
import { PoolsTable } from "@/components/pool/PoolsTable";

export const metadata: Metadata = { title: "Pools" };

export default function PoolsPage() {
  return (
    <>
      <PageTitle kicker="▶ Trade" title="Pools">
        Private pools. Shield SOL or USDC once and swap it privately in any pool marked Hub, or move some into a pool&apos;s reserve to earn the fee. Your balance and your position are
        encrypted; only each epoch&apos;s net is public.
      </PageTitle>
      <Suspense>
        <PoolsTable />
      </Suspense>
    </>
  );
}
