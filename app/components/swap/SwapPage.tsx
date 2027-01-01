"use client";
// The Swap page: private swaps against our own pool (shade_pool on Arcium) on devnet. Layout: the
// swap on the left, your wallet and shielded balances in a card on the right (below it on a phone),
// then price tiles and the pool and epoch details, folded. Agent access lives in the account drawer.
import Link from "next/link";
import { useCallback, useState } from "react";
import { SHADE_POOL, holdsOf } from "@/lib/client/shadePool";
import { SOLANA_CLUSTER, explorerUrl } from "@/lib/client/solana";
import { useAccountDrawer } from "../account/AccountDrawer";
import { useApp } from "../Providers";
import { PageTitle, PreviewNote } from "../game";
import { Card, Mono, cx, fmtUnits, useNow } from "../ui";
import { EpochBody } from "./EpochCard";
import { type ShieldAsk, ShieldPanel } from "./ShieldForm";
import { SwapCard } from "./SwapCard";
import { TransferCard } from "./TransferCard";
import { type Side, human, usePrivateBalance } from "./common";

function Tile({ symbol, sub, price, change }: { symbol: string; sub: React.ReactNode; price: string; change?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 whitespace-nowrap rounded-xl border border-line-bright/70 bg-panel/85 px-3 py-3">
      <div>
        <p className="font-mono text-sm font-semibold">{symbol}</p>
        <p className="font-mono text-xs text-faint">{sub}</p>
      </div>
      <div className="text-right">
        <p className="font-mono text-sm">{price}</p>
        {change && <p className="font-mono text-xs text-faint">{change}</p>}
      </div>
    </div>
  );
}

function PriceTiles() {
  const { pool } = usePrivateBalance();
  const now = useNow(1000);
  if (!pool?.state || !SHADE_POOL) return null;
  const pyth = pool.pyth;
  const sol = pyth ? Number(pyth.price) / 1e6 : Number(pool.state.price) / 1e6;
  const age = pyth ? Math.max(0, Math.round(now / 1000 - pyth.publishTime)) : null;
  const short = (m: string) => `${m.slice(0, 4)}…${m.slice(-4)}`;
  return (
    // Side by side only where each tile fits on one line; the sidebar makes breakpoints a poor guide to that.
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-3">
      <Tile
        symbol="SOL"
        sub={
          <a href={explorerUrl("address", SHADE_POOL.baseMint)} target="_blank" rel="noopener noreferrer" className="hover:text-accent">
            {short(SHADE_POOL.baseMint)}
          </a>
        }
        price={sol > 0 ? `$${fmtUnits(sol)}` : "—"}
        change={age !== null ? `Pyth${pyth && pyth.confBps ? ` ±${pyth.confBps} bps` : ""} · ${age} s old` : "pool price"}
      />
      <Tile
        symbol="USDC"
        sub={
          <a href={explorerUrl("address", SHADE_POOL.quoteMint)} target="_blank" rel="noopener noreferrer" className="hover:text-accent">
            {short(SHADE_POOL.quoteMint)}
          </a>
        }
        price="$1.00"
        change="assumed 1:1 with USD"
      />
    </div>
  );
}

function PoolFacts() {
  const { pool } = usePrivateBalance();
  if (!pool?.state) return null;
  const holds = holdsOf(pool);
  return (
    <section aria-label="The pool" className="border-t border-dashed border-line pt-4">
      <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim">
        <dt>Pool liquidity (earns the fee)</dt>
        <dd className="text-right">
          {fmtUnits(human(pool.reserves.base, "SOL"))} SOL · {fmtUnits(human(pool.reserves.quote, "USDC"))} USDC
        </dd>
        {holds && (
          <>
            <dt>Free for swaps (the rest backs perps)</dt>
            <dd className="text-right" data-testid="free-liquidity">
              {fmtUnits(human(holds.free.base, "SOL"))} SOL · {fmtUnits(human(holds.free.quote, "USDC"))} USDC
            </dd>
          </>
        )}
        <dt>Users&apos; private balances (1:1)</dt>
        <dd className="text-right">
          {fmtUnits(human(pool.custody.base, "SOL"))} SOL · {fmtUnits(human(pool.custody.quote, "USDC"))} USDC
        </dd>
        <dt>Account</dt>
        <dd className="text-right">
          <a href={explorerUrl("address", pool.address)} target="_blank" rel="noopener noreferrer" className="text-accent underline">
            <Mono>{pool.address.slice(0, 6)}…</Mono>
          </a>
        </dd>
      </dl>
      <p className="mt-3 text-xs text-faint">
        Swaps fill at the Pyth oracle price plus the fee, not along a curve, so a fill tells nobody anything about other orders in the epoch. Private balances are
        held 1:1 and never lent; the{" "}
        <Link href="/pool" className="text-accent underline">
          pool&apos;s liquidity
        </Link>{" "}
        is the other side of every swap, and the fee accrues to it.
      </p>
    </section>
  );
}

