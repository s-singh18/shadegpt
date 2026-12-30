// Which shade_pool this deployment trades, read by the browser (client/shadePool.ts) and by the server,
// which copies fresh prices into it (server/perpPrices.ts).
import { WSOL_MINT, solanaAssets } from "@shade/shared";
import { ARCIUM_DEVNET_CLUSTER_OFFSET, type ShadePoolConfig, defaultShadePoolProgramId } from "@shade/shared/shadePool";
import { resolveSolanaCluster } from "./solanaEndpoint";

const cluster = resolveSolanaCluster(process.env.NEXT_PUBLIC_SOLANA_CLUSTER);
const programId = process.env.NEXT_PUBLIC_SHADE_POOL_PROGRAM_ID || defaultShadePoolProgramId(cluster);
const quoteMint = process.env.NEXT_PUBLIC_SHADE_POOL_QUOTE_MINT || solanaAssets(cluster, process.env.NEXT_PUBLIC_SOLANA_USDC_MINT || null).USDC.mint;

/** The pool this deployment trades: wrapped SOL / USDC. null where shade_pool isn't deployed (mainnet). */
export const SHADE_POOL: ShadePoolConfig | null =
  programId && quoteMint && cluster !== "mainnet-beta"
    ? {
        programId,
        clusterOffset: Number(process.env.NEXT_PUBLIC_ARCIUM_CLUSTER_OFFSET ?? (cluster === "devnet" ? ARCIUM_DEVNET_CLUSTER_OFFSET : 0)),
        baseMint: process.env.NEXT_PUBLIC_SHADE_POOL_BASE_MINT || WSOL_MINT,
        quoteMint,
      }
    : null;
