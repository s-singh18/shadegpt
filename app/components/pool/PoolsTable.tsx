"use client";
// /pool: every private pool, one row each, like Orca's pool list. Volume is shown as hidden on
// purpose: each swap's size is encrypted, and only an epoch's net ever moves on chain.
import Link from "next/link";
import { curvePoolHref } from "@/lib/client/ammPools";
import { useCurvePools } from "@/lib/client/hooks";
import { SHADE_POOLS } from "@/lib/client/pools";
import { SOLANA_CLUSTER } from "@/lib/client/solana";
import { PreviewNote } from "../game";
import { Card, Loading, Pill, fmtUnits, usd, useNow } from "../ui";
import { human, usePrivateBalance } from "../swap/common";
import { MIN_LOCKED_SHARES } from "@shade/shared/amm";
import { mintLabel } from "./CurvePoolDetail";
import { fmtPct, poolStats, positionValue } from "./stats";

export function PoolsTable() {
  const { pool, poolError, key, balance, shares } = usePrivateBalance();

  if (!SHADE_POOLS.length) return <PreviewNote>Private pools aren&apos;t deployed on {SOLANA_CLUSTER}. They run on devnet today.</PreviewNote>;

  return (
    <>
      <PreviewNote>
        {SOLANA_CLUSTER} only: devnet SOL and USDC have no value. Adding to the pool is open on devnet; on mainnet it waits for legal review. The pool program has had an
        internal review, not an external audit.
      </PreviewNote>
      {pool?.state?.onHub && (
        <p className="mb-4 text-sm text-dim" data-testid="hub-total">
          <HubPill /> <span className="ml-1 font-mono text-text">{usd(poolStats(pool).custodyUsd)}</span> of SOL and USDC in private balances, from all users together. One balance works in every pool marked Hub.
        </p>
      )}
      {poolError && <p className="mb-4 text-sm text-bad">Couldn&apos;t read the pool: {poolError}</p>}
      <Card title="Pools" flat className="overflow-x-auto rounded-md border border-line-bright/70 bg-panel/85 p-4 sm:p-5">
        {/* Narrow screens keep pool, price, liquidity and your position; the rest needs a wide content area. */}
        <table className="w-full font-mono text-xs sm:text-sm lg:min-w-[760px]" data-testid="pools-table">
          <thead>
            <tr className="text-left text-xs text-faint">
              <th className="py-2 font-normal">Pool</th>
              <th className="py-2 pl-3 text-right font-normal">Price</th>
              <th className="py-2 pl-3 text-right font-normal">Liquidity</th>
              <th className="hidden lg:table-cell py-2 pl-3 text-right font-normal">Share value</th>
              <th className="hidden py-2 pl-3 text-right font-normal sm:table-cell">APR (7d)</th>
              <th className="hidden lg:table-cell py-2 pl-3 text-right font-normal">Volume</th>
              <th className="py-2 pl-3 text-right font-normal">Your position</th>
            </tr>
          </thead>
          <tbody>
            {SHADE_POOLS.map((p) => {
              const st = pool ? poolStats(pool) : null;
              const s = pool?.state ?? null;
              const mine = pool && shares !== null ? positionValue(pool, shares) : null;
              const custodyUsd = balance && st ? human(balance.SOL, "SOL") * st.price + human(balance.USDC, "USDC") : null;
              return (
                <tr key={p.pair} className="border-t border-line hover:bg-panel-2/60">
                  <td className="py-3">
                    <Link href={`/pool/${p.pair}`} className="flex flex-col items-start gap-1 whitespace-nowrap font-semibold hover:text-accent sm:flex-row sm:items-center sm:gap-2">
                      {p.base} / {p.quote}
                      {s ? (
                        <span className="flex flex-wrap gap-1.5">
                          <Pill tone="dim">{s.feeBps / 100}%</Pill>
                          {s.onHub && <HubPill />}
                        </span>
                      ) : pool ? (
                        <Pill tone="warn">not created</Pill>
                      ) : null}
                    </Link>
                  </td>
                  {!pool ? (
                    <td colSpan={6} className="py-3">
                      <Loading label="Reading the pool…" />
                    </td>
                  ) : (
                    <>
                      <td className="py-3 pl-3 text-right">{st && st.price > 0 ? `$${fmtUnits(st.price)}` : "—"}</td>
                      <td className="py-3 pl-3 text-right">{s ? usd(st!.lpUsd) : "—"}</td>
                      <td className="hidden py-3 pl-3 text-right lg:table-cell">{st?.shareValue ? st.shareValue.toFixed(4) : "—"}</td>
                      <td className="hidden py-3 pl-3 text-right sm:table-cell">{fmtPct(st?.apr7d ?? null)}</td>
                      <td className="hidden py-3 pl-3 text-right text-cyan lg:table-cell">hidden</td>
                      <td className="py-3 pl-3 text-right text-xs">
                        {!key ? (
                          <span className="text-faint">locked</span>
                        ) : custodyUsd === null || !mine ? (
                          "—"
                        ) : (
                          // Two lines below lg, so a phone-width table doesn't squeeze this into fragments.
                          <span className="whitespace-nowrap">
                            {usd(custodyUsd)} <span className="text-faint">private</span>
                            <span className="hidden lg:inline"> · </span>
                            <br className="lg:hidden" />
                            {usd(mine.usd)} <span className="text-faint">in pool</span>
                          </span>
                        )}
                      </td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="mt-3 text-xs text-faint">
          Swaps fill at the Pyth price plus the fee, never along a curve. <span className="text-dim">Liquidity</span> is what every swap trades against; it earns the fee and
          moves with SOL&apos;s price. Where the pool backs perps, it is net of what traders are owed. <span className="text-dim">Private balances</span> are users&apos; shielded SOL and USDC, held 1:1 and never lent out{pool?.state?.onHub ? ", in the hub rather than in any one pool" : ""}. Volume stays hidden: only
          each epoch&apos;s net moves on chain.
        </p>
      </Card>
      <CurvePoolsCard />
    </>
  );
}

/** Marks a pool that trades from the hub's shared private balances. */
const HubPill = () => <Pill tone="accent">Hub</Pill>;

/** Pools anyone created by depositing both sides, priced by their reserves (x·y=k), found on chain. */
function CurvePoolsCard() {
  const { data, error } = useCurvePools();
  const now = useNow(60_000);
  // Replaced pools stay reachable by address for exits; the list shows the live one per pair and fee.
  const pools = (data ?? []).filter((p) => p.current || p.state.exitMode);
  return (
    <Card
      title="Curve pools"
      flat
      className="mt-5 overflow-x-auto rounded-md border border-line-bright/70 bg-panel/85 p-4 sm:p-5"
      action={
        <Link href="/pool/create" className="text-sm text-accent hover:underline">
          + Create a pool
        </Link>
      }
    >
      {error && !data && <p className="text-sm text-bad">Couldn&apos;t list curve pools: {error}</p>}
      {data === null && !error ? (
        <Loading label="Finding curve pools…" />
      ) : pools.length === 0 ? (
        <p className="text-sm text-dim">No curve pools yet. Create the first: deposit both tokens and your deposit sets the price.</p>
      ) : (
        <table className="w-full font-mono text-xs sm:text-sm" data-testid="curve-pools-table">
          <thead>
            <tr className="text-left text-xs text-faint">
              <th className="py-2 font-normal">Pool</th>
              <th className="py-2 pl-3 text-right font-normal">Price</th>
              <th className="py-2 pl-3 text-right font-normal">Reserves</th>
              <th className="py-2 pl-3 text-right font-normal">Status</th>
            </tr>
          </thead>
          <tbody>
            {pools.map((p) => {
              const s = p.state;
              const [b, q] = [mintLabel(s.baseMint), mintLabel(s.quoteMint)];
              const bd = s.baseScale.toString().length - 1;
              const price = Number(s.price) / 10 ** s.quoteDecimals;
              return (
                <tr key={p.address} className="border-t border-line hover:bg-panel-2/60">
                  <td className="py-3">
                    <Link href={curvePoolHref(p.address)} className="flex flex-col items-start gap-1 whitespace-nowrap font-semibold hover:text-accent sm:flex-row sm:items-center sm:gap-2">
                      {b} / {q}
                      <span className="flex flex-wrap gap-1.5">
                        <Pill tone="dim">{s.feeBps / 100}%</Pill>
                        {s.onHub && <HubPill />}
                      </span>
                    </Link>
                  </td>
                  <td className="py-3 pl-3 text-right">{fmtUnits(price)}</td>
                  <td className="py-3 pl-3 text-right text-dim">
                    {/* One side per line below lg, each kept whole, so a phone-width table doesn't wrap it into fragments. */}
                    <span className="whitespace-nowrap">
                      {fmtUnits(Number(p.reserves.base) / 10 ** bd)} {b}
                      <span className="hidden lg:inline"> · </span>
                      <br className="lg:hidden" />
                      {fmtUnits(Number(p.reserves.quote) / 10 ** s.quoteDecimals)} {q}
                    </span>
                  </td>
                  <td className="py-3 pl-3 text-right">
                    {s.exitMode ? <Pill tone="bad">exit mode</Pill> : !s.flowSeeded ? <Pill tone="warn">starting</Pill> : <Pill tone="good">live</Pill>}
                    {p.config && Number(p.config.lockUntil) * 1000 > now && (
                      <span className="mt-1 block text-xs text-faint" title={`Creator's liquidity locked until ${new Date(Number(p.config.lockUntil) * 1000).toLocaleString()}`}>
                        locked to {new Date(Number(p.config.lockUntil) * 1000).toLocaleDateString()}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="mt-3 text-xs text-faint">
        Anyone can open one for any pair. Swaps fill along the curve against the reserves at the epoch&apos;s start, sealed like the pool above; each epoch&apos;s net moves the price. Each pool
        keeps {MIN_LOCKED_SHARES.toLocaleString()} of its shares locked for good, and its creator&apos;s liquidity stays until the lock they chose ends.
      </p>
    </Card>
  );
}
