"use client";
// The Swap page: private swaps against our own pool (shade_pool on Arcium) on devnet. Layout: the
// swap card, with price tiles under it; your private balance, the epoch and agent access beside it.
import Link from "next/link";
import { SHADE_POOL } from "@/lib/client/shadePool";
import { SOLANA_CLUSTER, explorerUrl } from "@/lib/client/solana";
import { PageTitle, PreviewNote } from "../game";
import { Card, Mono, fmtUnits, useNow } from "../ui";
import { AgentLedgerCard } from "./AgentLedgerCard";
import { EpochCard } from "./EpochCard";
import { PrivateBalanceCard } from "./PrivateBalanceCard";
import { SwapCard } from "./SwapCard";
import { human, usePrivateBalance } from "./common";

function Tile({ symbol, sub, price, change }: { symbol: string; sub: React.ReactNode; price: string; change?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between rounded-xl border border-line-bright/70 bg-panel/85 px-4 py-3">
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
    <div className="grid gap-3 sm:grid-cols-2">
      <Tile
        symbol="SOL"
        sub={
          <a href={explorerUrl("address", SHADE_POOL.baseMint)} target="_blank" rel="noopener noreferrer" className="hover:text-accent">
            {short(SHADE_POOL.baseMint)}
          </a>
        }
        price={sol > 0 ? `$${fmtUnits(sol)}` : "—"}
        change={age !== null ? `Pyth · ${age} s ago${pyth && pyth.confBps ? ` · ±${pyth.confBps} bps` : ""}` : "pool price"}
      />
      <Tile
        symbol="USDC"
        sub={
          <a href={explorerUrl("address", SHADE_POOL.quoteMint)} target="_blank" rel="noopener noreferrer" className="hover:text-accent">
            {short(SHADE_POOL.quoteMint)}
          </a>
        }
        price="$1.00"
        change="assumed: the pool prices SOL/USD"
      />
    </div>
  );
}

function PoolFacts() {
  const { pool } = usePrivateBalance();
  if (!pool?.state) return null;
  return (
    <Card title="The pool" flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
      <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim">
        <dt>Pool liquidity (earns the fee)</dt>
        <dd className="text-right">
          {fmtUnits(human(pool.reserves.base, "SOL"))} SOL · {fmtUnits(human(pool.reserves.quote, "USDC"))} USDC
        </dd>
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
    </Card>
  );
}

/** The three steps, so nobody mistakes shielding for providing liquidity. */
const STEPS: [string, string, string][] = [
  ["1 · Shield", "SOL or USDC moves from your wallet into your private balance, held 1:1. The amount is public.", "public"],
  ["2 · Swap privately", "Your private balance trades at the Pyth price plus the fee. Size and direction stay encrypted.", "hidden"],
  ["3 · Unshield", "Back to your wallet once your last swap's epoch has settled (about a minute). The amount is public.", "public"],
];

function HowItWorks() {
  return (
    <ol className="mb-5 grid gap-3 sm:grid-cols-3" aria-label="How private swaps work">
      {STEPS.map(([title, body, tone]) => (
        <li key={title} className="rounded-md border border-line-bright/70 bg-panel/85 px-4 py-3">
          <p className="flex items-center justify-between font-mono text-sm font-semibold">
            {title}
            <span className={tone === "hidden" ? "text-xs font-normal text-cyan" : "text-xs font-normal text-faint"}>{tone}</span>
          </p>
          <p className="mt-1 text-xs text-dim">{body}</p>
        </li>
      ))}
    </ol>
  );
}

const PRIVACY = (
  <p className="rounded-sm border border-cyan/30 bg-cyan/5 px-3 py-2 font-mono text-xs text-cyan">
    <span className="font-semibold">PRIVACY ·</span> Hidden: your balance, and each swap&apos;s size and direction (encrypted in this tab, computed by the Arcium cluster). Public: that your wallet
    has a private balance, every shield and unshield amount, when you trade, and each epoch&apos;s net flow. If you are the only trader in an epoch, its net is your order.
  </p>
);

export function SwapPage() {
  const { poolError } = usePrivateBalance();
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
          <HowItWorks />
          <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
            <div className="mx-auto w-full max-w-xl space-y-4">
              <SwapCard />
              <PriceTiles />
              {PRIVACY}
              <PoolFacts />
            </div>
            <div className="space-y-4">
              <PrivateBalanceCard />
              <EpochCard />
              <AgentLedgerCard />
            </div>
          </div>
        </>
      )}
    </>
  );
}
