"use client";
// An LP agent's position, from the snapshot the enclave seals to this browser each run.
import { LP_POOLS } from "@shade/shared";
import { useSnapshot } from "@/lib/client/hooks";
import { PreviewNote } from "../game";
import { Card, InfoTip, Loading, Mono, Pill, ago, fmtUnits, usd } from "../ui";

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div>
      <div className="flex items-center gap-1 text-xs text-faint">
        {label}
        {hint && <InfoTip label={label}>{hint}</InfoTip>}
      </div>
      <div className="font-mono text-sm tabular-nums">{value}</div>
    </div>
  );
}

export function LpPositionCard({ strategyId }: { strategyId: string }) {
  const { data } = useSnapshot();
  const health = data?.snapshot?.strategies.find((s) => s.id === strategyId);
  const lp = health?.lp;
  if (!data) return <Loading />;
  if (!lp) {
    return (
      <Card title="Position">
        <p className="text-sm text-dim">The agent hasn&apos;t checked the pool yet. Its first run shows the wallet to fund here.</p>
      </Card>
    );
  }
  const s = lp.summary;
  const pool = LP_POOLS.find((p) => p.address === s.pool);
  const pair = pool ? `${pool.symbolB} per ${pool.symbolA}` : "";
  const total = s.valueUsd + s.walletValueUsd;
  const vsHold = s.holdValueUsd !== null ? total - s.holdValueUsd : null;
  return (
    <Card title="Position">
      {lp.venue === "mock" && <PreviewNote>Sample data: this agent runs on an in-memory pool (LP_VENUE=mock). No real position exists.</PreviewNote>}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <span className="font-pixel text-xs uppercase">{s.poolName}</span>
        {s.position ? <Pill tone={s.inRange ? "good" : "warn"}>{s.inRange ? "In range" : "Out of range"}</Pill> : <Pill tone="dim">Not providing</Pill>}
        {s.gateRatio !== null && <Pill tone={s.gateRatio >= 1 ? "good" : "dim"}>fees/LVR {s.gateRatio.toFixed(2)}</Pill>}
        {health?.lastEvalAt && <span className="ml-auto text-xs text-faint">checked {ago(health.lastEvalAt)}</span>}
      </div>
      <p className="mb-4 text-sm text-dim">{s.brief}</p>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat label="Price" value={`${fmtUnits(s.price)} ${pair}`} />
        <Stat label="Range" value={s.lowerPrice !== null && s.upperPrice !== null ? `${fmtUnits(s.lowerPrice)}–${fmtUnits(s.upperPrice)}` : "—"} />
        <Stat label="In position" value={usd(s.valueUsd)} hint="The position's value at the pool price, with its uncollected fees." />
        <Stat label="In wallet" value={usd(s.walletValueUsd)} />
        <Stat label="Fees earned" value={usd(s.feesEarnedUsd)} hint="Collected on closes, plus what the open position has earned so far." />
        <Stat
          label="Est. arbitrage loss"
          value={usd(s.lvrEstimateUsd)}
          hint="An estimate of what arbitrageurs took while the position was in range (LVR): volatility² / 8 on the position's liquidity. Fees above it are the edge."
        />
        <Stat label="Costs" value={usd(s.costsUsd)} hint="Transaction fees and the pool fee on rebalance swaps." />
        <Stat label="Against holding" value={vsHold === null ? "—" : `${vsHold >= 0 ? "+" : ""}${usd(vsHold)}`} hint="Wallet plus position, against holding the first funded balance untouched." />
      </div>
      <div className="mt-4 border-t border-line pt-3 text-xs text-faint">
        LP wallet{" "}
        {lp.venue === "orca" ? (
          <a href={`https://explorer.solana.com/address/${lp.wallet}`} target="_blank" rel="noopener noreferrer" className="text-accent underline">
            <Mono>{lp.wallet}</Mono>
          </a>
        ) : (
          <Mono>{lp.wallet}</Mono>
        )}
        . Send it the SOL and {pool?.symbolB ?? "tokens"} it should provide with, plus about 0.02 SOL for fees. The position and this wallet are public on chain; only the strategy is sealed.
      </div>
    </Card>
  );
}
