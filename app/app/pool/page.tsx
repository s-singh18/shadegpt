import type { Metadata } from "next";
import { Suspense } from "react";
import { PageTitle } from "@/components/game";
import { PoolsTable } from "@/components/pool/PoolsTable";

export const metadata: Metadata = { title: "Pools" };

export default function PoolsPage() {
  return (
    <>
      <PageTitle kicker="▶ Trade" title="Pools">
        Private pools. Shield into a pool&apos;s custody to swap privately, or move some into its reserve to earn the fee. Your position in both is encrypted; only each epoch&apos;s net is
        public.
      </PageTitle>
      <Suspense>
        <PoolsTable />
      </Suspense>
    </>
  );
}
