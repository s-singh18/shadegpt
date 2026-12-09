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

// ---- NEAR testnet registry -----------------------------------------------------------------
// NEAR Intents is not deployed on testnet (intents.testnet is an empty account), so testnet
// trading goes direct to Rhea Finance's testnet exchange (ref-finance-101.testnet) instead of
// through 1Click. These are NEP-141 token contract ids, NOT intents multi-token asset ids, and
// the decimals differ from mainnet: testnet USDC is 24 decimals, mainnet USDC is 6.

/** The only assets with usable testnet liquidity. ETH/SOL have no testnet pools. */
export const TESTNET_ASSETS = ["USDC", "NEAR"] as const;
export type TestnetAsset = (typeof TESTNET_ASSETS)[number];

export interface TestnetToken {
  /** NEP-141 contract account id. */
  tokenId: string;
  decimals: number;
}

export const TESTNET_TOKENS: Record<TestnetAsset, TestnetToken> = {
  // NEAR trades as wNEAR; the executor wraps native NEAR first.
  NEAR: { tokenId: "wrap.testnet", decimals: 24 },
  USDC: { tokenId: "usdc.itachicara.testnet", decimals: 24 },
};

/**
 * Native NEAR the agent always leaves unwrapped on its trading account, for gas. The agent
 * subtracts it from the NEAR balance it reports, so the model can never propose spending it; the
 * browser shows the full on-chain balance and names this as the part held back. Both sides read
 * it here so the two can never drift apart.
 */
export const TESTNET_GAS_RESERVE_NEAR = 0.5;

/**
 * Native NEAR left on the trading account when the agent sweeps it back to the owner. It keeps the
 * account alive — its id is derived from the enclave key, the user funds it again, and deleting it
 * would drop the recovery key the whole custody story rests on — and pays the gas for the sweep's
 * own function calls. Matches the activation transfer, so what it takes to start is what is left
 * at the end.
 */
export const WITHDRAW_NEAR_FLOOR = 0.05;

/** Rhea testnet V1 AMM pool holding usdc.itachicara.testnet / wrap.testnet. */
export const TESTNET_REF_POOL_ID = 1103;

/** The swap message Rhea's V1 AMM expects inside ft_transfer_call. Used by the agent and the browser. */
export function buildSwapMsg(args: { poolId: number; tokenIn: string; tokenOut: string; amountIn: string; minAmountOut: string }): string {
  return JSON.stringify({
    force: 0,
    actions: [
      {
        pool_id: args.poolId,
        token_in: args.tokenIn,
        token_out: args.tokenOut,
        // amount_in is required. Rhea's SDK always emits it, and omitting it makes the
        // contract treat the transfer as a deposit and refund it — a silent no-op that looks
        // like a successful trade.
        amount_in: args.amountIn,
        min_amount_out: args.minAmountOut,
      },
    ],
  });
}

export function isTestnetAsset(a: Asset): a is TestnetAsset {
  return (TESTNET_ASSETS as readonly Asset[]).includes(a);
}

/** Every contract the agent needs a scoped access key for, in a stable order. */
export function testnetReceivers(refContract: string): string[] {
  return [TESTNET_TOKENS.NEAR.tokenId, TESTNET_TOKENS.USDC.tokenId, refContract];
}

// Decimals-aware unit conversion. The mainnet helpers above read ASSET_INFO, which carries the
// wrong decimals for testnet USDC, so testnet code must pass decimals explicitly.

/** Human units → smallest units, as a decimal string. */
export function toUnits(amount: number, decimals: number): string {
  if (!Number.isFinite(amount) || amount < 0) throw new Error("amount must be a non-negative number");
  const [whole = "0", frac = ""] = amount.toFixed(Math.min(decimals, 15)).split(".");
  const padded = (frac + "0".repeat(decimals)).slice(0, decimals);
  const s = (whole + padded).replace(/^0+(?=\d)/, "");
  return s === "" ? "0" : s;
}

/** Smallest units (decimal string) → human units. */
export function fromUnits(base: string, decimals: number): number {
  if (!/^\d+$/.test(base)) throw new Error("base units must be a non-negative integer string");
  const padded = base.padStart(decimals + 1, "0");
  return Number(`${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`);
}
