"use client";
// A one-line status for an agent page: can your agents trade yet? The trading account is
// account-wide, not per agent, so the fix lives in the account sidebar.
import { NEAR_NETWORK } from "@/lib/client/wallet";
import { Pill } from "../ui";
import { useAccountDrawer } from "./AccountDrawer";
import { useSharedTestnetSetup } from "./TestnetSetupProvider";

function TestnetStatus() {
  const { data } = useSharedTestnetSetup();
  if (!data) return <Pill tone="dim">checking…</Pill>;
  if (data.ready) return <Pill tone="good">✓ ready</Pill>;
  return <Pill tone="warn">{data.phase === "activating" ? "adding your key" : data.phase === "active" ? "fund it" : "setup needed"}</Pill>;
}

export function TradingAccessLine() {
  const { openAccount } = useAccountDrawer();
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-sm border border-line bg-panel-2/40 px-3 py-2 text-sm">
      <span className="font-mono text-[11px] uppercase text-faint">
        {NEAR_NETWORK === "testnet" ? "Trading account" : "Trading access"}
      </span>
      {NEAR_NETWORK === "testnet" && <TestnetStatus />}
      <span className="text-dim">
        {NEAR_NETWORK === "testnet" ? "All your agents trade one account you fund." : "Keys and balance are shared by all your agents."}
      </span>
      <button type="button" onClick={() => openAccount("access")} className="ml-auto text-accent hover:underline">
        Manage in account →
      </button>
    </div>
  );
}
