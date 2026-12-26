"use client";
// A one-line status for an agent page: can your agents trade yet? The trading account and the
// agent's access to it are account-wide, not per agent, so the fix lives in the account sidebar.
// Where the private pool is deployed, the trading account is your private balance and the agent is
// its ledger delegate; elsewhere it is the public vault.
import { useVault } from "@/lib/client/hooks";
import { SHADE_POOL } from "@/lib/client/shadePool";
import { VAULT_PROGRAM_ID } from "@/lib/client/solana";
import { useApp } from "../Providers";
import { Pill } from "../ui";
import { usePrivateBalance } from "../swap/common";
import { useAccountDrawer } from "./AccountDrawer";

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function PrivateStatus() {
  const { enclave } = useApp();
  const { pool, poolError, ledger, ledgerLoaded, agentCopyPending } = usePrivateBalance();
  if (poolError)
    return (
      <span title={poolError}>
        <Pill tone="warn">couldn&apos;t read pool</Pill>
      </span>
    );
  if (!pool || !ledgerLoaded) return <Pill tone="dim">checking…</Pill>;
  if (!ledger?.funded) return <Pill tone="warn">shield to start</Pill>;
  const stmt = enclave?.agentSolanaDelegate ?? null;
  if (!ledger.delegate) return <Pill tone="warn">give the agent access</Pill>;
  if (!stmt || ledger.delegate !== stmt.delegate || toHex(ledger.delegateX25519) !== stmt.ledgerX25519) return <Pill tone="warn">delegate is another key</Pill>;
  if (agentCopyPending) return <Pill tone="warn">after your next action</Pill>;
  return <Pill tone="good">✓ ready</Pill>;
}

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
      <span className="font-mono text-[11px] uppercase text-faint">{SHADE_POOL ? "Trading account" : "Trading vault"}</span>
      {SHADE_POOL ? <PrivateStatus /> : <VaultStatus />}
      <span className="text-dim">
        {SHADE_POOL
          ? "All your agents trade one private balance that only your wallet can unshield."
          : "All your agents trade one vault that only your wallet can withdraw from."}
      </span>
      <button type="button" onClick={() => openAccount("access")} className="ml-auto text-accent hover:underline">
        Manage in account →
      </button>
    </div>
  );
}
