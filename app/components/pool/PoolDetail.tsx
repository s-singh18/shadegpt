"use client";
// /pool/[pair]: one private pool. Your position has two parts, both private to you:
//   custody  shielded SOL and USDC, 1:1, what you and your agent trade. Earns nothing.
//   reserve  shares of the pool's liquidity, priced at the reserve's value per share. Earns the fee,
//            moves with SOL's price and traders' results, and can't be traded: move it back to
//            custody first (Withdraw tab).
// Moving between the two is a sealed order like a swap: direction and size stay encrypted, and the
// moves net with swaps in the epoch, so only the epoch's net reaches the reserve on chain.
import Link from "next/link";
import { useState } from "react";
import { findPool } from "@/lib/client/pools";
import { SOLANA_CLUSTER, explorerUrl } from "@/lib/client/solana";
import { PageTitle, PreviewNote } from "../game";
import { Card, Loading, Mono, Pill, fmtUnits, usd } from "../ui";
import { EpochCard } from "../swap/EpochCard";
import { human, usePrivateBalance } from "../swap/common";
import { LiquidityPanel } from "./LiquidityPanel";
import { NavSparkline } from "./NavSparkline";
import { PositionPanel } from "./PositionPanel";
import { fmtPct, poolStats, positionValue } from "./stats";

function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="rounded-md border border-line-bright/70 bg-panel/85 px-4 py-3">
      <p className="text-xs text-faint">{label}</p>
      <p className="mt-1 font-mono text-base">{value}</p>
      {sub && <p className="font-mono text-xs text-faint">{sub}</p>}
    </div>
  );
}

export function PoolDetail({ pair }: { pair: string }) {
  const listed = findPool(pair);
  const { pool, poolError, key, balance, shares } = usePrivateBalance();
  const [tab, setTab] = useState<"details" | "provide" | "withdraw">("details");

  if (!listed) {
    return (
      <>
        <PageTitle kicker="▶ Trade" title="Pool not found" />
        <p className="text-sm text-dim">
          There&apos;s no pool called &quot;{pair}&quot; on {SOLANA_CLUSTER}.{" "}
          <Link href="/pool" className="text-accent underline">
            All pools
          </Link>
        </p>
      </>
    );
  }
  const name = `${listed.base} / ${listed.quote}`;
  const s = pool?.state ?? null;
  const st = pool ? poolStats(pool) : null;
  const mine = pool && shares !== null ? positionValue(pool, shares) : null;

  return (
    <>
      <PageTitle kicker="▶ Pool" title={name} action={s ? <Pill tone="dim">{s.feeBps / 100}% fee</Pill> : undefined}>
        Shield into custody to trade privately, or move part of it into the reserve to earn the pool&apos;s fee.{" "}
        <Link href="/pool" className="text-accent underline">
          All pools
        </Link>
      </PageTitle>
      <PreviewNote>
        {SOLANA_CLUSTER} only: devnet SOL and USDC have no value. Providing to the reserve is open on devnet; on mainnet it waits for legal review. The pool program has had an
        internal review, not an external audit.
      </PreviewNote>
      {poolError && <p className="mb-4 text-sm text-bad">Couldn&apos;t read the pool: {poolError}</p>}

      {!pool ? (
        <Loading label="Reading the pool…" />
      ) : (
        <>
          <div className="mb-5 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <Stat label="Price (Pyth)" value={st!.price > 0 ? `$${fmtUnits(st!.price)}` : "—"} sub="SOL/USD" />
            <Stat
              label="Reserve"
              value={s ? usd(st!.reserveUsd) : "—"}
              sub={`${fmtUnits(human(pool.reserves.base, "SOL"))} SOL · ${fmtUnits(human(pool.reserves.quote, "USDC"))} USDC`}
            />
            <Stat label="Shielded (custody)" value={s ? usd(st!.custodyUsd) : "—"} sub="1:1, never lent" />
            <Stat label="Share value" value={st!.shareValue ? st!.shareValue.toFixed(4) : "—"} sub="1.0000 at launch" />
            <Stat label="APR" value={fmtPct(st!.apr7d)} sub={`7d · 24h ${fmtPct(st!.apr24h)}`} />
            <Stat label="Volume" value={<span className="text-cyan">hidden</span>} sub="only the epoch net is public" />
          </div>

          <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
            <div className="space-y-4">
              <Card title="Your position" flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
                <div className="grid gap-4 sm:grid-cols-2" data-testid="pool-position">
                  <div>
                    <p className="flex items-center justify-between text-xs text-faint">
                      Custody <Pill tone="good">tradable</Pill>
                    </p>
                    <p className="mt-2 font-mono text-sm">{!key ? "locked" : balance ? `${fmtUnits(human(balance.SOL, "SOL"))} SOL` : "—"}</p>
                    <p className="font-mono text-sm">{!key ? "" : balance ? `${fmtUnits(human(balance.USDC, "USDC"))} USDC` : ""}</p>
                    <p className="mt-2 text-xs text-faint">What you and your agent swap. Earns nothing.</p>
                  </div>
                  <div>
                    <p className="flex items-center justify-between text-xs text-faint">
                      Reserve <Pill tone="coin">earning</Pill>
                    </p>
                    <p className="mt-2 font-mono text-sm">{!key ? "locked" : mine ? usd(mine.usd) : "—"}</p>
                    <p className="font-mono text-xs text-dim">
                      {key && mine && shares !== null ? `${fmtUnits(Number(shares) / 1e6)}M shares · ${mine.pct.toFixed(2)}% of pool` : ""}
                    </p>
                    <p className="mt-2 text-xs text-faint">Not tradable: withdraw to custody first.</p>
                  </div>
                </div>
                {!key && <p className="mt-3 text-xs text-dim">Connect and unlock (on the right) to open your position in this tab. Nobody else can read it.</p>}
              </Card>

              <Card title="Share value" flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
                {s ? <NavSparkline nav={s.nav} width={480} height={64} /> : <p className="text-sm text-dim">No pool yet.</p>}
                <p className="mt-3 text-xs text-faint">
                  The reserve&apos;s value per share, recorded on chain once an hour at settle. It rises with the fee, and moves with SOL&apos;s price and with what traders win or
                  lose against the pool. APR extrapolates past growth; it isn&apos;t a promise.
                </p>
              </Card>

              {s && <EpochCard />}

              <LiquidityPanel />
            </div>

            <div className="space-y-4">
              <Card title="Position">
                <div className="mb-4 flex gap-1" role="tablist" aria-label="Position actions">
                  {(["details", "provide", "withdraw"] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      role="tab"
                      aria-selected={tab === t}
                      className={
                        tab === t ? "rounded-full bg-accent/15 px-3 py-1.5 text-sm font-semibold text-accent" : "rounded-full px-3 py-1.5 text-sm text-dim hover:text-text"
                      }
                      onClick={() => setTab(t)}
                    >
                      {t[0]!.toUpperCase() + t.slice(1)}
                    </button>
                  ))}
                </div>
                <PositionPanel tab={tab} />
              </Card>
              {s && (
                <p className="text-xs text-faint">
                  Pool account{" "}
                  <a href={explorerUrl("address", pool.address)} target="_blank" rel="noopener noreferrer" className="text-accent underline">
                    <Mono>{pool.address.slice(0, 6)}…</Mono>
                  </a>
                  . Shield and unshield on{" "}
                  <Link href="/swap" className="text-accent underline">
                    Swap
                  </Link>
                  .
                </p>
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}
