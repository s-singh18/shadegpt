"use client";
// Trades the real pool where it has perps, and a sample account everywhere else. The two look the same
// on purpose, so the sample is always labelled (CLAUDE.md rule 4).
import { liquidationPrice } from "@shade/shared";
import { useRef, useState } from "react";
import { useShadePool } from "@/lib/client/hooks";
import { useChainPerps } from "@/lib/client/perpsChain";
import { useCandles, useSampleView, useTickers } from "@/lib/client/perpsStore";
import { SHADE_POOL } from "@/lib/client/shadePool";
import { SOLANA_CLUSTER } from "@/lib/client/solana";
import { PERP_SYMBOLS, TIMEFRAMES, type Timeframe } from "@/lib/perps/markets";
import type { PerpsView } from "@/lib/perps/view";
import { useApp } from "../Providers";
import { PreviewNote } from "../game";
import { ShieldPanel } from "../swap/ShieldForm";
import { usePrivateBalance, useUnlock } from "../swap/common";
import { ErrorNote, Loading, cx } from "../ui";
import { CandleChart, type PriceLine } from "./CandleChart";
import { MarketHeader } from "./MarketHeader";
import { MarketList } from "./MarketList";
import { type Gate, OrderPanel } from "./OrderPanel";
import { type BottomTab, Positions } from "./Positions";
import { SettingsNotice } from "./SettingsNotice";

const PANEL = "rounded-md border border-line-bright/70 bg-panel/85 p-4 backdrop-blur";

export function PerpsPage() {
  const pool = useShadePool();
  // Never fall back to sample trades because a read failed: say so instead.
  if (SHADE_POOL && !pool.data) return pool.error ? <ErrorNote error={`Couldn't read the pool: ${pool.error}`} /> : <Loading label="Reading the pool…" />;
  return pool.data?.perps ? <LivePerps /> : <SamplePerps />;
}

function SamplePerps() {
  const view = useSampleView();
  return (
    <>
      <PreviewNote>
        Prices are live. The balance, the pool and every position are sample data. Nothing is signed or sent, no real funds move, and reloading the page starts over.
      </PreviewNote>
      <Screen view={view} gate={null} />
      <Privacy live={false} />
    </>
  );
}

function LivePerps() {
  const { accountId, connect, connecting } = useApp();
  const { key, ledger, ledgerLoaded, unreadable } = usePrivateBalance();
  const { unlock, unlocking, error: unlockError } = useUnlock();
  const perps = useChainPerps();
  const shield = useRef<HTMLDivElement>(null);
  if (!perps) return <Loading label="Reading the pool…" />;
  const { view } = perps;

  let gate: Gate | null = null;
  if (!accountId) gate = { label: connecting ? "Connecting…" : "Connect wallet", loading: connecting, onClick: () => void connect() };
  else if (!key) gate = { label: "Unlock private balance", loading: unlocking, onClick: () => void unlock(), hint: "One signature opens your balance and positions in this tab. It costs nothing." };
  else if (unreadable || perps.unreadable) gate = { label: "Can't read this balance", hint: "It was opened with a different key." };
  else if (!ledgerLoaded) gate = { label: "Reading your balance…", loading: true };
  else if (!ledger?.funded || (view.usdc === 0n && view.positions.length === 0 && view.payouts.length === 0))
    gate = { label: "Shield USDC to start", hint: "Collateral comes from your private USDC balance.", onClick: () => shield.current?.scrollIntoView({ block: "center" }) };

  const notes = [
    perps.liquidated > 0 && `${perps.liquidated === 1 ? "A position of yours was" : `${perps.liquidated} positions of yours were`} liquidated. Anything left of the collateral ${view.payouts.length ? "is listed under your positions until it moves to" : "is in"} your private balance.`,
    perps.refused && "The pool refused a recent order of yours. It changed nothing.",
  ].filter((x) => x !== false);

  return (
    <>
      <PreviewNote>
        {SOLANA_CLUSTER} only: these tokens have no value. Orders are real transactions on that network. The program has had an internal review, not an external audit.
      </PreviewNote>
      {notes.map((n) => (
        <p key={n} role="status" className="mb-4 rounded-sm border border-warn/40 bg-warn/5 px-3 py-2 text-sm text-warn">
          {n}
        </p>
      ))}
      <SettingsNotice />
      <ErrorNote error={unlockError} />
      <Screen
        view={view}
        gate={gate}
        empty={!accountId ? "Connect a wallet to see your positions." : !key ? "Unlock your private balance to see your positions." : undefined}
        aside={
          accountId && (
            <section ref={shield} aria-label="Your balances" className={PANEL}>
              <h2 className="mb-3 text-sm font-semibold">Your balances</h2>
              <ShieldPanel locked={!!view.busy} />
            </section>
          )
        }
      />
      <Privacy live />
    </>
  );
}

