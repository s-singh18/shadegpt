// Where a perp strategy's position lives. The Jupiter adapter (jupiterPerps.ts) is the only file
// that talks to Jupiter Perps; MockPerpVenue is an in-memory market for tests and for running the
// whole perp path with no chain (PERP_VENUE=mock, the default). shade_pool v3 perps plug in here
// later: the rules use only open (with its stop), set-stop and close.
//
// The venue reports the liquidation price and the fees; the rules never compute Jupiter's formula.
// Amounts are USD unless named otherwise; prices are USD per SOL.
import { PERP_FEE_PCT, PERP_IMPACT_BPS, PERP_LONG_SWAP_PCT, type PerpSide } from "@shade/shared";

export interface PerpSigner {
  secretKey: Uint8Array;
  publicKey: string;
}

export interface PerpMarketState {
  market: string;
  /** The venue's mark (oracle) price. */
  price: number;
  /** Borrow rate by side, percent per hour. */
  borrowPctPerHour: { long: number; short: number };
  /** Fee at open and at close, percent of size. */
  feePct: number;
}

export interface PerpPositionState {
  /** The position account (Jupiter: the position PDA). */
  address: string;
  side: PerpSide;
  sizeUsd: number;
  /** Collateral after fees paid, and before borrow owed. */
  collateralUsd: number;
  entryPrice: number;
  liquidationPrice: number;
  /** Borrow accrued and not yet paid (it is settled at close), USD. */
  borrowOwedUsd: number;
  /** The position's P&L at the mark, after the close fee and the borrow owed, USD. */
  unrealizedPnlUsd: number;
  /** The stop-loss order resting on the venue, if any. */
  stop: { price: number; id: string } | null;
  openedAt: number | null;
}

/** A position that closed without the agent: its stop fired, it was liquidated, or it was closed elsewhere. */
export interface PerpClosedPosition {
  address: string;
  side: PerpSide;
  reason: "stop_out" | "liquidated" | "closed_elsewhere";
  exitPrice: number | null;
  /** Realised P&L after fees and borrow, USD; null when the venue does not report it. */
  pnlUsd: number | null;
  closedAt: number;
}

export interface PerpBalances {
  /** USDC and native SOL in the wallet, whole tokens. */
  usdc: number;
  sol: number;
}

export interface PerpOpenRequest {
  market: string;
  side: PerpSide;
  /** USDC paid in; the venue swaps a long's to SOL. */
  collateralUsd: number;
  leverage: number;
  /** The stop-loss trigger, placed with the open (in the same transaction on Jupiter). */
  stopPrice: number;
  maxSlippageBps: number;
}

export interface PerpOpenQuote {
  side: PerpSide;
  entryPrice: number;
  liquidationPrice: number;
  sizeUsd: number;
  /** Collateral after the open's fees and a long's swap. */
  collateralUsd: number;
  /** The open's fee plus price impact, USD (a long's swap shows in collateralUsd). */
  feesUsd: number;
  impactBps: number;
  borrowPctPerHour: number;
}

export type PerpTxStatus = "simulated" | "submitted" | "failed";

export interface PerpTxResult {
  status: PerpTxStatus;
  /** Every transaction signature sent or simulated, in order. */
  signatures: string[];
  /** The transaction reached confirmed (submitted only). */
  settled: boolean;
  note: string | null;
  /** OPEN: the position account. */
  position?: string;
}

export type PerpSignatureStatus = "pending" | "confirmed" | "failed" | "unknown";

