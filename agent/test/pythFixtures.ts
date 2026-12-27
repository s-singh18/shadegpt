// Fake Pyth push accounts for tests: a PriceUpdateV2 and an RPC reader that serves them.
import { PRICE_UPDATE_V2, PYTH_RECEIVER_ID } from "@shade/shared";
import type { ReadOwnedAccounts } from "../src/adapters/priceSource";

/** A fully verified PriceUpdateV2 for a feed: price × 10^expo, published at publishTime. */
export function update(feedId: string, price: bigint, expo: number, publishTime: number): Uint8Array {
  const L = PRICE_UPDATE_V2;
  const d = new Uint8Array(L.MIN_LEN);
  d.set(L.DISCRIMINATOR, 0);
  d[L.VERIFICATION_LEVEL] = L.FULL;
  d.set(Buffer.from(feedId, "hex"), L.FEED_ID);
  const v = new DataView(d.buffer);
  v.setBigInt64(L.PRICE, price, true);
  v.setBigUint64(L.CONF, price / 1000n, true);
  v.setInt32(L.EXPONENT, expo, true);
  v.setBigInt64(L.PUBLISH_TIME, BigInt(publishTime), true);
  return d;
}

/** Serves the given account data, owned by the Pyth receiver unless `owner` says otherwise. */
export const accounts =
  (byAccount: Record<string, Uint8Array | null>, calls: string[][] = [], owner: string = PYTH_RECEIVER_ID): ReadOwnedAccounts =>
  async (addrs) => {
    calls.push(addrs);
    return addrs.map((a) => (byAccount[a] ? { owner, data: byAccount[a]! } : null));
  };
