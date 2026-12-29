"use client";
import { liquidationPrice } from "@shade/shared";
import { useState } from "react";
import { useCandles, useSample, useTickers } from "@/lib/client/perpsStore";
import { PERP_PARAMS, PERP_SYMBOLS, TIMEFRAMES, type Timeframe } from "@/lib/perps/markets";
import { midsOf, quotesOf } from "@/lib/perps/sample";
import { ErrorNote, Loading, cx } from "../ui";
import { CandleChart, type PriceLine } from "./CandleChart";
import { MarketHeader } from "./MarketHeader";
import { MarketList } from "./MarketList";
import { OrderPanel } from "./OrderPanel";
import { type BottomTab, Positions } from "./Positions";

const PANEL = "rounded-md border border-line-bright/70 bg-panel/85 p-4 backdrop-blur";

export function PerpsPage() {
  const [market, setMarket] = useState(0);
  const [tf, setTf] = useState<Timeframe>("15m");
  const [tab, setTab] = useState<BottomTab>("positions");
  const tickers = useTickers();
  const symbol = PERP_SYMBOLS[market]!;
  const candles = useCandles(symbol, tf);
  const sample = useSample();

  const ticker = tickers.data?.[market];
  const mids = tickers.data ? midsOf(tickers.data.map((t) => t.price)) : null;
  const quotes = mids ? quotesOf(mids) : null;

  const lines: PriceLine[] = ticker ? [{ id: "last", v: ticker.price, label: "Mark", tone: "last" }] : [];
  for (const p of sample?.positions ?? []) {
    if (p.pos.market !== market) continue;
    const side = p.pos.isLong ? "long" : "short";
    lines.push({ id: `e${p.id}`, v: Number(p.pos.entryPrice) / 1e6, label: `Entry, ${side}`, tone: "entry" });
    const liq = Number(liquidationPrice(p.pos, sample!.idx, PERP_PARAMS)) / 1e6;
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
          {ticker && sample && quotes ? <MarketHeader ticker={ticker} market={market} sample={sample} quotes={quotes} /> : !tickers.error && <Loading label="Loading prices…" />}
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
          <p className="mt-2 text-xs text-faint">Binance spot prices against USDT. Live orders will fill at the Pyth price.</p>
        </div>
        {sample && mids && quotes && <OrderPanel key={symbol} market={market} symbol={symbol} sample={sample} mids={mids} quotes={quotes} onOpened={() => setTab("positions")} />}
      </div>
      {sample && mids && (
        <div className="mt-4">
          <Positions sample={sample} mids={mids} tab={tab} onTab={setTab} />
        </div>
      )}
      <Privacy />
    </div>
  );
}

function Privacy() {
  return (
    <section className="mt-6 grid gap-4 text-sm text-dim @3xl:grid-cols-3" aria-label="What will be private">
      <div>
        <h3 className="mb-1 font-semibold text-text">Planned to be hidden</h3>
        <p>Your size, side, entry price, collateral and liquidation price. We also aim to hide which market you traded.</p>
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
