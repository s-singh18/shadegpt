"use client";
// A one-line status for an agent page: can your agents trade from this account yet? The keys are
// account-wide, so the fix lives in the account sidebar.
import { useTestnetSetup } from "@/lib/client/hooks";
import { NEAR_NETWORK } from "@/lib/client/wallet";
import { Pill } from "../ui";
import { useAccountDrawer } from "./AccountDrawer";
import { RPC_URL } from "./TestnetSetupCard";

function TestnetStatus() {
  const { data } = useTestnetSetup(RPC_URL);
  if (!data) return <Pill tone="dim">checking…</Pill>;
  return data.ready ? <Pill tone="good">✓ ready</Pill> : <Pill tone="warn">setup needed</Pill>;
}

export function TradingAccessLine() {
  const { openAccount } = useAccountDrawer();
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-sm border border-line bg-panel-2/40 px-3 py-2 text-sm">
      <span className="font-mono text-[11px] uppercase text-faint">Trading access</span>
      {NEAR_NETWORK === "testnet" && <TestnetStatus />}
      <span className="text-dim">Keys and balance are shared by all your agents.</span>
      <button type="button" onClick={() => openAccount("access")} className="ml-auto text-accent hover:underline">
        Manage in account →
      </button>
    </div>
  );
}