const PRIVACY = (
  <p className="rounded-sm border border-cyan/30 bg-cyan/5 px-3 py-2 font-mono text-xs text-cyan">
    <span className="font-semibold">PRIVACY ·</span> Hidden: your balance, and each swap&apos;s size and direction (encrypted in this tab, computed by the Arcium cluster). Public: that your wallet
    has a private balance, every shield and unshield amount, when you trade, and each epoch&apos;s net flow. If you are the only trader in an epoch, its net is your order.
  </p>
);

export function SwapPage() {
  const { accountId } = useApp();
  const { openAccount } = useAccountDrawer();
  const { pool, poolError } = usePrivateBalance();
  const [ask, setAsk] = useState<ShieldAsk | null>(null);
  const [moving, setMoving] = useState(false);
  const [swapping, setSwapping] = useState(false);
  const shieldFor = useCallback((side: Side, need?: bigint) => setAsk({ side, need, at: Date.now() }), []);
  const balances = !!accountId && !!pool?.state;
  return (
    <>
      <PageTitle kicker="▶ Trade" title="Swap">
        Swap SOL and USDC privately against our own pool. Your order is encrypted before it leaves this tab; only the epoch&apos;s net ever moves on chain.
      </PageTitle>
      {!SHADE_POOL ? (
        <PreviewNote>Private swaps aren&apos;t deployed on {SOLANA_CLUSTER}. They run on devnet today.</PreviewNote>
      ) : (
        <>
          <PreviewNote>
            {SOLANA_CLUSTER} only. Devnet SOL and USDC have no value, and the pool&apos;s liquidity is seeded by its LP wallet. The pool program has had an internal review, not an external audit.
          </PreviewNote>
          {poolError && <p className="mb-4 text-sm text-bad">Couldn&apos;t read the pool: {poolError}</p>}
          <div className={cx("@container mx-auto w-full space-y-4", balances ? "max-w-4xl" : "max-w-xl")}>
            {/* By the space this column has, not the window's: the sidebar takes a varying share of that. */}
            <div className={cx("grid grid-cols-1 items-start gap-4", balances && "@2xl:grid-cols-[minmax(0,1fr)_19rem]")}>
              <SwapCard onShield={shieldFor} locked={moving} onBusy={setSwapping} />
              {balances && (
                <section aria-label="Your balances" className="rounded-2xl border border-line-bright/70 bg-panel/85 p-4 backdrop-blur" data-testid="balances-card">
                  <h2 className="mb-3 text-sm font-semibold">Your balances</h2>
                  <ShieldPanel ask={ask} onAskDone={() => setAsk(null)} locked={swapping} onBusy={setMoving} />
                </section>
              )}
            </div>
            <p className="text-center text-xs text-faint">
              Hidden: your shielded balance, and each swap&apos;s size and direction. Public: shield and unshield amounts, when you trade, and each epoch&apos;s net flow, which is your order if
              you&apos;re its only trader.
              {accountId && (
                <>
                  {" "}
                  Agent access is in{" "}
                  <button type="button" onClick={() => openAccount("trading")} className="text-accent underline">
                    your account
                  </button>
                  .
                </>
              )}
            </p>
            <TransferCard locked={moving || swapping} />
            <PriceTiles />
            <Card title="Pool and epoch details" collapsible defaultOpen={false}>
              <div className="space-y-5">
                <EpochBody />
                <PoolFacts />
                {PRIVACY}
              </div>
            </Card>
          </div>
        </>
      )}
    </>
  );
}
