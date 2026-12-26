// The TypeScript decoder against the same golden bytes the Rust tests use
// (solana/pool/programs/shade_pool/src/lib.rs): the expected numbers below are copied from there,
// so if either decoder changes alone, one of the two suites fails.
import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import { PRICE_UPDATE_V2, PriceUpdateError, decodePriceUpdateV2, priceIsFresh } from "../src/pythPull";

/** Pyth SOL/USD, devnet account HB9yUZ6mchjhWLU7EYxYNPH2Yox4uiJuSYN2KxtZ5i9T, read 2026-12-23. */
const GOLDEN =
  "22f123639d7ef4cdf054f20d5add5750614564ec2b060a7d7bbf56ab8c7a2a8f" +
  "cb141960108c11ee01ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" +
  "a72fa36201000000112e200000000000f8ffffffdbae2c6b00000000daae2c6b00000000d6c68860010000" +
  "00c261210000000000100efa1f0000000000";
const SOL_USD = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const golden = () => hexToBytes(GOLDEN);

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof PriceUpdateError) return e.code;
    throw e;
  }
  return "ok";
}

describe("decodePriceUpdateV2", () => {
  it("decodes the golden account to the same numbers as the Rust decoder", () => {
    const d = golden();
    expect(d.length).toBe(134);
    const o = decodePriceUpdateV2(d, SOL_USD, 6);
    expect(o.price).toBe(59_498_290n);
    expect(o.confBps).toBe(4);
    expect(o.postedSlot).toBe(536_481_296n);
    expect(o.publishTime).toBe(1_798_090_459);
  });

  it("follows the quote mint's decimals", () => {
    expect(decodePriceUpdateV2(golden(), SOL_USD, 8).price).toBe(5_949_829_031n);
    expect(decodePriceUpdateV2(golden(), SOL_USD, 2).price).toBe(5_949n);
  });

  it("accepts the feed id as bytes or 0x-hex", () => {
    expect(decodePriceUpdateV2(golden(), hexToBytes(SOL_USD), 6).price).toBe(59_498_290n);
    expect(decodePriceUpdateV2(golden(), `0x${SOL_USD}`, 6).price).toBe(59_498_290n);
  });

  it("refuses what the program refuses, with the program's error name", () => {
    const other = `00${SOL_USD.slice(2)}`;
    expect(code(() => decodePriceUpdateV2(golden(), other, 6))).toBe("FeedMismatch");

    const partial = golden();
    partial[PRICE_UPDATE_V2.VERIFICATION_LEVEL] = 0;
    expect(code(() => decodePriceUpdateV2(partial, SOL_USD, 6))).toBe("PartialVerification");

    expect(code(() => decodePriceUpdateV2(golden().subarray(0, PRICE_UPDATE_V2.MIN_LEN - 1), SOL_USD, 6))).toBe("BadFeed");

    const otherType = golden();
    otherType[0] = otherType[0]! ^ 0xff;
    expect(code(() => decodePriceUpdateV2(otherType, SOL_USD, 6))).toBe("BadFeed");

    const zero = golden();
    zero.fill(0, PRICE_UPDATE_V2.PRICE, PRICE_UPDATE_V2.PRICE + 8);
    expect(code(() => decodePriceUpdateV2(zero, SOL_USD, 6))).toBe("BadPrice");

    // A price that truncates to zero quote units is no price.
    expect(code(() => decodePriceUpdateV2(golden(), SOL_USD, -2))).toBe("BadPrice");
    // One that doesn't fit u64 overflows rather than wrapping.
    expect(code(() => decodePriceUpdateV2(golden(), SOL_USD, 30))).toBe("Overflow");
  });
});

describe("priceIsFresh", () => {
  const T = 1_798_090_459;
  it("is inclusive at the limit and refuses one second past it", () => {
    expect(priceIsFresh(T, T, 60)).toBe(true);
    expect(priceIsFresh(T + 60, T, 60)).toBe(true);
    expect(priceIsFresh(T + 61, T, 60)).toBe(false);
  });
  it("treats a publish time ahead of the clock as age zero", () => {
    expect(priceIsFresh(T - 5, T, 1)).toBe(true);
  });
});
