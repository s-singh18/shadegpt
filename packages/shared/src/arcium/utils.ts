// Vendored from @arcium-hq/client 0.20.0-rc.4 src/utils.ts (GPL-3.0-only).

/** floor(log2(max)) + 1 bits for unsigned values, +1 for signed, +1 for the difference of two negatives. */
export function getBinSize(max: bigint): bigint {
  return BigInt(Math.floor(Math.log2(Number(max)))) + 3n;
}
