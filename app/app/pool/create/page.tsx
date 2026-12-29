import type { Metadata } from "next";
import { Suspense } from "react";
import { PageTitle } from "@/components/game";
import { CreatePoolForm } from "@/components/pool/CreatePoolForm";

export const metadata: Metadata = { title: "Create a pool" };

export default function CreatePoolPage() {
  return (
    <>
      <PageTitle kicker="▶ Pools" title="Create a pool">
        Open a private pool for any pair: deposit both tokens, pick the fee, and your deposit sets the price. Swaps against it are sealed; only each epoch&apos;s net is public.
      </PageTitle>
      <Suspense>
        <CreatePoolForm />
      </Suspense>
    </>
  );
}
