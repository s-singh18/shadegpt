import { Suspense } from "react";
import { StrategyRedirect } from "./StrategyPageClient";

// Strategy now lives on each agent's page. Old links land in the right place.
export default function StrategyPage() {
  return (
    <Suspense fallback={<p className="text-dim">Loading…</p>}>
      <StrategyRedirect />
    </Suspense>
  );
}
