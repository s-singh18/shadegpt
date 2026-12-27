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
      {lp.venue === "paper" && <PreviewNote>Paper position on live Orca data. Nothing is on chain (LP_VENUE=paper).</PreviewNote>}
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
        {s.oracleDeviationPct !== undefined && (
          <Stat
            label="Pool vs Pyth"
            value={s.oracleDeviationPct === null ? "no price" : `${s.oracleDeviationPct >= 0 ? "+" : ""}${s.oracleDeviationPct.toFixed(2)}%`}
            hint="The pool's price against the price Pyth implies. Further than 1%, or no fresh Pyth price, and the agent refuses to open or recentre. Closing is never blocked."
          />
        )}
      </div>
      <div className="mt-4 border-t border-line pt-3 text-xs text-faint">
        LP wallet{" "}
        {lp.venue === "orca" || lp.venue === "meteora" || lp.venue === "mainnet" ? (
          <a href={`https://explorer.solana.com/address/${lp.wallet}`} target="_blank" rel="noopener noreferrer" className="text-accent underline">
            <Mono>{lp.wallet}</Mono>
          </a>
        ) : (
          <Mono>{lp.wallet}</Mono>
        )}
        {lp.venue === "paper" ? (
          <>. Paper: this wallet is virtual, funded with sample tokens at the live price. Nothing is sent to it or from it.</>
        ) : (
          <>. Send it the SOL and {pool?.symbolB ?? "tokens"} it should provide with, plus about {pool?.venue === "meteora" ? "0.1 SOL for fees and the position's rent (about 0.042, refunded on close), or about 0.22 SOL on a pool new enough to need bin arrays (up to 0.113 more, never refunded)" : "0.05 SOL for fees and rent"} (it always keeps 0.015). The position and this wallet are public on chain; only the strategy is sealed.</>
        )}
      </div>
    </Card>
  );
}
