import type { Metadata } from "next";
import { Gate } from "@/components/Gate";
import { PageTitle, SubTabs } from "@/components/game";
import { StrategyList } from "@/components/vault/StrategyList";
import { AGENT_TABS } from "@/lib/tabs";

export const metadata: Metadata = { title: "My agents" };

export default function MyAgentsPage() {
  return (
    <>
      <PageTitle kicker="▶ Your squad" title="Agents">
        Each sealed strategy is a briefing for your agent. Pause, resume or re-brief it here.
      </PageTitle>
      <SubTabs tabs={AGENT_TABS} />
      <Gate>
        <StrategyList />
      </Gate>
    </>
  );
}
