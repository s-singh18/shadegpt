"use client";
// Your holdings, decrypted in this browser from the agent's sealed snapshot. Shared by all your
// agents: they all trade from this one balance.
import { ASSETS, ASSET_INFO, allocationPct, drawdownPct } from "@shade/shared";
import type { useSnapshot } from "@/lib/client/hooks";
import { Pill, ago, fmtUnits, usd } from "../ui";

export const MASK = "****";

type SnapshotData = ReturnType<typeof useSnapshot>["data"];
type Snapshot = NonNullable<NonNullable<SnapshotData>["snapshot"]>;

export function balanceSourceLabel(s: Snapshot["balanceSource"]): string {
  return s === "confidential" ? "encrypted shard" : s === "mock" ? "mock ledger" : s === "testnet-public" ? "testnet balance (public)" : "intents balance (public)";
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

export function Holdings({ data, hidden }: { data: SnapshotData; hidden: boolean }) {
  const s = data?.snapshot;
  if (!s) return <p className="text-sm text-dim">Waiting for the agent&apos;s first sealed snapshot. It arrives after you activate an agent.</p>;
  const alloc = allocationPct(s.balances, s.prices);
  const held = ASSETS.filter((a) => s.balances[a] > 0);
  return (
    <div data-testid="balance-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-pixel text-[10px] uppercase fire-text">Holdings ({held.length})</span>
        <Pill tone={s.balanceSource === "confidential" ? "good" : "warn"}>{balanceSourceLabel(s.balanceSource)}</Pill>
      </div>
      <ul className="mt-3 divide-y divide-line">
        {ASSETS.map((a) => (
          <li key={a} className="flex items-center gap-3 py-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-full border border-line-bright bg-panel-2 font-mono text-[10px]">{a.slice(0, 4)}</span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="font-medium">{ASSET_INFO[a].label}</span>
                <span className="font-mono text-[10px] uppercase text-faint">{ASSET_INFO[a].chain}</span>
              </div>
              <div className="font-mono text-xs text-dim tabular-nums">
                {hidden ? MASK : fmtUnits(s.balances[a])} {a} · {usd(s.prices[a])}
              </div>
            </div>
            <div className="text-right">
              <div className="font-mono tabular-nums">{hidden ? MASK : usd(s.balances[a] * s.prices[a])}</div>
              <div className="ml-auto mt-1 flex w-20 items-center gap-1.5">
                <div className="h-1 flex-1 rounded bg-panel-2">
                  <div className="h-1 rounded bg-accent" style={{ width: `${hidden ? 0 : Math.min(100, alloc[a])}%` }} />
                </div>
                <span className="w-8 text-right font-mono text-[10px] tabular-nums text-faint">{hidden ? "—" : `${alloc[a].toFixed(0)}%`}</span>
              </div>
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-faint">
        Decrypted in this browser · snapshot {data?.updatedAt ? ago(data.updatedAt) : ""}
        {!hidden && s.dayStartValueUsd !== null && drawdownPct(s.dayStartValueUsd, s.valueUsd) > 0 && ` · drawdown ${drawdownPct(s.dayStartValueUsd, s.valueUsd).toFixed(2)}%`}
      </p>
    </div>
  );
}
