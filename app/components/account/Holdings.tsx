"use client";
// Your holdings, decrypted in this browser from the agent's sealed snapshot. Shared by all your
// agents: they all trade from this one balance.
import { ASSETS, ASSET_INFO, type Asset, allocationPct, drawdownPct } from "@shade/shared";
import { SOLANA_ASSET_LIST, VAULT_PROGRAM_ID } from "@/lib/client/solana";
import { type useSnapshot, useVault } from "@/lib/client/hooks";
import { useApp } from "../Providers";
import { ErrorNote, Pill, ago, fmtUnits, usd } from "../ui";

export const MASK = "****";

type SnapshotData = ReturnType<typeof useSnapshot>["data"];
type Snapshot = NonNullable<NonNullable<SnapshotData>["snapshot"]>;

export function balanceSourceLabel(s: Snapshot["balanceSource"]): string {
  switch (s) {
    case "confidential":
      return "encrypted";
    case "mock":
      return "mock ledger";
    case "vault-public":
      return "vault balance (public)";
    case "testnet-public":
      return "testnet balance (public)";
    case "intents-public":
      return "intents balance (public)";
  }
}

export function DayChange({ s, hidden }: { s: Snapshot; hidden: boolean }) {
  if (s.dayStartValueUsd === null || s.dayStartValueUsd <= 0) return null;
  const pct = ((s.valueUsd - s.dayStartValueUsd) / s.dayStartValueUsd) * 100;
  if (hidden) return <span className="text-dim">{MASK} today</span>;
  if (Math.abs(pct) < 0.005) return <span className="text-dim">0.00% today</span>;
  return (
    <span className={pct > 0 ? "text-good" : "text-bad"}>
      {pct > 0 ? "▲" : "▼"} {Math.abs(pct).toFixed(2)}% today
    </span>
  );
}

/** One asset: units and price on the left, value and share of the account on the right. A null is a value that couldn't be read, shown as a dash so it never looks like zero. */
export function HoldingRow({ asset, amount, price, pct, hidden }: { asset: Asset; amount: number | null; price: number | null; pct: number | null; hidden: boolean }) {
  return (
    <li className="flex items-center gap-3 py-3">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full border border-line-bright bg-panel-2 font-mono text-[10px]">{asset.slice(0, 4)}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-medium">{ASSET_INFO[asset].label}</span>
          <span className="font-mono text-[10px] uppercase text-faint">spl</span>
        </div>
        <div className="font-mono text-xs text-dim tabular-nums">
          {hidden ? MASK : amount === null ? "—" : fmtUnits(amount)} {asset} · {price === null ? "—" : usd(price)}
        </div>
      </div>
      <div className="text-right">
        <div className="font-mono tabular-nums">{hidden ? MASK : amount === null || price === null ? "—" : usd(amount * price)}</div>
        <div className="ml-auto mt-1 flex w-20 items-center gap-1.5">
          <div className="h-1 flex-1 rounded bg-panel-2">
            <div className="h-1 rounded bg-accent" style={{ width: `${hidden || pct === null ? 0 : Math.min(100, pct)}%` }} />
          </div>
          <span className="w-8 text-right font-mono text-[10px] tabular-nums text-faint">{hidden || pct === null ? "—" : `${pct.toFixed(0)}%`}</span>
        </div>
      </div>
    </li>
  );
}

const WAITING = <p className="text-sm text-dim">Waiting for the agent&apos;s first sealed snapshot. It arrives after you activate an agent.</p>;

/**
 * Before the agent's first snapshot, with live deposits: what the vault holds, read straight from
 * the chain, so a deposit shows at once. Prices and shares come with the snapshot, so they show "—".
 */
function VaultHoldings({ hidden }: { hidden: boolean }) {
  const { data, error } = useVault();
  if (!data) return error ? <ErrorNote error={`Couldn't read your vault: ${error}`} /> : <p className="text-sm text-dim">Reading your vault…</p>;
  if (!data.state) return <p className="text-sm text-dim">No vault yet. Create one below and fund it; your agents trade from it.</p>;
  const held = SOLANA_ASSET_LIST.filter((a) => data.amounts[a] > 0);
  return (
    <div data-testid="balance-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-pixel text-[10px] uppercase fire-text">Holdings ({held.length})</span>
        <Pill tone="warn">vault balance (on chain)</Pill>
      </div>
      <ul className="mt-3 divide-y divide-line">
        {SOLANA_ASSET_LIST.map((a) => (
          <HoldingRow key={a} asset={a} amount={data.amounts[a]} price={null} pct={null} hidden={hidden} />
        ))}
      </ul>
      <p className="mt-2 text-xs text-faint">Read from the chain. Prices and totals appear after the agent&apos;s first snapshot.</p>
    </div>
  );
}

export function Holdings({ data, hidden }: { data: SnapshotData; hidden: boolean }) {
  const { deposits } = useApp();
  const s = data?.snapshot;
  if (!s) return deposits === "live" && VAULT_PROGRAM_ID ? <VaultHoldings hidden={hidden} /> : WAITING;
  const alloc = allocationPct(s.balances, s.prices);
  const held = ASSETS.filter((a) => s.balances[a] > 0);
  // Every asset this cluster has a mint for, plus anything held that it doesn't (a mock ledger).
  const shown = ASSETS.filter((a) => SOLANA_ASSET_LIST.includes(a) || s.balances[a] > 0);
  return (
    <div data-testid="balance-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-pixel text-[10px] uppercase fire-text">Holdings ({held.length})</span>
        <Pill tone={s.balanceSource === "confidential" ? "good" : "warn"}>{balanceSourceLabel(s.balanceSource)}</Pill>
      </div>
      <ul className="mt-3 divide-y divide-line">
        {shown.map((a) => (
          <HoldingRow key={a} asset={a} amount={s.balances[a]} price={s.prices[a]} pct={alloc[a]} hidden={hidden} />
        ))}
      </ul>
      <p className="mt-2 text-xs text-faint">
        Decrypted in this browser · snapshot {data?.updatedAt ? ago(data.updatedAt) : ""}
        {!hidden && s.dayStartValueUsd !== null && drawdownPct(s.dayStartValueUsd, s.valueUsd) > 0 && ` · drawdown ${drawdownPct(s.dayStartValueUsd, s.valueUsd).toFixed(2)}%`}
      </p>
    </div>
  );
}
