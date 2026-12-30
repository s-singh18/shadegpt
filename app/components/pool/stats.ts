// Numbers the pool pages show, all from public chain data plus, for "your position", the opening
// decrypted in this tab. Share value is an index: 1.0000 when the pool's liquidity was first seeded (one share
// per quote unit), rising as the fee accrues and moving with SOL's price and traders' results.
import { type NavPoint, lpValue, navApr, valueOfShares } from "@shade/shared/shadePool";
import { type PoolSnapshot, holdsOf } from "@/lib/client/shadePool";

export interface PoolStats {
  price: number;
  reserveUsd: number;
  /** What the providers' shares are worth together: the reserve less what perp traders are owed. */
  lpUsd: number;
  custodyUsd: number;
  /** Pool liquidity value per share, quote units: 1.0 at launch. null before any shares exist. */
  shareValue: number | null;
  /** Annualised, only once the share-value history covers the full 7 days. */
  apr7d: number | null;
  /**
   * Share value's plain change over the history the pool holds, not annualised. A few days of a SOL
   * move, annualised, reads as a wild APR (−168% on devnet, 2026-12-29), so short histories show this.
   */
  navChange: { pct: number; days: number } | null;
}

const SEVEN_DAYS = 7n * 86_400n;

export function poolStats(pool: PoolSnapshot): PoolStats {
  const s = pool.state;
  const price = pool.pyth ? Number(pool.pyth.price) / 1e6 : s ? Number(s.price) / 1e6 : 0;
  const sol = (n: bigint) => (Number(n) / 1e9) * price;
  const usdc = (n: bigint) => Number(n) / 1e6;
  const at = pool.pyth?.price ?? s?.price ?? 0n;
  return {
    price,
    reserveUsd: sol(pool.reserves.base) + usdc(pool.reserves.quote),
    lpUsd: s ? usdc(lpValue(pool.reserves, at, s.baseScale, holdsOf(pool, at))) : 0,
    custodyUsd: sol(pool.custody.base) + usdc(pool.custody.quote),
    shareValue: s && s.shareValueE9 > 0n ? Number(s.shareValueE9) / 1e9 : null,
    apr7d: s && navSpan(s.nav) >= SEVEN_DAYS ? navApr(s.nav, SEVEN_DAYS) : null,
    navChange: s ? navChange(s.nav) : null,
  };
}

/** Seconds between the oldest and newest share-value points. */
export function navSpan(nav: NavPoint[]): bigint {
  return nav.length < 2 ? 0n : nav[nav.length - 1]!.ts - nav[0]!.ts;
}

/** Share value's change from the oldest point to the newest. null under an hour of history. */
export function navChange(nav: NavPoint[]): { pct: number; days: number } | null {
  const span = navSpan(nav);
  const from = nav[0];
  if (span < 3600n || !from || from.shareValueE9 === 0n) return null;
  const last = nav[nav.length - 1]!;
  return { pct: Number(last.shareValueE9 - from.shareValueE9) / Number(from.shareValueE9), days: Number(span) / 86_400 };
}

/** Your pool shares' value (USDC, at the pool's stored price, as the program values them) and pool share. */
export function positionValue(pool: PoolSnapshot, shares: bigint): { usd: number; pct: number } {
  const s = pool.state;
  if (!s || s.totalShares === 0n) return { usd: 0, pct: 0 };
  const rv = lpValue(pool.reserves, s.price, s.baseScale, holdsOf(pool));
  return {
    usd: Number(valueOfShares(shares, s.totalShares, rv)) / 1e6,
    pct: Math.min(100, (Number(shares) / Number(s.totalShares)) * 100),
  };
}

export const fmtPct = (x: number | null, digits = 2) => (x === null || !Number.isFinite(x) ? "—" : `${(x * 100).toFixed(digits)}%`);
