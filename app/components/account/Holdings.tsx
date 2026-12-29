"use client";
// Your holdings. Live: the connected wallet's own balances, read from the chain. Mock: the agent's
// sample snapshot. The trading account (private balance, or the vault where the pool isn't
// deployed) and the agent's access to it have their own sections in the drawer.
import { ASSET_INFO, type Asset, allocationPct, drawdownPct } from "@shade/shared";
import { SHADE_POOL } from "@/lib/client/shadePool";
import { shownAssets } from "@/lib/client/solana";
import { type useSnapshot, useVault, useWalletHoldings } from "@/lib/client/hooks";
import { useApp } from "../Providers";
import { PreviewNote } from "../game";
import { ErrorNote, Pill, ago, fmtUnits, usd } from "../ui";

export const MASK = "****";

type SnapshotData = ReturnType<typeof useSnapshot>["data"];
export type Snapshot = NonNullable<NonNullable<SnapshotData>["snapshot"]>;

export function balanceSourceLabel(s: Snapshot["balanceSource"]): string {
  switch (s) {
    case "confidential":
      return "encrypted";
    case "mock":
      return "mock ledger";
    case "vault-public":
      return "vault balance (public)";
    case "ledger-private":
      return "private balance (shade_pool)";
    case "testnet-public":
      return "testnet balance (public)";
    case "intents-public":
      return "intents balance (public)";
  }
}

/** Private sources read as good; public or mock ones as a warning. */
const sourceTone = (s: Snapshot["balanceSource"]) => (s === "confidential" || s === "ledger-private" ? "good" : "warn");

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

function SnapshotStatus({ data }: { data: SnapshotData }) {
  const s = data?.snapshot;
  if (s?.error === "balance_unreadable") {
    return (
      <p className="text-sm text-warn" data-testid="snapshot-error">
        {s.errorNote ?? "The agent can't read your balance."}
        {data?.updatedAt ? ` (as of ${ago(data.updatedAt)})` : ""}
      </p>
    );
  }
  if (s?.error === "balances_unavailable") {
    return (
      <p className="text-sm text-warn" data-testid="snapshot-error">
        The agent couldn&apos;t read your balances{data?.updatedAt ? ` as of ${ago(data.updatedAt)}` : ""}. It keeps retrying every tick; this clears once the market responds.
      </p>
    );
  }
  if (data?.unreadable) {
    return <p className="text-sm text-warn">There is a snapshot, but this browser can&apos;t open it. It was sealed to an earlier enclave key — reconnect your wallet to re-derive the key.</p>;
  }
  return WAITING;
}

/**
 * The connected wallet's own balances, read from the chain. Prices come from the agent's last
 * snapshot when there is one; otherwise they show "—". On a mock market those prices are sample
 * data, so a PreviewNote says so (rule 4). Shares of the account are the vault's, so they don't
 * apply here.
 */
function WalletHoldings({ hidden, prices, samplePrices }: { hidden: boolean; prices?: Snapshot["prices"]; samplePrices: boolean }) {
  const { data, error } = useWalletHoldings();
  const { data: vault } = useVault();
  if (!data) return error ? <ErrorNote error={`Couldn't read your wallet: ${error}`} /> : <p className="text-sm text-dim">Reading your wallet…</p>;
  const noVault = !!vault && !vault.state;
  return (
    <div data-testid="wallet-holdings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-pixel text-[10px] uppercase fire-text">Holdings</span>
        <Pill tone="warn">wallet balance (on chain)</Pill>
      </div>
      {prices && samplePrices && (
        <div className="mt-3">
          <PreviewNote>Sample prices: the agent runs on a mock market, so these prices and values aren&apos;t live. The balances are real.</PreviewNote>
        </div>
      )}
      <ul className="mt-3 divide-y divide-line">
        {shownAssets(data.amounts).map((a) => (
          <HoldingRow key={a} asset={a} amount={data.amounts[a]} price={prices?.[a] ?? null} pct={null} hidden={hidden} />
        ))}
      </ul>
      <p className="mt-2 text-xs text-faint">
        {SHADE_POOL
          ? "Your agents trade your private balance below, not this wallet balance. Shield to fund it."
          : noVault
            ? "No vault yet: create one below and fund it; your agents trade from it."
            : "Your agents trade from the vault below, not from this balance."}
        {prices && (samplePrices ? " Sample prices from the agent's mock market." : " Prices from the agent's last snapshot.")}
      </p>
    </div>
  );
}

export function Holdings({ data, hidden }: { data: SnapshotData; hidden: boolean }) {
  const { deposits } = useApp();
  const s = data?.snapshot;
  if (deposits === "live") {
    // An error snapshot's prices are zeros, not prices: show "—" rather than $0.00 for each row.
    return (
      <>
        {s?.error === "balance_unreadable" && (
          <div className="mb-3">
            <SnapshotStatus data={data} />
          </div>
        )}
        <WalletHoldings hidden={hidden} prices={s && !s.error ? s.prices : undefined} samplePrices={s?.balanceSource === "mock"} />
        {s && !s.error && (
          // What the agent itself reports trading from, so a private (shade_pool) or mock source is visible here too.
          <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-faint" data-testid="agent-balance-source">
            Your agents trade from
            <Pill tone={sourceTone(s.balanceSource)}>{balanceSourceLabel(s.balanceSource)}</Pill>
          </p>
        )}
      </>
    );
  }
  if (!s || s.error) return <SnapshotStatus data={data} />;
  const alloc = allocationPct(s.balances, s.prices);
  const shown = shownAssets(s.balances);
  return (
    <div data-testid="balance-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-pixel text-[10px] uppercase fire-text">Holdings</span>
        <Pill tone={sourceTone(s.balanceSource)}>{balanceSourceLabel(s.balanceSource)}</Pill>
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
