"use client";
// /pool/[pair]: one private pool, laid out like Orca's pool page. A stat strip on top; the chart, with
// a tab strip under it (Positions, Private balance, Epoch, and Admin for the pool's LP); and the
// position panel on the right (Details, Add, Withdraw).
//
// Your position has two parts, both private to you:
//   private balance  shielded SOL and USDC, 1:1: what you and your agent trade. Earns nothing.
//   in the pool      shares of the pool's liquidity, priced at its value per share. Earns the fee,
//                    moves with SOL's price and traders' results, and can't be traded: withdraw it
//                    to your private balance first.
// Moving between the two is a sealed order like a swap: direction and size stay encrypted, and the
// moves net with swaps in the epoch, so only the epoch's net reaches the pool's liquidity on chain.
//
// The bottom tabs follow the URL hash (#positions, #balance, #epoch, #admin), so Agent chat and
// links can open one.
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { findPool } from "@/lib/client/pools";
import { holdsOf } from "@/lib/client/shadePool";
import { SOLANA_CLUSTER, explorerUrl } from "@/lib/client/solana";
import { useApp } from "../Providers";
import { useAgentChat } from "../chat/AgentChatProvider";
import { PageTitle, PreviewNote } from "../game";
import { Loading, Mono, Pill, Tabs, cx, fmtUnits, tabPanelId, usd } from "../ui";
import { EpochBody } from "../swap/EpochCard";
import { PrivateBalanceBody } from "../swap/PrivateBalanceCard";
import { human, usePrivateBalance } from "../swap/common";
import { LiquidityPanel } from "./LiquidityPanel";
import { PoolChart } from "./PoolChart";
import { PositionPanel, type PositionTab } from "./PositionPanel";
import { AiCreditsCard } from "../credits/AiCredits";
import { fmtPct, poolStats, positionValue } from "./stats";

type BottomTab = "positions" | "balance" | "epoch" | "admin";
const BOTTOM_TABS: BottomTab[] = ["positions", "balance", "epoch", "admin"];

const panel = "rounded-md border border-line-bright/70 bg-panel/85";

function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="min-w-0 px-4 py-3">
      <p className="text-xs text-faint">{label}</p>
      <p className="mt-1 truncate font-mono text-lg">{value}</p>
      {sub && <p className="font-mono text-xs leading-snug text-faint">{sub}</p>}
    </div>
  );
}

/** The bottom tab, read from and written to the URL hash. */
function useHashTab(allowed: BottomTab[]): [BottomTab, (t: BottomTab) => void] {
  const [tab, setTab] = useState<BottomTab>("positions");
  useEffect(() => {
    const read = () => {
      const h = window.location.hash.slice(1) as BottomTab;
      if (BOTTOM_TABS.includes(h)) setTab(h);
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  const set = (t: BottomTab) => {
    setTab(t);
    history.replaceState(null, "", `#${t}`);
  };
  return [allowed.includes(tab) ? tab : "positions", set];
}

/** The `⋯` menu on a position row. */
function RowMenu({ onPick }: { onPick: (a: "add" | "withdraw" | "agent") => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", off);
    return () => document.removeEventListener("mousedown", off);
  }, [open]);
  const item = "flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-panel-2";
  const pick = (a: "add" | "withdraw" | "agent") => {
    setOpen(false);
    onPick(a);
  };
  return (
    <div ref={box} className="relative" onKeyDown={(e) => e.key === "Escape" && setOpen(false)}>
      <button
        type="button"
        aria-label="Position actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="rounded-sm px-2 py-1 font-mono text-dim hover:bg-panel-2 hover:text-text"
      >
        ⋯
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-20 mt-1 w-56 overflow-hidden rounded-md border border-line-bright bg-panel py-1 shadow-xl">
          <button role="menuitem" type="button" className={item} onClick={() => pick("add")}>
            <span aria-hidden className="w-4 text-center">+</span> Add to pool
          </button>
          <button role="menuitem" type="button" className={item} onClick={() => pick("withdraw")}>
            <span aria-hidden className="w-4 text-center">−</span> Withdraw
          </button>
          <div className="my-1 border-t border-line" />
          <button role="menuitem" type="button" className={cx(item, "text-accent")} onClick={() => pick("agent")}>
            <span aria-hidden className="w-4 text-center">◆</span> Manage with agent
          </button>
        </div>
      )}
    </div>
  );
}

