"use client";
// A one-line status for an agent page: can your agents trade yet? The vault and the agent's access
// to it are account-wide, not per agent, so the fix lives in the account sidebar.
import { useVault } from "@/lib/client/hooks";
import { VAULT_PROGRAM_ID } from "@/lib/client/solana";
import { useApp } from "../Providers";
import { Pill } from "../ui";
import { useAccountDrawer } from "./AccountDrawer";

function VaultStatus() {
  const { enclave } = useApp();
  const { data, error } = useVault();
  if (!VAULT_PROGRAM_ID) return <Pill tone="dim">mock ledger</Pill>;
  if (!data)
    return error ? (
      <span title={error}>
        <Pill tone="warn">couldn&apos;t read vault</Pill>
      </span>
    ) : (
      <Pill tone="dim">checking…</Pill>
    );
  if (!data.state) return <Pill tone="warn">create a vault</Pill>;
  const agent = enclave?.agentSolanaDelegate?.delegate ?? null;
  if (!data.state.delegate) return <Pill tone="warn">give the agent access</Pill>;
  if (data.state.delegate !== agent) return <Pill tone="warn">delegate is another key</Pill>;
  return <Pill tone="good">✓ ready</Pill>;
}

export function TradingAccessLine() {
  const { openAccount } = useAccountDrawer();
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-sm border border-line bg-panel-2/40 px-3 py-2 text-sm">
      <span className="font-mono text-[11px] uppercase text-faint">Trading vault</span>
      <VaultStatus />
      <span className="text-dim">All your agents trade one vault that only your wallet can withdraw from.</span>
      <button type="button" onClick={() => openAccount("access")} className="ml-auto text-accent hover:underline">
        Manage in account →
      </button>
    </div>
  );
}
