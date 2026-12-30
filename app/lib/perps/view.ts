// What the Perps page draws and can do, whether the account is the sample one (sample.ts) or the real
// pool's (chain.ts). Amounts are base units, as in @shade/shared perps.ts.
import { type BorrowIndexes, type MarketQuote, type OpenPreview, type OpenRefusal, type Payout, type PerpParams, type PoolSide, type Position, borrowFee, pnlAt, previewOpen } from "@shade/shared";

/** One open position per slot: any market can use any slot. */
export const MAX_POSITIONS = 3;

export interface OpenedPosition {
  id: number;
  pos: Position;
  openFee: bigint;
  /** A liquidation check on it is in flight. */
  checking?: boolean;
}

/** What a close or a liquidation paid, waiting in the position's account to be moved into the balances. */
export interface WaitingPayout {
  id: number;
  quote: bigint;
  base: bigint;
  /** The epoch it is from has settled, so it can be moved now. */
  ready: boolean;
}

export interface HistoryRow {
  id: number;
  at: number;
  kind: "opened" | "closed" | "liquidated" | "added";
  market: number;
  isLong: boolean;
  size: bigint;
  /** null where the chain doesn't say. */
  price: bigint | null;
  /** Realized, after every fee. null for an open or added collateral, or where the chain doesn't say. */
  net: bigint | null;
  payout: Payout | null;
  amount: bigint | null;
}

export interface OrderInput {
  market: number;
  isLong: boolean;
  collateral: bigint;
  leverageX100: bigint;
}

export type Refusal = OpenRefusal | "slots" | "no-position";

export interface PerpsView {
  /** Real orders on a real pool. False: the sample account. */
  live: boolean;
  params: PerpParams;
  mids: bigint[];
  quotes: MarketQuote[];
  idx: BorrowIndexes;
  side: PoolSide;
  /** Private USDC. null while locked or unread. */
  usdc: bigint | null;
  positions: OpenedPosition[];
  payouts: WaitingPayout[];
  history: HistoryRow[];
  /** The pool's operator has stopped new positions. Closing and adding collateral still work. */
  paused: boolean;
  /** The marks are live market prices, not the pool's: it takes its own just before an order. */
  indicative: boolean;
  /** Every slot is taken. */
  full: boolean;
  /** Why no order can go out now, or null. */
  blocked: string | null;
  /** Your balance is settling in another pool: until it has, you can only close. */
  elsewhere: boolean;
  /** The action running: "open", "add:<id>", "close:<id>" or "collect:<id>". */
  busy: string | null;
  /** Each resolves with what went wrong, or null. */
  open(o: OrderInput): Promise<string | null>;
  add(id: number, amount: bigint): Promise<string | null>;
  close(id: number): Promise<string | null>;
  collect(id: number): Promise<string | null>;
}

export const previewOn = (v: Pick<PerpsView, "params" | "quotes" | "idx" | "side" | "usdc">, o: OrderInput): OpenPreview =>
  previewOpen({ ...o, quotes: v.quotes, idx: v.idx, custodyQuote: v.usdc ?? 0n, side: v.side }, v.params);

/** A position's profit at the mark after borrow, before the closing fee. */
export const livePnl = (v: Pick<PerpsView, "params" | "idx" | "mids">, pos: Position) => pnlAt(pos, v.mids[pos.market]!, v.params) - borrowFee(pos, v.idx, v.params);

/**
 * The most the leverage slider offers, × 100. The pool refuses anything over its maximum at the price the
 * order lands at, not the one on screen: at exactly 3x, any rise in price would be refused.
 */
export const sliderMaxX100 = (maxLeverageX100: bigint) => Number(maxLeverageX100) - 10;

/** `REFUSAL_TEXT`, with the pool's own numbers where they say more. */
export function refusalText(r: Refusal, p: Pick<PerpParams, "minValueQuote" | "markets">, market: number, paused = false): string {
  if (r === "min-size") return `The smallest position is $${Number(p.minValueQuote) / 1e6}. Add collateral or leverage.`;
  if (r === "market-cap" && paused) return "New positions are paused. You can still close, or add collateral.";
  if (r === "market-cap" && p.markets[market]?.maxSideValueQuote === 0n) return "This market isn't taking new positions.";
  return REFUSAL_TEXT[r];
}

export const ELSEWHERE = "Your balance is settling in another pool, which takes about a minute. Until then you can close a position, but not open one or add collateral.";

export const REFUSAL_TEXT: Record<Refusal, string> = {
  delegate: "Agents can't open positions yet.",
  market: "This market isn't open.",
  "has-position": "That slot already holds a position.",
  empty: "Enter an amount.",
  "min-size": "That's smaller than this pool's smallest position.",
  leverage: "That's over this market's maximum leverage.",
  balance: "Not enough USDC in your balance for the collateral and the fee.",
  "market-cap": "This side of the market is at its limit. Try a smaller size.",
  utilization: "The pool can't back a position that size right now. Try a smaller one.",
  overflow: "That amount is too large.",
  slots: `You can hold ${MAX_POSITIONS} positions at once, counting any whose payout is still waiting to be moved.`,
  "no-position": "That position is already closed.",
};