export function PoolDetail({ pair }: { pair: string }) {
  const listed = findPool(pair);
  const { accountId } = useApp();
  const { openChat } = useAgentChat();
  const { pool, poolError, key, balance, shares } = usePrivateBalance();
  const [side, setSide] = useState<PositionTab>("details");
  const s = pool?.state ?? null;
  const isLp = !!s && !!accountId && s.lpAuthority === accountId;
  const showAdmin = isLp || (!!pool && !s);
  const [bottom, setBottom] = useHashTab(showAdmin ? BOTTOM_TABS : BOTTOM_TABS.filter((t) => t !== "admin"));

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
  const st = pool ? poolStats(pool) : null;
  const holds = pool ? holdsOf(pool) : null;
  const mine = pool && shares !== null ? positionValue(pool, shares) : null;
  const privateUsd = balance && st ? human(balance.SOL, "SOL") * st.price + human(balance.USDC, "USDC") : null;

  const onRow = (a: "add" | "withdraw" | "agent") => {
    if (a === "agent") openChat(`Manage my ${name} position`);
    else setSide(a);
  };

  const bottomTabs = [
    { value: "positions" as const, label: "Positions" },
    { value: "balance" as const, label: "Private balance" },
    { value: "epoch" as const, label: s ? `Epoch ${s.epoch.toString()}` : "Epoch" },
    ...(showAdmin ? [{ value: "admin" as const, label: "Admin" }] : []),
  ];

  return (
    <>
      <PageTitle
        kicker="▶ Pool"
        title={name}
        action={
          <div className="flex items-center gap-2">
            {s && <Pill tone="dim">{s.feeBps / 100}% fee</Pill>}
            <Link href="/pool" className="rounded-sm border border-line-bright px-3 py-1.5 text-sm text-dim transition hover:border-accent/60 hover:text-accent">
              ← All pools
            </Link>
          </div>
        }
      >
        Trade from your private balance, or add some of it to the pool to earn the fee.
      </PageTitle>
      <PreviewNote>
        {SOLANA_CLUSTER} only: devnet SOL and USDC have no value. Adding to the pool is open on devnet; on mainnet it waits for legal review. The pool program has had an internal
        review, not an external audit.
      </PreviewNote>
      {poolError && <p className="mb-4 text-sm text-bad">Couldn&apos;t read the pool: {poolError}</p>}

      {!pool ? (
        <Loading label="Reading the pool…" />
      ) : (
        <>
          <div className={cx(panel, "mb-4 grid grid-cols-2 divide-line sm:grid-cols-3 lg:grid-cols-6 lg:divide-x")}>
            <Stat label="Price (Pyth)" value={st!.price > 0 ? `$${fmtUnits(st!.price)}` : "—"} sub="SOL/USD" />
            <Stat
              label="Pool liquidity"
              value={s ? usd(st!.lpUsd) : "—"}
              sub={`${fmtUnits(human(pool.reserves.base, "SOL"))} SOL · ${fmtUnits(human(pool.reserves.quote, "USDC"))} USDC${holds ? `, less ${usd(human(holds.owed, "USDC"))} owed to traders` : ""}`}
            />
            {/* On the hub, custody is every pool's together. */}
            <Stat label={s?.onHub ? "Hub balances" : "Private balances"} value={s ? usd(st!.custodyUsd) : "—"} sub={s?.onHub ? "all users, all hub pools · 1:1" : "all users · 1:1"} />
            <Stat label="Share value" value={st!.shareValue ? st!.shareValue.toFixed(4) : "—"} sub="1.0000 at launch" />
            <Stat
              label="APR (7d)"
              value={fmtPct(st!.apr7d)}
              sub={
                st!.apr7d === null
                  ? st!.navChange
                    ? `needs 7 days · ${st!.navChange.pct >= 0 ? "+" : ""}${fmtPct(st!.navChange.pct)} over ${st!.navChange.days.toFixed(1)} days`
                    : "needs 7 days of history"
                  : st!.navChange
                    ? `${st!.navChange.pct >= 0 ? "+" : ""}${fmtPct(st!.navChange.pct)} over ${st!.navChange.days.toFixed(1)} days`
                    : ""
              }
            />
            <Stat label="Volume" value={<span className="text-cyan">hidden</span>} sub="only the epoch net is public" />
          </div>

          {holds && (
            <p className="mb-4 text-xs text-dim" data-testid="pool-free">
              This pool also backs perps. Free to swap or withdraw now: {fmtUnits(human(holds.free.base, "SOL"))} SOL · {fmtUnits(human(holds.free.quote, "USDC"))} USDC. The rest is held for open and new trades.
            </p>
          )}

          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
            <div className="min-w-0 space-y-4">
              <section className={cx(panel, "p-4")} aria-label="Chart">
                <PoolChart pool={pool} />
              </section>

              <section className={panel}>
                <Tabs label="Pool sections" idBase="pool-bottom" tabs={bottomTabs} value={bottom} onChange={setBottom} className="px-2" />
                <div role="tabpanel" id={tabPanelId("pool-bottom", bottom)} aria-labelledby={`pool-bottom-tab-${bottom}`} className="p-4">
                  {bottom === "positions" && (
                    <div className="overflow-x-auto" data-testid="pool-position">
                      <table className="w-full min-w-[560px] text-sm">
                        <thead>
                          <tr className="text-left text-xs text-faint">
                            <th className="pb-2 font-normal">Pool</th>
                            <th className="pb-2 text-right font-normal">In the pool</th>
                            <th className="pb-2 text-right font-normal">Private balance</th>
                            <th className="pb-2 text-right font-normal">Est. APR</th>
                            <th className="w-10 pb-2" />
                          </tr>
                        </thead>
                        <tbody className="font-mono">
                          <tr className="border-t border-line">
                            <td className="py-3">
                              <span className="flex items-center gap-2 font-sans font-semibold">
                                {name} {s && <Pill tone="dim">{s.feeBps / 100}%</Pill>}
                              </span>
                            </td>
                            <td className="py-3 text-right">
                              {!key ? <span className="text-faint">locked</span> : mine ? usd(mine.usd) : "—"}
                              {key && mine && <span className="block text-xs text-faint">{mine.pct.toFixed(2)}% of pool</span>}
                            </td>
                            <td className="py-3 text-right">
                              {!key ? <span className="text-faint">locked</span> : privateUsd !== null ? usd(privateUsd) : "—"}
                              {key && balance && (
                                <span className="block text-xs text-faint">
                                  {fmtUnits(human(balance.SOL, "SOL"))} SOL · {fmtUnits(human(balance.USDC, "USDC"))} USDC
                                </span>
                              )}
                            </td>
                            <td className="py-3 text-right">{fmtPct(st!.apr7d)}</td>
                            <td className="py-3 text-right">
                              <RowMenu onPick={onRow} />
                            </td>
                          </tr>
                        </tbody>
                      </table>
                      {!key && <p className="mt-3 text-xs text-dim">Connect and unlock your private balance (the position panel) to open your position in this tab. Nobody else can read it.</p>}
                      <p className="mt-3 text-xs text-faint">
                        Your private balance is what you and your agent trade; it earns nothing. What you add to the pool earns the fee but can&apos;t be traded until you withdraw it
                        back.
                      </p>
                    </div>
                  )}
                  {bottom === "balance" && <PrivateBalanceBody />}
                  {bottom === "epoch" && (s ? <EpochBody /> : <p className="text-sm text-dim">No pool on this cluster yet.</p>)}
                  {bottom === "admin" && <LiquidityPanel />}
                </div>
              </section>
            </div>

            <div className="space-y-3 lg:sticky lg:top-20">
              <section className={panel} aria-label="Your position">
                <Tabs
                  label="Position actions"
                  idBase="pool-side"
                  fill
                  tabs={[
                    { value: "details", label: "Details" },
                    { value: "add", label: "Add" },
                    { value: "withdraw", label: "Withdraw" },
                  ]}
                  value={side}
                  onChange={setSide}
                />
                <div role="tabpanel" id={tabPanelId("pool-side", side)} aria-labelledby={`pool-side-tab-${side}`} className="p-4">
                  <PositionPanel tab={side} />
                </div>
              </section>
              <AiCreditsCard />
              {s && (
                <p className="px-1 text-xs text-faint">
                  Pool account{" "}
                  <a href={explorerUrl("address", pool.address)} target="_blank" rel="noopener noreferrer" className="text-accent underline">
                    <Mono>{pool.address.slice(0, 6)}…</Mono>
                  </a>
                  . Shield and unshield in the Private balance tab, or on{" "}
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
