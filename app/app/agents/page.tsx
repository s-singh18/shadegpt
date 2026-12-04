import type { Metadata } from "next";
import { Marketplace } from "@/components/agents/Marketplace";
import { CreateAgentButton, PageTitle, SubTabs } from "@/components/game";
import { AGENT_TABS } from "@/lib/tabs";

export const metadata: Metadata = { title: "Agents" };

export default function AgentsPage() {
  return (
    <>
      <PageTitle kicker="▶ Hire your crew" title="Agents" action={<CreateAgentButton />}>
        Agents are workers with a job. Pick one, brief it in plain English, and set the limits it works within.
      </PageTitle>
      <SubTabs tabs={AGENT_TABS} />
      <Marketplace />
    </>
  );
}
