"use client";
import { BORROW_INDEX_SCALE, advanceBorrowIndex, availableToOpen, bookTotals, poolUtilization } from "@shade/shared";
import { type MarketTicker, PERP_SYMBOLS, fmtPrice } from "@/lib/perps/markets";
import type { PerpsView } from "@/lib/perps/view";
import { usd } from "../ui";
import { Change } from "./MarketList";

const Stat = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div>
    <dt className="text-xs text-faint">{label}</dt>
    <dd className="mt-0.5 font-mono text-sm">{children}</dd>
  </div>
);

/** `ticker` is the 24 h market data, null while it can't be read. */
export function MarketHeader({ ticker, market, view }: { ticker: MarketTicker | null; market: number; view: PerpsView }) {
  const { side, quotes, params, live } = view;
  const u = poolUtilization(side.reserves, bookTotals(side.book, params));
  const tag = live ? "" : " (sample)";
  // From the index itself: borrowRateBpsPerHour rounds to whole bps, and these are fractions of one.
  const rate = (isLong: boolean) => {
    const hourly = advanceBorrowIndex(0n, 3600n, isLong && params.markets[market]!.baseBacked ? u.base : u.quote, params);
    return `${((Number(hourly) / Number(BORROW_INDEX_SCALE)) * 100).toFixed(4)}%`;
  };
  const room = (isLong: boolean) => usd(Number(availableToOpen(market, isLong, side, quotes, params)) / 1e6);
  const oi = side.book[market]!;
  const [long, short] = [Number(oi.longEntryValue) / 1e6, Number(oi.shortEntryValue) / 1e6];

  return (
    <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
      <div>
        <h2 className="text-sm text-dim">{PERP_SYMBOLS[market]}-PERP</h2>
        <p className="font-mono text-2xl font-semibold" data-testid="mark-price">
          {fmtPrice(Number(view.mids[market]!) / 1e6)}
        </p>
      </div>
      <dl className="flex flex-wrap gap-x-6 gap-y-2">
        {ticker && (
          <>
            <Stat label={live ? "24h change (Binance)" : "24h change"}>
              <Change pct={ticker.change24h} />
            </Stat>
            <Stat label={live ? "24h high / low (Binance)" : "24h high / low"}>
              {fmtPrice(ticker.high24h)} / {fmtPrice(ticker.low24h)}
            </Stat>
          </>
        )}
        <Stat label={`Room to long / short${tag}`}>
          {room(true)} / {room(false)}
        </Stat>
        <Stat label={`Open long / short${tag}`}>
          {usd(long)} / {usd(short)}
        </Stat>
        <Stat label={`Pool in use, USDC / SOL${tag}`}>
          {(Number(u.quote) / 100).toFixed(1)}% / {(Number(u.base) / 100).toFixed(1)}%
        </Stat>
        <Stat label={`Borrow per hour, long / short${tag}`}>
          {rate(true)} / {rate(false)}
        </Stat>
      </dl>
    </div>
  );
}
