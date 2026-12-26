// The private pools the app lists on /pool, one row each. Today a single SOL/USDC pool on devnet
// (shade_pool, the program SHADE_POOL points at); another pair is another entry. Ledgers are per
// pool, so a second pair needs a shared per-mint custody first (ROADMAP: multi-pool).
import type { ShadePoolConfig } from "@shade/shared/shadePool";
import { SHADE_POOL } from "./shadePool";

export interface ListedPool {
  /** The URL segment: /pool/[pair]. */
  pair: string;
  base: "SOL";
  quote: "USDC";
  cfg: ShadePoolConfig;
}

export const SHADE_POOLS: ListedPool[] = SHADE_POOL ? [{ pair: "sol-usdc", base: "SOL", quote: "USDC", cfg: SHADE_POOL }] : [];

export const findPool = (pair: string): ListedPool | null => SHADE_POOLS.find((p) => p.pair === pair) ?? null;
