// V1 asset universe. Every balance, quote and trade is in one of these four.
// assetId is the NEAR Intents (intents.near multi-token) id that the 1Click API uses.
// Confirm the ids against GET https://1click.chaindefuser.com/v0/tokens before going live.
import { z } from "zod";

export const ASSETS = ["USDC", "NEAR", "ETH", "SOL"] as const;
export const Asset = z.enum(ASSETS);
export type Asset = z.infer<typeof Asset>;

export interface AssetInfo {
  symbol: Asset;
  /** intents.near token id, as used by the 1Click API (originAsset / destinationAsset). */
  assetId: string;
  decimals: number;
  /** Chain the asset natively lives on (where an external deposit comes from). */
  chain: "near" | "eth" | "sol";
  label: string;
}

export const ASSET_INFO: Record<Asset, AssetInfo> = {
  USDC: {
    symbol: "USDC",
    assetId: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1",
    decimals: 6,
    chain: "near",
    label: "USD Coin",
  },
  NEAR: { symbol: "NEAR", assetId: "nep141:wrap.near", decimals: 24, chain: "near", label: "NEAR" },
  ETH: { symbol: "ETH", assetId: "nep141:eth.omft.near", decimals: 18, chain: "eth", label: "Ether" },
  SOL: { symbol: "SOL", assetId: "nep141:sol.omft.near", decimals: 9, chain: "sol", label: "Solana" },
};

export type Amounts = Record<Asset, number>;

export function zeroAmounts(): Amounts {
  return { USDC: 0, NEAR: 0, ETH: 0, SOL: 0 };
}

/** Human units → smallest units, as a decimal string (no float drift past 15 significant digits). */
export function toBaseUnits(asset: Asset, amount: number): string {
  if (!Number.isFinite(amount) || amount < 0) throw new Error("amount must be a non-negative number");
  const { decimals } = ASSET_INFO[asset];
  const [whole = "0", frac = ""] = amount.toFixed(Math.min(decimals, 15)).split(".");
  const padded = (frac + "0".repeat(decimals)).slice(0, decimals);
  const s = (whole + padded).replace(/^0+(?=\d)/, "");
  return s === "" ? "0" : s;
}

/** Smallest units (decimal string) → human units. */
export function fromBaseUnits(asset: Asset, base: string): number {
  if (!/^\d+$/.test(base)) throw new Error("base units must be a non-negative integer string");
  const { decimals } = ASSET_INFO[asset];
  const padded = base.padStart(decimals + 1, "0");
  return Number(`${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`);
}

export function assetByAssetId(assetId: string): Asset | undefined {
  return ASSETS.find((a) => ASSET_INFO[a].assetId === assetId);
}

export function portfolioValueUsd(balances: Amounts, prices: Amounts): number {
  return ASSETS.reduce((sum, a) => sum + balances[a] * prices[a], 0);
}
