import type { Metadata } from "next";
import { MyAgents } from "@/components/agents/MyAgents";
import { Gate } from "@/components/Gate";
import { CreateAgentButton, PageTitle, SubTabs } from "@/components/game";
import { AGENT_TABS } from "@/lib/tabs";

export const metadata: Metadata = { title: "My agents" };

export default function MyAgentsPage() {
  return (
    <>
      <PageTitle kicker="▶ Your team" title="Agents" action={<CreateAgentButton />}>
        The agents working for you. Open one to see how it&apos;s doing and change its job.
      </PageTitle>
      <SubTabs tabs={AGENT_TABS} />
      <Gate>
        <MyAgents />
      </Gate>
    </>
  );
}
