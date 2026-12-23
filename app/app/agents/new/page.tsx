import type { Metadata } from "next";
import { Suspense } from "react";
import { CreateAgent } from "@/components/agents/CreateAgent";
import { Gate } from "@/components/Gate";
import { PageTitle } from "@/components/game";
import { Loading } from "@/components/ui";

export const metadata: Metadata = { title: "Create agent" };

export default function NewAgentPage() {
  return (
    <>
      <PageTitle kicker="▶ New recruit" title="Create agent">
        Pick the kind of work, then give your agent its brief and its limits.
      </PageTitle>
      <Gate>
        <Suspense fallback={<Loading />}>
          <CreateAgent />
        </Suspense>
      </Gate>
    </>
  );
}
