import type { Metadata } from "next";
import { Gate } from "@/components/Gate";
import { PageTitle, SubTabs } from "@/components/game";
import { VAULT_TABS } from "@/lib/tabs";
import { AgentKeyCard } from "@/components/vault/AgentKeyCard";
import { BalanceCard } from "@/components/vault/BalanceCard";
import { DepositCard } from "@/components/vault/DepositCard";
import { ReceiptList } from "@/components/vault/ReceiptList";
import { StrategyList } from "@/components/vault/StrategyList";

export const metadata: Metadata = { title: "My vaults" };

export default function VaultPage() {
  return (
    <>
      <PageTitle kicker="▶ Your stash" title="Vaults">
        Your private, encrypted vault: balance, sealed strategies and receipts only you can read.
      </PageTitle>
      <SubTabs tabs={VAULT_TABS} />
      <Gate>
      <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
        <div className="space-y-6">
          <BalanceCard />
          <StrategyList />
          <ReceiptList />
        </div>
        <aside className="space-y-6">
          <AgentKeyCard />
          <DepositCard />
        </aside>
      </div>
      </Gate>
    </>
  );
}
