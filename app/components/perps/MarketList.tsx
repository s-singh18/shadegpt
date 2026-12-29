"use client";
import { useState } from "react";
import { MARKET_NAME, type MarketTicker, PERP_SYMBOLS, PLANNED_MARKETS, fmtPrice, maxLeverageLabel } from "@/lib/perps/markets";
import { Pill, cx } from "../ui";

export const Change = ({ pct }: { pct: number }) => (
  <span className={cx("font-mono", pct >= 0 ? "text-good" : "text-bad")}>
    {pct >= 0 ? "+" : "−"}
    {Math.abs(pct).toFixed(2)}%
  </span>
);

export function MarketList({ tickers, market, onPick }: { tickers: MarketTicker[] | null; market: number; onPick: (market: number) => void }) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const hit = (symbol: string, name: string) => `${symbol} ${name}`.toLowerCase().includes(q);
  const open = PERP_SYMBOLS.map((symbol, i) => ({ symbol, i })).filter(({ symbol }) => hit(symbol, MARKET_NAME[symbol]));
  const planned = PLANNED_MARKETS.filter((m) => hit(m.symbol, m.name));

  return (
    <section aria-label="Markets" className="rounded-md border border-line-bright/70 bg-panel/85 p-2 backdrop-blur">
      <input
        type="search"
        aria-label="Search markets"
        placeholder="Search markets"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        className="mb-2 w-full rounded-sm border border-line bg-panel-2/60 px-2.5 py-1.5 text-sm outline-none placeholder:text-faint focus:border-accent/60"
      />
      <ul className="grid grid-cols-2 gap-0.5 @3xl:grid-cols-5 @5xl:grid-cols-1">
        {open.map(({ symbol, i }) => {
          const t = tickers?.[i];
          return (
            <li key={symbol}>
              <button
                type="button"
                aria-pressed={i === market}
                onClick={() => onPick(i)}
                className={cx("w-full rounded-sm border px-2.5 py-2 text-left transition", i === market ? "border-accent/60 bg-panel-2" : "border-transparent hover:bg-panel-2/60")}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="font-semibold">
                    {symbol} <span className="font-mono text-xs font-normal text-faint">{maxLeverageLabel(i)}</span>
                  </span>
                  <span className="font-mono text-sm">{t ? fmtPrice(t.price) : "…"}</span>
                </span>
                <span className="flex items-center justify-between gap-2 text-xs text-faint">
                  {MARKET_NAME[symbol]}
                  {t && <Change pct={t.change24h} />}
                </span>
              </button>
            </li>
          );
        })}
        {planned.map((m) => (
          <li key={m.symbol} className="flex items-center justify-between gap-2 px-2.5 py-2">
            <span>
              <span className="font-semibold text-dim">{m.symbol}</span>
              <span className="block text-xs text-faint">{m.name}</span>
            </span>
            <Pill>Planned</Pill>
          </li>
        ))}
        {open.length + planned.length === 0 && <li className="px-2.5 py-3 text-sm text-faint">No market matches.</li>}
      </ul>
    </section>
  );
}
