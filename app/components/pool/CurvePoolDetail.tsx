"use client";
// /pool/amm/[address]: one curve pool. Its reserves, the price they set, its epoch, and a quote for
// a swap against it (amm.ts, the same math the circuit runs). The creator takes liquidity back here
// once the lock has passed. Starting and settling epochs is open to anyone, like the oracle pool's.
import { MIN_LOCKED_SHARES, lpRemove, quoteSwap } from "@shade/shared/amm";
import { WSOL_MINT } from "@shade/shared";
import { removeCreatorLiquidityToWalletIxs, settleEpochIx } from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import Link from "next/link";
import { useState } from "react";
import { type CurvePool, readCurvePool } from "@/lib/client/ammPools";
import { useCurvePool } from "@/lib/client/hooks";
import { SHADE_POOL } from "@/lib/client/shadePool";
import { SOLANA_CLUSTER, SPL, explorerUrl } from "@/lib/client/solana";
import { useApp } from "../Providers";
import { PageTitle, PreviewNote } from "../game";
import { Button, Card, ErrorNote, Loading, Pill, cx, fmtUnits, useNow } from "../ui";
import { approxSecs, slotsToSecs, useShadeAction } from "../swap/common";

const input = "w-full rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm";
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** A mint's display name: the presets by name, anything else by its shortened address. */
export function mintLabel(mint: string): string {
  if (mint === WSOL_MINT) return "SOL";
  if (mint === SPL.USDC.mint) return "USDC";
  return short(mint);
}

const decimalsOfScale = (scale: bigint) => scale.toString().length - 1;
const human = (n: bigint, decimals: number) => Number(n) / 10 ** decimals;

function parseUnits(text: string, decimals: number): bigint | null {
  const t = text.trim();
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const [w = "0", f = ""] = t.split(".");
  const n = BigInt((w || "0") + (f + "0".repeat(decimals)).slice(0, decimals));
  return n > 0n ? n : null;
}

export function CurvePoolDetail({ address: addr }: { address: string }) {
  const { data: pool, error } = useCurvePool(addr);
  if (!SHADE_POOL) return <PreviewNote>Private pools aren&apos;t deployed on {SOLANA_CLUSTER}. They run on devnet today.</PreviewNote>;
  if (error && !pool) return <p className="text-sm text-bad">Couldn&apos;t read the pool: {error}</p>;
  if (pool === null) return <Loading label="Reading the pool…" />;
  return <Detail pool={pool} />;
}

function Detail({ pool }: { pool: CurvePool }) {
  const s = pool.state;
  const base = mintLabel(s.baseMint);
  const quote = mintLabel(s.quoteMint);
  const bd = decimalsOfScale(s.baseScale);
  const qd = s.quoteDecimals;
  const price = human(s.price, qd);
  const tvl = human(pool.reserves.quote, qd) + human(pool.reserves.base, bd) * price;
  return (
    <>
      <PageTitle
        kicker="▶ Pools · curve"
        title={`${base} / ${quote}`}
        action={
          <Link href="/pool" className="text-sm text-dim hover:text-accent">
            ← All pools
          </Link>
        }
      >
        A private x·y=k pool. Orders are sealed and fill inside Arcium&apos;s MPC against the reserves as they stood at the epoch&apos;s start; only the epoch&apos;s net moves the price.
      </PageTitle>
      <PreviewNote>
        {SOLANA_CLUSTER} only. Curve pools are new and have had no external audit. Sealed swaps and liquidity on curve pools run in the program and its tests today; this page shows
        quotes and the creator&apos;s controls, and trading here comes next.
      </PreviewNote>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="grid gap-5">
          <Card title="Pool" flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
            <dl className="grid grid-cols-2 gap-y-1.5 font-mono text-sm text-dim sm:grid-cols-4">
              <dt className="text-xs text-faint">Price</dt>
              <dd className="sm:col-span-3">
                {fmtUnits(price)} {quote} per {base}
              </dd>
              <dt className="text-xs text-faint">Reserves</dt>
              <dd className="sm:col-span-3">
                {fmtUnits(human(pool.reserves.base, bd))} {base} · {fmtUnits(human(pool.reserves.quote, qd))} {quote}
              </dd>
              <dt className="text-xs text-faint">Value</dt>
              <dd className="sm:col-span-3">
                {fmtUnits(tvl)} {quote}
              </dd>
              <dt className="text-xs text-faint">Private balances</dt>
              <dd className="sm:col-span-3">
                {fmtUnits(human(pool.custody.base, bd))} {base} · {fmtUnits(human(pool.custody.quote, qd))} {quote}
              </dd>
              <dt className="text-xs text-faint">Fee</dt>
              <dd className="sm:col-span-3">{s.feeBps / 100}%</dd>
              <dt className="text-xs text-faint">Status</dt>
              <dd className="sm:col-span-3">
                {s.exitMode ? <Pill tone="bad">exit mode</Pill> : pool.current ? <Pill tone="good">live</Pill> : <Pill tone="warn">replaced</Pill>} <span className="text-xs">#{String(pool.index)}</span>
              </dd>
              <dt className="text-xs text-faint">Address</dt>
              <dd className="sm:col-span-3">
                <a className="hover:text-accent" href={explorerUrl("address", pool.address)} target="_blank" rel="noreferrer">
                  {short(pool.address)} ↗
                </a>
              </dd>
            </dl>
          </Card>
          <QuoteCard pool={pool} base={base} quote={quote} bd={bd} qd={qd} />
        </div>
        <div className="grid content-start gap-5">
          <EpochPanel pool={pool} />
          <CreatorPanel pool={pool} base={base} quote={quote} bd={bd} qd={qd} />
        </div>
      </div>
    </>
  );
}

