"use client";
// /pool/amm/[address]: one curve pool. Its reserves, the price they set, its epoch, and a quote for
// a swap against it (amm.ts, the same math the circuit runs). The creator takes liquidity back here
// once the lock has passed. Starting and settling epochs is open to anyone, like the oracle pool's.
import { MIN_LOCKED_SHARES, lpRemove } from "@shade/shared/amm";
import { WSOL_MINT } from "@shade/shared";
import { removeCreatorLiquidityToWalletIxs, settleEpochIx } from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import Link from "next/link";
import { useState } from "react";
import { type CurvePool, curvePoolConfig, readCurvePool } from "@/lib/client/ammPools";
import { pollKeys, useCurvePool } from "@/lib/client/hooks";
import { SHADE_POOL, settleTaken } from "@/lib/client/shadePool";
import { SOLANA_CLUSTER, SPL, explorerUrl } from "@/lib/client/solana";
import { MoveToHub } from "./MoveToHub";
import { OldBalanceCard } from "./OldBalanceCard";
import { CurveBalanceCard, CurveLiquidityCard, CurveSwapCard } from "./CurveTrade";
import { useApp } from "../Providers";
import { PageTitle, PreviewNote } from "../game";
import { Button, Card, ErrorNote, Loading, Pill, fmtUnits, useNow } from "../ui";
import { SETTLE_LATE, approxSecs, slotsToSecs, useShadeAction } from "../swap/common";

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

export function CurvePoolDetail({ address: addr }: { address: string }) {
  const { data: pool, error } = useCurvePool(addr);
  if (!SHADE_POOL) return <PreviewNote>Private pools aren&apos;t deployed on {SOLANA_CLUSTER}. They run on devnet today.</PreviewNote>;
  if (error && !pool)
    return (
      <Card title="No curve pool here" flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
        <p className="text-sm text-bad" data-testid="curve-pool-error">
          {error}
        </p>
        <Link href="/pool" className="mt-3 inline-block text-sm text-accent hover:underline">
          ← All pools
        </Link>
      </Card>
    );
  if (pool === null) return <Loading label="Reading the pool…" />;
  return <Detail pool={pool} />;
}

