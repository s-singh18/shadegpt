import type { Metadata } from "next";
import { Marketplace } from "@/components/agents/Marketplace";
import { PageTitle, SubTabs } from "@/components/game";
import { AGENT_TABS } from "@/lib/tabs";

export const metadata: Metadata = { title: "Agents" };

export default function AgentsPage() {
  return (
    <>
      <PageTitle kicker="▶ Select your operative" title="Agents">
        Secret agents that trade for you inside a TEE. Pick one, brief it, set its limits.
      </PageTitle>
      <SubTabs tabs={AGENT_TABS} />
      <Marketplace />
    </>
  );
}