/** What a swap would fill at right now: amm.ts's quote, the circuit's exact math and rounding. */
function QuoteCard({ pool, base, quote, bd, qd }: { pool: CurvePool; base: string; quote: string; bd: number; qd: number }) {
  const [buyBase, setBuyBase] = useState(true);
  const [text, setText] = useState("");
  const amount = parseUnits(text, buyBase ? qd : bd);
  const q = amount
    ? quoteSwap({
        buyBase,
        amount,
        minOut: 0n,
        priceQuote: pool.reserves.quote,
        priceBase: pool.reserves.base,
        prevIn: 0n,
        feeBps: BigInt(pool.state.feeBps),
        maxFlowBps: pool.config?.maxFlowBps ?? 1000n,
      })
    : null;
  const outLabel = buyBase ? base : quote;
  const outHuman = q?.ok ? human(q.out, buyBase ? bd : qd) : null;
  const reason = q && !q.ok ? { zero_reserve: "The pool is empty.", over_flow_cap: "Over this epoch's flow cap: try a smaller order.", dust: "Too small to fill.", below_min_out: "" }[q.reason!] : null;
  return (
    <Card title="Quote" flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
      <div className="mb-3 flex gap-2">
        {[true, false].map((b) => (
          <button
            key={String(b)}
            type="button"
            aria-pressed={buyBase === b}
            onClick={() => setBuyBase(b)}
            className={cx("rounded-sm border px-3 py-1.5 font-mono text-sm", buyBase === b ? "border-accent text-accent" : "border-line-bright text-dim")}
          >
            {b ? `Buy ${base}` : `Sell ${base}`}
          </button>
        ))}
      </div>
      <label className="text-xs text-faint">
        {buyBase ? quote : base} to pay
        <input className={input} inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} placeholder="0.0" />
      </label>
      <p className="mt-3 font-mono text-sm">{outHuman !== null ? `≈ ${fmtUnits(outHuman)} ${outLabel}` : reason ? <span className="text-warn">{reason}</span> : "—"}</p>
      <p className="mt-2 text-xs text-faint">
        For the first order of an epoch. Later orders in the same epoch pay a little more, because the curve already moved for the ones before them; a sealed order carries a
        minimum fill and is refused below it, never filled worse.
      </p>
    </Card>
  );
}

