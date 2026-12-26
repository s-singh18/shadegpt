// Numbers the pool pages show, all from public chain data plus, for "your position", the opening
// decrypted in this tab. Share value is an index: 1.0000 when the pool's liquidity was first seeded (one share
// per quote unit), rising as the fee accrues and moving with SOL's price and traders' results.
import { navApr, reserveValue, valueOfShares } from "@shade/shared/shadePool";
import type { PoolSnapshot } from "@/lib/client/shadePool";

export interface PoolStats {
  price: number;
  reserveUsd: number;
  custodyUsd: number;
  /** Pool liquidity value per share, quote units: 1.0 at launch. null before any shares exist. */
  shareValue: number | null;
  apr7d: number | null;
  apr24h: number | null;
}

export function poolStats(pool: PoolSnapshot): PoolStats {
  const s = pool.state;
  const price = pool.pyth ? Number(pool.pyth.price) / 1e6 : s ? Number(s.price) / 1e6 : 0;
  const sol = (n: bigint) => (Number(n) / 1e9) * price;
  const usdc = (n: bigint) => Number(n) / 1e6;
  return {
    price,
    reserveUsd: sol(pool.reserves.base) + usdc(pool.reserves.quote),
    custodyUsd: sol(pool.custody.base) + usdc(pool.custody.quote),
    shareValue: s && s.shareValueE9 > 0n ? Number(s.shareValueE9) / 1e9 : null,
    apr7d: s ? navApr(s.nav) : null,
    apr24h: s ? navApr(s.nav, 86_400n) : null,
  };
}

/** Your pool shares' value (USDC, at the pool's stored price, as the program values them) and pool share. */
export function positionValue(pool: PoolSnapshot, shares: bigint): { usd: number; pct: number } {
  const s = pool.state;
  if (!s || s.totalShares === 0n) return { usd: 0, pct: 0 };
  const rv = reserveValue(pool.reserves.base, pool.reserves.quote, s.price, s.baseScale);
  return {
    usd: Number(valueOfShares(shares, s.totalShares, rv)) / 1e6,
    pct: Math.min(100, (Number(shares) / Number(s.totalShares)) * 100),
  };
}

export const fmtPct = (x: number | null, digits = 2) => (x === null || !Number.isFinite(x) ? "—" : `${(x * 100).toFixed(digits)}%`);