function Screen({ view, gate, empty, aside }: { view: PerpsView | null; gate: Gate | null; empty?: string; aside?: React.ReactNode }) {
  const [market, setMarket] = useState(0);
  const [tf, setTf] = useState<Timeframe>("15m");
  const [tab, setTab] = useState<BottomTab>("positions");
  const tickers = useTickers();
  const symbol = PERP_SYMBOLS[market]!;
  const candles = useCandles(symbol, tf);
  const ticker = tickers.data?.[market] ?? null;

  const lines: PriceLine[] = view ? [{ id: "last", v: Number(view.mids[market]!) / 1e6, label: "Mark", tone: "last" }] : [];
  for (const p of view?.positions ?? []) {
    if (p.pos.market !== market) continue;
    const side = p.pos.isLong ? "long" : "short";
    lines.push({ id: `e${p.id}`, v: Number(p.pos.entryPrice) / 1e6, label: `Entry, ${side}`, tone: "entry" });
    const liq = Number(liquidationPrice(p.pos, view!.idx, view!.params)) / 1e6;
    if (liq > 0) lines.push({ id: `l${p.id}`, v: liq, label: `Liquidation, ${side}`, tone: "liq" });
  }

  return (
    // Sized by the space the page has, not the window: the sidebar and a docked chat both take some.
    <div className="@container">
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 @3xl:grid-cols-[minmax(0,1fr)_300px] @5xl:grid-cols-[190px_minmax(0,1fr)_300px]">
        <div className="@3xl:col-span-2 @5xl:col-span-1">
          <MarketList tickers={tickers.data} market={market} onPick={setMarket} />
        </div>
        <div className={cx(PANEL, "min-w-0")}>
          {view ? <MarketHeader ticker={ticker} market={market} view={view} /> : !tickers.error && <Loading label="Loading prices…" />}
          <ErrorNote error={tickers.error} />
          <div className="mb-2 mt-4 flex gap-1" role="group" aria-label="Candle length">
            {TIMEFRAMES.map((t) => (
              <button
                key={t}
                type="button"
                aria-pressed={tf === t}
                onClick={() => setTf(t)}
                className={cx("rounded-sm px-2.5 py-1 font-mono text-xs transition", tf === t ? "bg-accent/15 font-semibold text-accent" : "text-dim hover:text-text")}
              >
                {t}
              </button>
            ))}
          </div>
          {candles.data ? (
            <CandleChart candles={candles.data} lines={lines} label={`${symbol} price, ${tf} candles`} />
          ) : (
            <div className="flex h-[380px] items-center justify-center text-sm text-faint">{candles.error ?? <Loading label="Loading chart…" />}</div>
          )}
          <p className="mt-2 text-xs text-faint">
            {view?.indicative ? "Binance spot prices against USDT, the mark included. The pool takes a fresh Pyth price just before each order, and fills at that plus the spread." : view?.live ? "Candles and the market list are Binance spot prices against USDT. The mark is the pool's own price, and orders fill at it plus the spread." : "Binance spot prices against USDT. Live orders will fill at the Pyth price."}
          </p>
        </div>
        {view && (
          <OrderPanel key={symbol} market={market} symbol={symbol} view={view} gate={gate} onOpened={() => setTab("positions")} />
        )}
      </div>
      {view && (
        <div className="mt-4 space-y-4">
          <Positions view={view} empty={empty} tab={tab} onTab={setTab} />
          {aside}
        </div>
      )}
    </div>
  );
}

function Privacy({ live }: { live: boolean }) {
  return (
    <section className="mt-6 grid gap-4 text-sm text-dim sm:grid-cols-3" aria-label={live ? "What is private" : "What will be private"}>
      <div>
        <h3 className="mb-1 font-semibold text-text">{live ? "Hidden" : "Planned to be hidden"}</h3>
        <p>
          {live
            ? "What each order does, which market it is in, its side and size, and whether it was refused. Your entry price, collateral and liquidation price."
            : "Your market, size, side, entry price, collateral and liquidation price."}
        </p>
      </div>
      <div>
        <h3 className="mb-1 font-semibold text-text">Still public</h3>
        <p>Amounts you shield and unshield, that you sent an order or were liquidated, and each market&apos;s long and short totals once per epoch.</p>
      </div>
      <div>
        <h3 className="mb-1 font-semibold text-text">Limits to know</h3>
        <p>If you are the only trader in an epoch, the change in totals reveals your trade. The enclave that runs liquidations can read positions.</p>
      </div>
    </section>
  );
}
