// Vendored subset of @arcium-hq/client 0.20.0-rc.4 src/cryptography/cryptography.ts (GPL-3.0-only,
// https://github.com/arcium-hq/arcium-tooling). Node's `crypto` is replaced by WebCrypto's
// getRandomValues so the cipher runs in the browser; only what the Rescue cipher needs is kept.

/** A uniformly random value in [0, q). */
export function generateRandomFieldElem(q: bigint): bigint {
  const byteLength = (q.toString(2).length + 7) >> 3;
  let r: bigint;
  do {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(byteLength));
    r = BigInt(`0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("") || "0"}`);
  } while (r >= q);
  return r;
}

/** `val` as `lengthInBytes` little-endian bytes. */
export function serializeLE(val: bigint, lengthInBytes: number): Uint8Array {
  const result = new Uint8Array(lengthInBytes);
  let tempVal = val;
  for (let i = 0; i < lengthInBytes; i++) {
    result[i] = Number(tempVal & 255n);
    tempVal >>= 8n;
  }
  if (tempVal > 0n) throw new Error(`Value ${val} is too large for the byte length ${lengthInBytes}`);
  return result;
}

/** Little-endian bytes as a bigint. */
export function deserializeLE(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = 0; i < bytes.length; i++) result |= BigInt(bytes[i]!) << (BigInt(i) * 8n);
  return result;
}
