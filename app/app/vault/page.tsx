import type { Metadata } from "next";
import { Gate } from "@/components/Gate";
import { AgentKeyCard } from "@/components/vault/AgentKeyCard";
import { BalanceCard } from "@/components/vault/BalanceCard";
import { DepositCard } from "@/components/vault/DepositCard";
import { ReceiptList } from "@/components/vault/ReceiptList";
import { StrategyList } from "@/components/vault/StrategyList";

export const metadata: Metadata = { title: "Vault" };

export default function VaultPage() {
  return (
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
  );
}
