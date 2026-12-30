// The perps pool's own copy of the three prices. A perps order needs all of them fresh in the pool, and
// has no room to copy them in itself (Solana takes 1,232 bytes a transaction), so this server does it right
// after posting them (pythPost.ts). Anyone may send these instructions; the program checks each price is
// Pyth's and newer than the one it has.
import { decodePool, perpBookAddress, poolAddress, pythPushAccount, refreshPriceIx, type ShadePoolConfig } from "@shade/shared/shadePool";
import { type PerpBookState, decodePerpBook, refreshPerpPriceIx } from "@shade/shared/shadePerps";
import type { PoolState } from "@shade/shared/shadePool";
import {
  type Instruction,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";

export interface PoolPrices {
  /** The oldest publish time among the prices the pool holds, or null when it can't be read. */
  publishTime(): Promise<number | null>;
  /** Copy every market's posted price into the pool, and wait until it is confirmed. */
  refresh(payerSecret: Uint8Array): Promise<void>;
}

/** The publish time of the oldest price a perps order would be checked against. */
export const oldestPrice = (pool: Pick<PoolState, "pricePublishTime">, book: Pick<PerpBookState, "prices">): number =>
  Number([pool.pricePublishTime, ...book.prices.slice(1).map((p) => p.publishTime)].reduce((a, b) => (b < a ? b : a)));

export async function perpRefreshIxs(programId: string, pool: string, state: Pick<PoolState, "reserveBase" | "reserveQuote" | "expectedFeedId">, book: Pick<PerpBookState, "feedIds">): Promise<Instruction[]> {
  const { reserveBase, reserveQuote } = state;
  return [
    refreshPriceIx({ programId, pool, priceUpdate: await pythPushAccount(state.expectedFeedId), reserveBase, reserveQuote }),
    ...(await Promise.all([1, 2].map(async (market) => refreshPerpPriceIx({ programId, pool, market, priceUpdate: await pythPushAccount(book.feedIds[market]!) })))),
  ];
}

export function rpcPoolPrices(cfg: ShadePoolConfig, rpcUrl: string): PoolPrices {
  const rpc = createSolanaRpc(rpcUrl);
  const read = async () => {
    const pool = await poolAddress(cfg.programId, cfg.baseMint, cfg.quoteMint);
    const { value } = await rpc.getMultipleAccounts([pool, await perpBookAddress(cfg.programId, pool)], { encoding: "base64", commitment: "confirmed" }).send();
    const [state, book] = value.map((v) => v && Buffer.from(v.data[0], "base64"));
    return state && book ? { pool, state: decodePool(state), book: decodePerpBook(book) } : null;
  };
  return {
    async publishTime() {
      const at = await read().catch(() => null);
      return at && oldestPrice(at.state, at.book);
    },
    async refresh(payerSecret) {
      const at = await read();
      if (!at) throw new Error("the pool has no perps");
      const signer = await createKeyPairSignerFromBytes(payerSecret);
      const ixs = await perpRefreshIxs(cfg.programId, at.pool, at.state, at.book);
      const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
      const tx = await signTransactionMessageWithSigners(
        pipe(
          createTransactionMessage({ version: 0 }),
          (m) => setTransactionMessageFeePayerSigner(signer, m),
          (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
          (m) => appendTransactionMessageInstructions(ixs, m),
        ),
      );
      const signature = getSignatureFromTransaction(tx);
      await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
      for (let i = 0; i < 40; i++) {
        const { value } = await rpc.getSignatureStatuses([signature]).send();
        if (value[0]?.err) throw new Error("the refresh failed on chain");
        if (value[0]?.confirmationStatus === "confirmed" || value[0]?.confirmationStatus === "finalized") return;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error("the refresh wasn't confirmed");
    },
  };
}
