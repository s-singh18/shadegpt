import type { Metadata } from "next";
import { Suspense } from "react";
import { AgentPageClient } from "./AgentPageClient";

export const metadata: Metadata = { title: "Agent" };

// Not async: the params promise is resolved inside the Suspense boundary, so the shell prerenders.
export default function AgentRoute({ params }: PageProps<"/agents/[id]">) {
  return (
    <Suspense fallback={<p className="text-dim">Loading…</p>}>
      <AgentPageClient params={params} />
    </Suspense>
  );
}