function Detail({ pool }: { pool: CurvePool }) {
  const now = useNow(30_000);
  const s = pool.state;
  const base = mintLabel(s.baseMint);
  const quote = mintLabel(s.quoteMint);
  const bd = decimalsOfScale(s.baseScale);
  const qd = s.quoteDecimals;
  const price = human(s.price, qd);
  const tvl = human(pool.reserves.quote, qd) + human(pool.reserves.base, bd) * price;
  const pair = { base, quote, bd, qd };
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
        A private x·y=k pool{pool.range.priceMin === 0n ? "" : ", its liquidity concentrated in a price range"}. Orders are sealed and fill inside Arcium&apos;s MPC against the reserves as they stood at the epoch&apos;s start; only the epoch&apos;s net moves the price.
      </PageTitle>
      <PreviewNote>
        {SOLANA_CLUSTER} only. Curve pools are new and have had no external audit. Shield, swap and liquidity here are live on {SOLANA_CLUSTER} with test funds only.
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
              {/* On the hub, custody is every pool's together. */}
              <dt className="text-xs text-faint">{s.onHub ? "Hub balances" : "Private balances"}</dt>
              <dd className="sm:col-span-3">
                {fmtUnits(human(pool.custody.base, bd))} {base} · {fmtUnits(human(pool.custody.quote, qd))} {quote}
                {s.onHub && <span className="block text-xs text-faint">all users, all hub pools</span>}
              </dd>
              <dt className="text-xs text-faint">Range</dt>
              <dd className="sm:col-span-3">
                {pool.range.priceMin === 0n ? (
                  "Full range"
                ) : (
                  <>
                    {fmtUnits(human(pool.range.priceMin, qd))} – {fmtUnits(human(pool.range.priceMax, qd))} {quote}
                    {pool.reserves.base === 0n || pool.reserves.quote === 0n ? (
                      <Pill tone="warn">at its {pool.reserves.base === 0n ? "top" : "bottom"}</Pill>
                    ) : null}
                  </>
                )}
              </dd>
              <dt className="text-xs text-faint">Fee</dt>
              <dd className="sm:col-span-3">{s.feeBps / 100}%</dd>
              <dt className="text-xs text-faint">Status</dt>
              <dd className="sm:col-span-3">
                {s.exitMode ? <Pill tone="bad">exit mode</Pill> : pool.current ? <Pill tone="good">live</Pill> : <Pill tone="warn">replaced</Pill>} <span className="text-xs">#{String(pool.index)}</span>
              </dd>
              {pool.config && (
                <>
                  <dt className="text-xs text-faint">Creator lock</dt>
                  <dd className="sm:col-span-3" data-testid="curve-creator-lock">
                    {Number(pool.config.lockUntil) * 1000 > now
                      ? `the creator's liquidity stays until ${new Date(Number(pool.config.lockUntil) * 1000).toLocaleString()}`
                      : "passed: the creator can take its liquidity back"}
                  </dd>
                </>
              )}
              <dt className="text-xs text-faint">Address</dt>
              <dd className="sm:col-span-3">
                <a className="hover:text-accent" href={explorerUrl("address", pool.address)} target="_blank" rel="noreferrer">
                  {short(pool.address)} ↗
                </a>
              </dd>
            </dl>
          </Card>
          <CurveSwapCard pool={pool} pair={pair} />
          <CurveLiquidityCard pool={pool} pair={pair} />
        </div>
        <div className="grid content-start gap-5">
          <CurveBalanceCard pool={pool} pair={pair} />
          <OldBalanceCard cfg={curvePoolConfig(pool.state)} pool={pool.address} state={pool.state} mxeKey={pool.mxeKey} base={{ symbol: pair.base, decimals: pair.bd }} quote={{ symbol: pair.quote, decimals: pair.qd }} />
          <EpochPanel pool={pool} />
          <CreatorPanel pool={pool} base={base} quote={quote} bd={bd} qd={qd} />
        </div>
      </div>
    </>
  );
}

function EpochPanel({ pool }: { pool: CurvePool }) {
  const { accountId } = useApp();
  // This pool's own data, not the oracle pool's (the default).
  const { step, busy, error } = useShadeAction([
    pollKeys.curvePool(pool.address),
    ...(accountId ? [pollKeys.curveLedger(pool.address, accountId), pollKeys.curveWallet(pool.address, accountId), pollKeys.ledger(accountId)] : []),
  ]);
  const [late, setLate] = useState(false);
  useNow(2000);
  const s = pool.state;
  const cfg = SHADE_POOL!;
  const age = pool.slot > s.epochStartSlot ? pool.slot - s.epochStartSlot : 0n;
  const due = s.ordersInEpoch >= Math.max(s.minOrders, 1) && age >= s.epochSlots;
  const settle = (first: boolean) => {
    setLate(false);
    void step(
      "settle",
      async (offset) => [await settleEpochIx({ cfg, payer: accountId!, pool: pool.address, offset })],
      first ? "First epoch started" : "Epoch settled",
      first ? "Starting the pool's first epoch…" : "Settling the epoch…",
      async () => {
        const p = (await readCurvePool(pool.address))?.state;
        return !!p && p.flowSeeded && p.settleSince === 0n;
      },
      { onLate: () => setLate(true), taken: settleTaken(s, async () => (await readCurvePool(pool.address))?.state) },
    );
  };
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
      {late && busy === "settle" && <p className="mt-3 text-xs text-warn">{SETTLE_LATE}</p>}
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
    <Card title="Your creator liquidity" flat className="rounded-md border border-line-bright/70 bg-panel/85 p-5">
      <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim">
        <dt>Creator shares</dt>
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
      {/* A replaced pool only winds down: its holders exit, nobody trades it, so there's nothing to move. */}
      {!s.onHub && pool.current && (
        <div className="mt-4 border-t border-dashed border-line pt-3 empty:hidden">
          <MoveToHub pool={pool.address} state={s} hasPerps={false} reload={[pollKeys.curvePool(pool.address)]} />
        </div>
      )}
    </Card>
  );
}
