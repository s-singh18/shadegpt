// The perps markets as the page shows them, and the shapes our market-data routes return. The order
// of PERP_MARKETS is the order of DEVNET_PERP_PARAMS.markets: the index is the market id.
import { DEVNET_PERP_PARAMS, type PerpParams } from "@shade/shared";

/** For the sample account: devnet's parameters, with caps to fit its much larger pool. */
export const PERP_PARAMS: PerpParams = { ...DEVNET_PERP_PARAMS, markets: DEVNET_PERP_PARAMS.markets.map((m) => ({ ...m, maxSideValueQuote: 1_000_000_000_000n })) };
export const PERP_SYMBOLS = ["SOL", "BTC", "ETH"] as const;
export type PerpSymbol = (typeof PERP_SYMBOLS)[number];

export const TIMEFRAMES = ["5m", "15m", "1h", "4h"] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

export interface MarketTicker {
  symbol: PerpSymbol;
  price: number;
  /** Percent over 24 h. */
  change24h: number;
  high24h: number;
  low24h: number;
}

export interface Candle {
  /** Open time, unix seconds. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** Listed so people can see what is next. No price, no trading. */
export const PLANNED_MARKETS = [
  { symbol: "ZEC", name: "Zcash" },
  { symbol: "HYPE", name: "Hyperliquid" },
] as const;

export const MARKET_NAME: Record<PerpSymbol, string> = { SOL: "Solana", BTC: "Bitcoin", ETH: "Ethereum" };

export const fmtPrice = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const maxLeverageLabel = (market: number) => `${Number(PERP_PARAMS.markets[market]!.maxLeverageX100) / 100}x`;
