import { Suspense } from "react";
import { StrategyRedirect } from "./StrategyPageClient";
import { Loading } from "@/components/ui";

// Strategy now lives on each agent's page. Old links land in the right place.
export default function StrategyPage() {
  return (
    <Suspense fallback={<Loading />}>
      <StrategyRedirect />
    </Suspense>
  );
}
