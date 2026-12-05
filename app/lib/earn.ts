// Preview data for the Earn tab: private lending and borrowing pools.
// Static sample markets: nothing here is live yet, and the UI labels it that way.
// The APYs are not hard-coded. They come from each pool's rate model at its current utilization,
// so supply, borrow and loop numbers always agree. When pools go live, MARKETS moves behind an API
// (pool totals are public; each user's position stays sealed to the enclave) with the same shapes.
import type { Asset } from "@shade/shared";

/** Kinked utilization curve, as used by most money markets. All rates are fractions (0.05 = 5%). */
export interface RateModel {
  /** Borrow rate at 0% utilization. */
  base: number;
  /** Rate added between 0% and the kink. */
  slope1: number;
  /** Rate added between the kink and 100% (steep, to pull utilization back down). */
  slope2: number;
  /** Target utilization where the curve bends. */
  kink: number;
  /** Share of borrow interest kept by the protocol. */
  reserveFactor: number;
}

export function borrowApy(m: RateModel, util: number): number {
  const u = Math.min(1, Math.max(0, util));
  if (u <= m.kink) return m.base + (m.slope1 * u) / m.kink;
  return m.base + m.slope1 + (m.slope2 * (u - m.kink)) / (1 - m.kink);
}

export function supplyApy(m: RateModel, util: number): number {
  const u = Math.min(1, Math.max(0, util));
  return borrowApy(m, u) * u * (1 - m.reserveFactor);
}

/** Leverage reached by looping collateral at the given LTV forever: 1 / (1 − LTV). */
export const maxMultiplier = (ltv: number) => 1 / (1 - ltv);

/** Net APY on equity of a loop: earn on mult× collateral, pay on (mult − 1)× debt. */
export const loopNetApy = (collateralApy: number, debtBorrowApy: number, mult: number) => mult * collateralApy - (mult - 1) * debtBorrowApy;

export type EarnStatus = "preview" | "planned";

export interface LendingMarket {
  asset: Asset;
  label: string;
  totalSuppliedUsd: number;
  totalBorrowedUsd: number;
  /** Max loan-to-value when this asset is collateral. */
  maxLtv: number;
  /** Collateral value / debt below which a position is liquidated. */
  liquidationThreshold: number;
  rateModel: RateModel;
  status: EarnStatus;
}

export const MARKETS: LendingMarket[] = [
  {
    asset: "USDC",
    label: "USD Coin",
    totalSuppliedUsd: 4_200_000,
    totalBorrowedUsd: 3_400_000,
    maxLtv: 0.85,
    liquidationThreshold: 0.9,
    rateModel: { base: 0, slope1: 0.06, slope2: 0.6, kink: 0.9, reserveFactor: 0.1 },
    status: "preview",
  },
  {
    asset: "NEAR",
    label: "NEAR",
    totalSuppliedUsd: 2_800_000,
    totalBorrowedUsd: 1_300_000,
    maxLtv: 0.7,
    liquidationThreshold: 0.78,
    rateModel: { base: 0.005, slope1: 0.07, slope2: 1.5, kink: 0.8, reserveFactor: 0.15 },
    status: "preview",
  },
];

export const utilization = (m: LendingMarket) => (m.totalSuppliedUsd > 0 ? m.totalBorrowedUsd / m.totalSuppliedUsd : 0);
export const marketSupplyApy = (m: LendingMarket) => supplyApy(m.rateModel, utilization(m));
export const marketBorrowApy = (m: LendingMarket) => borrowApy(m.rateModel, utilization(m));
export const marketBySymbol = (a: Asset) => MARKETS.find((m) => m.asset === a)!;

/** Borrow `debt` against `collateral`. Max LTV is the collateral's. */
export interface LoanPair {
  collateral: Asset;
  debt: Asset;
}
export const LOANS: LoanPair[] = [
  { collateral: "NEAR", debt: "USDC" },
  { collateral: "USDC", debt: "NEAR" },
];

export interface LoopListing {
  id: string;
  /** Collateral symbol; may be an asset that isn't in the V1 universe yet (e.g. liquid-staked NEAR). */
  collateral: string;
  debt: Asset;
  note: string;
  /** Yield the collateral earns on its own (staking), on top of its supply APY. */
  collateralNativeApy: number;
  /** Supply APY of the collateral in its pool. */
  collateralSupplyApy: number;
  maxLtv: number;
  status: EarnStatus;
}

export const LOOPS: LoopListing[] = [
  {
    id: "stnear-near",
    collateral: "stNEAR",
    debt: "NEAR",
    note: "Staking loop · correlated pair",
    collateralNativeApy: 0.07,
    collateralSupplyApy: 0,
    maxLtv: 0.8,
    status: "planned",
  },
  {
    id: "near-usdc",
    collateral: "NEAR",
    debt: "USDC",
    note: "Leveraged long NEAR · price exposure",
    collateralNativeApy: 0,
    collateralSupplyApy: marketSupplyApy(marketBySymbol("NEAR")),
    maxLtv: marketBySymbol("NEAR").maxLtv,
    status: "planned",
  },
];

export const loopMaxMult = (l: LoopListing) => maxMultiplier(l.maxLtv);
export const loopMaxNetApy = (l: LoopListing) =>
  loopNetApy(l.collateralNativeApy + l.collateralSupplyApy, marketBorrowApy(marketBySymbol(l.debt)), loopMaxMult(l));

export interface BoostedListing {
  id: string;
  name: string;
  asset: Asset;
  side: "earn" | "borrow";
  /** Agent from the marketplace catalog that runs the route. */
  agentId: string;
  /** Base rate the route starts from (the pool's own APY). */
  baseApy: number;
  /** Extra on top, e.g. "+1.1% agent routing" or "3x Shade points". */
  boost: string;
  status: EarnStatus;
}

export const BOOSTED: BoostedListing[] = [
  {
    id: "usdc-rotator",
    name: "USDC Auto-Rebalance",
    asset: "USDC",
    side: "earn",
    agentId: "yield-rotator",
    baseApy: marketSupplyApy(marketBySymbol("USDC")),
    boost: "+1.1% agent routing",
    status: "planned",
  },
  {
    id: "near-rotator",
    name: "NEAR Stake + Lend",
    asset: "NEAR",
    side: "earn",
    agentId: "yield-rotator",
    baseApy: marketSupplyApy(marketBySymbol("NEAR")),
    boost: "3x Shade points",
    status: "planned",
  },
  {
    id: "usdc-guarded-loan",
    name: "Guarded USDC Loan",
    asset: "USDC",
    side: "borrow",
    agentId: "risk-guardian",
    baseApy: marketBorrowApy(marketBySymbol("USDC")),
    boost: "Auto-deleverage",
    status: "planned",
  },
];

/** Assets that join once pools take cross-chain deposits. */
export const UPCOMING_ASSETS: Asset[] = ["ETH", "SOL"];

export function poolTotals(markets: LendingMarket[] = MARKETS) {
  const supplied = markets.reduce((s, m) => s + m.totalSuppliedUsd, 0);
  const borrowed = markets.reduce((s, m) => s + m.totalBorrowedUsd, 0);
  return { supplied, borrowed, available: supplied - borrowed };
}
