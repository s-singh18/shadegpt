import type { Metadata } from "next";
import { Suspense } from "react";
import { SwapPage } from "@/components/swap/SwapPage";
import { Loading } from "@/components/ui";

export const metadata: Metadata = { title: "Swap" };

// The swap card reads the clock (price age), which is request-time, so it renders inside Suspense.
export default function Page() {
  return (
    <Suspense fallback={<Loading />}>
      <SwapPage />
    </Suspense>
  );
}