function EpochPanel({ pool }: { pool: CurvePool }) {
  const { accountId } = useApp();
  const { step, busy, error } = useShadeAction();
  useNow(2000);
  const s = pool.state;
  const cfg = SHADE_POOL!;
  const age = pool.slot > s.epochStartSlot ? pool.slot - s.epochStartSlot : 0n;
  const due = s.ordersInEpoch >= Math.max(s.minOrders, 1) && age >= s.epochSlots;
  const settle = (first: boolean) =>
    void step(
      "settle",
      async (offset) => [await settleEpochIx({ cfg, payer: accountId!, pool: pool.address, offset })],
      first ? "First epoch started" : "Epoch settled",
      first ? "Starting the pool's first epoch…" : "Settling the epoch…",
      async () => {
        const p = (await readCurvePool(pool.address))?.state;
        return !!p && p.flowSeeded && p.settleSince === 0n;
      },
    );
  return (
    <Card title={`Epoch ${s.epoch.toString()}`} flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
      <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim">
        <dt>Orders this epoch</dt>
        <dd className="text-right">{s.ordersInEpoch}</dd>
        <dt>Open for</dt>
        <dd className="text-right">{approxSecs(slotsToSecs(age))}</dd>
        <dt>Settles after</dt>
        <dd className="text-right">{approxSecs(slotsToSecs(s.epochSlots))}</dd>
      </dl>
      {accountId && !s.flowSeeded && s.settleSince === 0n && !s.exitMode && (
        <Button variant="ghost" className="mt-3 w-full" loading={busy === "settle"} disabled={!!busy} onClick={() => settle(true)}>
          Start first epoch
        </Button>
      )}
      {accountId && s.flowSeeded && due && s.settleSince === 0n && !s.exitMode && (
        <Button variant="ghost" className="mt-3 w-full" loading={busy === "settle"} disabled={!!busy || (s.closing && s.swapsPending > 0)} onClick={() => settle(false)}>
          {s.swapsPending > 0 && !s.closing ? "Close epoch" : "Settle now"}
        </Button>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}

/** The creator's own liquidity: pro rata in both tokens, after the lock, never the locked shares. */
function CreatorPanel({ pool, base, quote, bd, qd }: { pool: CurvePool; base: string; quote: string; bd: number; qd: number }) {
  const { accountId } = useApp();
  const { send, busy, error } = useShadeAction();
  const now = useNow(10_000);
  const [text, setText] = useState("");
  const s = pool.state;
  const cfg = SHADE_POOL!;
  if (!accountId || accountId !== s.lpAuthority) return null;
  const lockUntil = pool.config ? Number(pool.config.lockUntil) * 1000 : 0;
  const locked = now < lockUntil;
  const mine = s.protocolShares;
  const shares = /^\d+$/.test(text.trim()) ? BigInt(text.trim()) : null;
  const out = shares && shares <= mine ? lpRemove(shares, { reserveQuote: pool.reserves.quote, reserveBase: pool.reserves.base, totalShares: s.totalShares }) : null;
  const between = s.ordersInEpoch === 0 && s.swapsPending === 0 && s.settleSince === 0n;
  const blocker = locked
    ? `Locked until ${new Date(lockUntil).toLocaleString()}.`
    : s.exitMode
      ? null
      : !between
        ? "The epoch holds orders: wait for it to settle."
        : !shares || shares > mine
          ? `Enter up to ${mine.toString()} shares.`
          : null;
  const remove = () =>
    void send(
      "remove",
      () => removeCreatorLiquidityToWalletIxs({ programId: cfg.programId, creator: createNoopSigner(address(accountId)), pool: s, poolAddress: pool.address, shares: shares! }),
      "Liquidity returned to your wallet",
    );
  return (
    <Card title="Your liquidity" flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
      <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim">
        <dt>Your shares</dt>
        <dd className="text-right">{mine.toString()}</dd>
        <dt>Locked forever</dt>
        <dd className="text-right">{MIN_LOCKED_SHARES.toString()}</dd>
        <dt>Lock</dt>
        <dd className="text-right">{locked ? `until ${new Date(lockUntil).toLocaleDateString()}` : "passed"}</dd>
      </dl>
      <label className="mt-3 block text-xs text-faint">
        Shares to take back
        <input className={input} inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)} placeholder={mine.toString()} disabled={locked} />
      </label>
      {out && (
        <p className="mt-2 font-mono text-xs text-dim">
          ≈ {fmtUnits(human(out.base, bd))} {base} + {fmtUnits(human(out.quote, qd))} {quote}
        </p>
      )}
      <Button variant="ghost" className="mt-3 w-full" loading={busy === "remove"} disabled={!!busy || !!blocker} onClick={remove}>
        Take back
      </Button>
      {blocker && <p className="mt-2 text-xs text-faint">{blocker}</p>}
      <ErrorNote error={error} />
    </Card>
  );
}