export interface PerpVenue {
  readonly kind: "jupiter" | "mock";
  market(market: string): Promise<PerpMarketState>;
  /** The owner's open positions in this market (the agent holds at most one; two is an anomaly it closes). */
  positions(owner: string, market: string): Promise<PerpPositionState[]>;
  balances(owner: string): Promise<PerpBalances>;
  quoteOpen(owner: string, req: PerpOpenRequest): Promise<PerpOpenQuote>;
  /** Open with the stop attached. Checks the built transaction against the quote before signing. */
  open(signer: PerpSigner, req: PerpOpenRequest, quote: PerpOpenQuote): Promise<PerpTxResult>;
  /** Place (or replace) the stop on an open position. */
  setStop(signer: PerpSigner, position: PerpPositionState, stopPrice: number): Promise<PerpTxResult>;
  /** Close the whole position, back to USDC. */
  close(signer: PerpSigner, position: PerpPositionState, maxSlippageBps: number): Promise<PerpTxResult>;
  /** Positions that closed without the agent since `since` (ms), newest last; empty when unknown. */
  closedSince(owner: string, market: string, since: number): Promise<PerpClosedPosition[]>;
  signatureStatus(signature: string): Promise<PerpSignatureStatus>;
  /**
   * Set once the venue refused this machine on location (HTTP 451, or a 403 naming a region): the
   * agent stands down and never routes around it. null while nothing has been refused.
   */
  refusedReason(): string | null;
  /** The address whose positions and balances are read for `owner`: another funded one in a dry run. */
  readsAs(owner: string): string;
}

/**
 * Jupiter's liquidation price (docs.jup.ag liquidation page): the price at which collateral less
 * the close fee, the borrow owed and the 0.2% maintenance margin (size ÷ 500) is gone. Checked
 * against Sohil's panel (10 USDC, 10x long: $53.77 at $59.56) and the spike's 2x quotes, within 2¢.
 */
export function jupiterLiquidationPrice(side: PerpSide, entry: number, sizeUsd: number, collateralUsd: number, borrowOwedUsd: number, feePct = PERP_FEE_PCT): number {
  const room = collateralUsd - (sizeUsd * feePct) / 100 - borrowOwedUsd - sizeUsd / 500;
  const move = (room * entry) / sizeUsd;
  return side === "long" ? entry - move : entry + move;
}

interface MockPosition {
  owner: string;
  market: string;
  address: string;
  side: PerpSide;
  sizeUsd: number;
  collateralUsd: number;
  entryPrice: number;
  borrowOwedUsd: number;
  stop: { price: number; id: string } | null;
  openedAt: number;
  lastAccrual: number;
}

/**
 * An in-memory market. The price moves only when told (setPrice) or along `pricePath`; each read
 * accrues borrow, fires a stop whose price was crossed (at the stop, less the stop slip) and
 * liquidates a position whose liquidation price was crossed. Every action settles at once. No
 * chain and no keys: positions are sample data.
 */
export class MockPerpVenue implements PerpVenue {
  readonly kind = "mock" as const;
  private price: number | null = null;
  private wallets = new Map<string, PerpBalances>();
  private open_: MockPosition[] = [];
  private closed: (PerpClosedPosition & { owner: string; market: string })[] = [];
  private seq = 0;
  /** Each next action fails instead of running (tests). */
  failNext: ("open" | "close" | "setStop")[] = [];
  /** The next open lands without its stop (tests: the missing-stop path). */
  dropNextStop = false;
  /** Set to act as a venue that refused this machine on location (tests). */
  refused: string | null = null;

  refusedReason(): string | null {
    return this.refused;
  }

  readsAs(owner: string): string {
    return owner;
  }

