import type { Metadata } from "next";
import { PageTitle, SubTabs } from "@/components/game";
import { StrategyVaults } from "@/components/vaults/StrategyVaults";
import { VAULT_TABS } from "@/lib/tabs";

export const metadata: Metadata = { title: "Vaults" };

export default function VaultsPage() {
  return (
    <>
      <PageTitle kicker="▶ Loot room" title="Vaults">
        Stake, earn, or hand a vault to an agent crew. Rarer chests run more agents.
      </PageTitle>
      <SubTabs tabs={VAULT_TABS} />
      <StrategyVaults />
    </>
  );
}
