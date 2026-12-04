import type { Metadata } from "next";
import { Suspense } from "react";
import { Gate } from "@/components/Gate";
import { StrategyPageClient } from "./StrategyPageClient";

export const metadata: Metadata = { title: "Strategy builder" };

export default function StrategyPage() {
  return (
    <Gate>
      <h1 className="mb-6 text-2xl font-semibold">Strategy builder</h1>
      <Suspense fallback={<p className="text-dim">Loading…</p>}>
        <StrategyPageClient />
      </Suspense>
    </Gate>
  );
}
