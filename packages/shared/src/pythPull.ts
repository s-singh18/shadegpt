// Pyth pull-oracle reads for the shade_pool program (solana/pool): the TypeScript half of the
// program's price seam. `read_pyth_pull` / `decode_price_update` / `price_is_fresh` in
// solana/pool/programs/shade_pool/src/lib.rs make the same checks with the same arithmetic. The
// keeper uses this to choose an update account that `refresh_price` will accept before it pays to
// send one. test/pythPull.test.ts decodes the same golden bytes as the Rust tests and asserts the
// same numbers, so the two can't drift apart unnoticed.
//
// Pure: no RPC. The adapter that reads accounts is agent/src/adapters/priceSource.ts.
import { hexToBytes } from "@noble/hashes/utils.js";

/** Pyth's Solana receiver program: the same id on devnet and mainnet. Owns every `PriceUpdateV2`. */
export const PYTH_RECEIVER_ID = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";

/** The pool's `price_source` byte (`PRICE_SOURCE_*` in the program). `stub` is localnet-only. */
export const POOL_PRICE_SOURCE = { stub: 0, pythPull: 1, curve: 2 } as const;

/** Byte offsets in a `PriceUpdateV2` account. The layout is documented next to the Rust decoder. */
export const PRICE_UPDATE_V2 = {
  /** Anchor's account discriminator: the receiver owns other account types too. */
  DISCRIMINATOR: [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd],
  MIN_LEN: 133,
  VERIFICATION_LEVEL: 40,
  FULL: 1,
  FEED_ID: 41,
  PRICE: 73,
  CONF: 81,
  EXPONENT: 89,
  PUBLISH_TIME: 93,
  POSTED_SLOT: 125,
} as const;

const BPS = 10_000n;
const U64_MAX = (1n << 64n) - 1n;

/** One oracle read in the pool's units, as the program's `OraclePrice`. */
export interface OraclePrice {
  /** Quote base units per whole base token: the unit `Pool.price` is stored in. */
  price: bigint;
  /** The confidence interval in bps of the price, rounded up, capped at u16::MAX. */
  confBps: number;
  /** Slot the update was posted in. Informational only: it says nothing about the price's age. */
  postedSlot: bigint;
  /** When Pyth's publishers produced the price (unix seconds). The staleness clock. */
  publishTime: number;
}

/** Named after the program's `PoolError` variant the same input would raise. */
export type PriceUpdateErrorCode = "BadFeed" | "PartialVerification" | "FeedMismatch" | "BadPrice" | "Overflow";

export class PriceUpdateError extends Error {
  constructor(readonly code: PriceUpdateErrorCode) {
    super(`price update refused: ${code}`);
    this.name = "PriceUpdateError";
  }
}

function feedBytes(feedId: string | Uint8Array): Uint8Array {
  return typeof feedId === "string" ? hexToBytes(feedId.replace(/^0x/, "")) : feedId;
}

/**
 * Decode a `PriceUpdateV2` and check it the way `refresh_price` will: full verification, the
 * pinned feed id, and a positive price that fits u64 in the quote mint's units. The owner check
 * (`PYTH_RECEIVER_ID`) needs the account's owner, so it's the caller's job.
 */
export function decodePriceUpdateV2(data: Uint8Array, expectedFeedId: string | Uint8Array, quoteDecimals: number): OraclePrice {
  const L = PRICE_UPDATE_V2;
  if (data.length < L.MIN_LEN) throw new PriceUpdateError("BadFeed");
  if (!L.DISCRIMINATOR.every((b, i) => data[i] === b)) throw new PriceUpdateError("BadFeed");
  if (data[L.VERIFICATION_LEVEL] !== L.FULL) throw new PriceUpdateError("PartialVerification");
  const want = feedBytes(expectedFeedId);
  const got = data.subarray(L.FEED_ID, L.FEED_ID + 32);
  if (want.length !== 32 || !got.every((b, i) => b === want[i])) throw new PriceUpdateError("FeedMismatch");

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const raw = view.getBigInt64(L.PRICE, true);
  if (raw <= 0n) throw new PriceUpdateError("BadPrice");
  const conf = view.getBigUint64(L.CONF, true);
  const expo = view.getInt32(L.EXPONENT, true);

  // Same as the program: a ratio, so computed before unit conversion, rounded up, capped at u16.
  const confBps = Number(min((conf * BPS + raw - 1n) / raw, 65_535n));

  const shift = expo + quoteDecimals;
  const price = shift >= 0 ? raw * 10n ** BigInt(shift) : raw / 10n ** BigInt(-shift);
  if (price > U64_MAX) throw new PriceUpdateError("Overflow");
  if (price === 0n) throw new PriceUpdateError("BadPrice");

  return {
    price,
    confBps,
    postedSlot: view.getBigUint64(L.POSTED_SLOT, true),
    publishTime: Number(view.getBigInt64(L.PUBLISH_TIME, true)),
  };
}

/**
 * The program's `price_is_fresh`: age by Pyth's `publish_time`, never by `posted_slot`. A publish
 * time ahead of the clock counts as age zero.
 */
export function priceIsFresh(nowSecs: number, publishTime: number, maxAgeSecs: number): boolean {
  const age = nowSecs - publishTime;
  return age <= 0 || age <= maxAgeSecs;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
