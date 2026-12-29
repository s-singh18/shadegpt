"use client";
import { BORROW_INDEX_SCALE, type MarketQuote, advanceBorrowIndex, availableToOpen, bookTotals, poolUtilization } from "@shade/shared";
import { type MarketTicker, PERP_PARAMS, fmtPrice } from "@/lib/perps/markets";
import { type SampleState, poolSide } from "@/lib/perps/sample";
import { usd } from "../ui";
import { Change } from "./MarketList";

const Stat = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div>
    <dt className="text-xs text-faint">{label}</dt>
    <dd className="mt-0.5 font-mono text-sm">{children}</dd>
  </div>
);

export function MarketHeader({ ticker, market, sample, quotes }: { ticker: MarketTicker; market: number; sample: SampleState; quotes: MarketQuote[] }) {
  const side = poolSide(sample);
  const u = poolUtilization(sample.reserves, bookTotals(sample.book, PERP_PARAMS));
  // From the index itself: borrowRateBpsPerHour rounds to whole bps, and these are fractions of one.
  const rate = (isLong: boolean) => {
    const hourly = advanceBorrowIndex(0n, 3600n, isLong && PERP_PARAMS.markets[market]!.baseBacked ? u.base : u.quote, PERP_PARAMS);
    return `${((Number(hourly) / Number(BORROW_INDEX_SCALE)) * 100).toFixed(4)}%`;
  };
  const room = (isLong: boolean) => usd(Number(availableToOpen(market, isLong, side, quotes, PERP_PARAMS)) / 1e6);
  const oi = sample.book[market]!;
  const [long, short] = [Number(oi.longEntryValue) / 1e6, Number(oi.shortEntryValue) / 1e6];

  return (
    <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
      <div>
        <h2 className="text-sm text-dim">{ticker.symbol}-PERP</h2>
        <p className="font-mono text-2xl font-semibold" data-testid="mark-price">
          {fmtPrice(ticker.price)}
        </p>
      </div>
      <dl className="flex flex-wrap gap-x-6 gap-y-2">
        <Stat label="24h change">
          <Change pct={ticker.change24h} />
        </Stat>
        <Stat label="24h high / low">
          {fmtPrice(ticker.high24h)} / {fmtPrice(ticker.low24h)}
        </Stat>
        <Stat label="Room to long / short (sample)">
          {room(true)} / {room(false)}
        </Stat>
        <Stat label="Open long / short (sample)">
          {usd(long)} / {usd(short)}
        </Stat>
        <Stat label="Borrow per hour, long / short (sample)">
          {rate(true)} / {rate(false)}
        </Stat>
      </dl>
    </div>
  );
}