  constructor(
    private readonly opts: {
      price?: number;
      pricePath?: (now: number) => number;
      borrowPctPerHour?: { long: number; short: number };
      defaultBalances?: PerpBalances;
      /** Extra slippage when a stop fires, fraction (the research's 0.05%). */
      stopSlip?: number;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  setPrice(price: number): void {
    this.price = price;
    this.settle();
  }

  fund(owner: string, b: PerpBalances): void {
    this.wallets.set(owner, { ...b });
  }

  private mark(): number {
    return this.price ?? this.opts.pricePath?.(this.now()) ?? this.opts.price ?? 60;
  }

  private rates(): { long: number; short: number } {
    return this.opts.borrowPctPerHour ?? { long: 0.0014, short: 0.0005 };
  }

  private wallet(owner: string): PerpBalances {
    let w = this.wallets.get(owner);
    if (!w) {
      w = { ...(this.opts.defaultBalances ?? { usdc: 0, sol: 0 }) };
      this.wallets.set(owner, w);
    }
    return w;
  }

  private sig(): string {
    this.seq++;
    return `mock-sig-${this.seq}`;
  }

  private liq(p: MockPosition): number {
    return jupiterLiquidationPrice(p.side, p.entryPrice, p.sizeUsd, p.collateralUsd, p.borrowOwedUsd);
  }

  /** Accrue borrow, then fire stops and liquidations the mark has crossed. */
  private settle(): void {
    const now = this.now();
    const P = this.mark();
    for (const p of [...this.open_]) {
      const rate = this.rates()[p.side];
      p.borrowOwedUsd += (p.sizeUsd * rate * Math.max(0, now - p.lastAccrual)) / 100 / 3_600_000;
      p.lastAccrual = now;
      const liq = this.liq(p);
      if (p.side === "long" ? P <= liq : P >= liq) {
        this.finish(p, "liquidated", P, -p.collateralUsd);
        continue;
      }
      if (p.stop && (p.side === "long" ? P <= p.stop.price : P >= p.stop.price)) {
        const slip = this.opts.stopSlip ?? 0.0005;
        const fill = p.side === "long" ? Math.min(P, p.stop.price) * (1 - slip) : Math.max(P, p.stop.price) * (1 + slip);
        const pnl = this.pnlAt(p, fill);
        this.wallet(p.owner).usdc += Math.max(0, p.collateralUsd + pnl);
        this.finish(p, "stop_out", fill, pnl);
      }
    }
  }

  private pnlAt(p: MockPosition, price: number): number {
    const gross = ((p.side === "long" ? price - p.entryPrice : p.entryPrice - price) / p.entryPrice) * p.sizeUsd;
    const swap = p.side === "long" ? (p.collateralUsd * PERP_LONG_SWAP_PCT) / 100 : 0;
    return gross - (p.sizeUsd * PERP_FEE_PCT) / 100 - p.borrowOwedUsd - swap;
  }

  private finish(p: MockPosition, reason: PerpClosedPosition["reason"], exitPrice: number, pnlUsd: number): void {
    this.open_ = this.open_.filter((x) => x !== p);
    this.closed.push({ owner: p.owner, market: p.market, address: p.address, side: p.side, reason, exitPrice, pnlUsd, closedAt: this.now() });
  }

  private view(p: MockPosition): PerpPositionState {
    return {
      address: p.address,
      side: p.side,
      sizeUsd: p.sizeUsd,
      collateralUsd: p.collateralUsd,
      entryPrice: p.entryPrice,
      liquidationPrice: this.liq(p),
      borrowOwedUsd: p.borrowOwedUsd,
      unrealizedPnlUsd: this.pnlAt(p, this.mark()),
      stop: p.stop ? { ...p.stop } : null,
      openedAt: p.openedAt,
    };
  }

  async market(market: string): Promise<PerpMarketState> {
    this.settle();
    return { market, price: this.mark(), borrowPctPerHour: this.rates(), feePct: PERP_FEE_PCT };
  }

  async positions(owner: string, market: string): Promise<PerpPositionState[]> {
    this.settle();
    return this.open_.filter((p) => p.owner === owner && p.market === market).map((p) => this.view(p));
  }

  async balances(owner: string): Promise<PerpBalances> {
    this.settle();
    return { ...this.wallet(owner) };
  }

  async quoteOpen(_owner: string, req: PerpOpenRequest): Promise<PerpOpenQuote> {
    const P = this.mark();
    const impact = PERP_IMPACT_BPS;
    const entry = req.side === "long" ? P * (1 + impact / 10_000) : P * (1 - impact / 10_000);
    const swap = req.side === "long" ? (req.collateralUsd * PERP_LONG_SWAP_PCT) / 100 : 0;
    const sizeUsd = req.collateralUsd * req.leverage;
    const feesUsd = (sizeUsd * (PERP_FEE_PCT + impact / 100)) / 100;
    const collateralUsd = req.collateralUsd - feesUsd - swap;
    return {
      side: req.side,
      entryPrice: entry,
      liquidationPrice: jupiterLiquidationPrice(req.side, entry, sizeUsd, collateralUsd, 0),
      sizeUsd,
      collateralUsd,
      feesUsd,
      impactBps: impact,
      borrowPctPerHour: this.rates()[req.side],
    };
  }

  async open(signer: PerpSigner, req: PerpOpenRequest, quote: PerpOpenQuote): Promise<PerpTxResult> {
    if (this.failNext[0] === "open") {
      this.failNext.shift();
      return { status: "failed", signatures: [], settled: false, note: "mock: open failed" };
    }
    const w = this.wallet(signer.publicKey);
    if (w.usdc + 1e-9 < req.collateralUsd) return { status: "failed", signatures: [], settled: false, note: "mock: not enough USDC" };
    if (this.open_.some((p) => p.owner === signer.publicKey && p.market === req.market && p.side === req.side)) {
      return { status: "failed", signatures: [], settled: false, note: "mock: a position on this side is already open" };
    }
    w.usdc -= req.collateralUsd;
    w.sol -= 0.0001; // fees; the account rent comes back on close
    const address = `mock-position-${this.seq + 1}`;
    const stop = this.dropNextStop ? null : { price: req.stopPrice, id: `mock-stop-${this.seq + 1}` };
    this.dropNextStop = false;
    const now = this.now();
    this.open_.push({
      owner: signer.publicKey,
      market: req.market,
      address,
      side: req.side,
      sizeUsd: quote.sizeUsd,
      collateralUsd: quote.collateralUsd,
      entryPrice: quote.entryPrice,
      borrowOwedUsd: 0,
      stop,
      openedAt: now,
      lastAccrual: now,
    });
    return { status: "submitted", signatures: [this.sig()], settled: true, note: null, position: address };
  }

  async setStop(signer: PerpSigner, position: PerpPositionState, stopPrice: number): Promise<PerpTxResult> {
    if (this.failNext[0] === "setStop") {
      this.failNext.shift();
      return { status: "failed", signatures: [], settled: false, note: "mock: set-stop failed" };
    }
    const p = this.open_.find((x) => x.owner === signer.publicKey && x.address === position.address);
    if (!p) return { status: "failed", signatures: [], settled: false, note: "mock: no such position" };
    p.stop = { price: stopPrice, id: `mock-stop-${this.seq + 1}` };
    return { status: "submitted", signatures: [this.sig()], settled: true, note: null };
  }

  async close(signer: PerpSigner, position: PerpPositionState): Promise<PerpTxResult> {
    if (this.failNext[0] === "close") {
      this.failNext.shift();
      return { status: "failed", signatures: [], settled: false, note: "mock: close failed" };
    }
    this.settle();
    const p = this.open_.find((x) => x.owner === signer.publicKey && x.address === position.address);
    if (!p) return { status: "failed", signatures: [], settled: false, note: "mock: no such position" };
    const pnl = this.pnlAt(p, this.mark());
    this.wallet(signer.publicKey).usdc += Math.max(0, p.collateralUsd + pnl);
    this.open_ = this.open_.filter((x) => x !== p);
    return { status: "submitted", signatures: [this.sig()], settled: true, note: null };
  }

  async closedSince(owner: string, market: string, since: number): Promise<PerpClosedPosition[]> {
    this.settle();
    return this.closed.filter((c) => c.owner === owner && c.market === market && c.closedAt >= since).map(({ owner: _o, market: _m, ...c }) => c);
  }

  async signatureStatus(): Promise<PerpSignatureStatus> {
    return "confirmed";
  }
}
