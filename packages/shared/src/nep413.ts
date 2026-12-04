// NEP-413 off-chain message signing: how a NEAR wallet proves "this account approves this text".
// Used for sign-in and for approving copilot trades.
//   hash = sha256(u32le(2^31 + 413) ‖ borsh({ message, nonce[32], recipient, callbackUrl? }))
//   signature = ed25519(hash)
// A valid signature only proves control of `publicKey`. That the key belongs to the account is a
// separate on-chain check (view_access_key), which the server does unless configured off for dev.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { z } from "zod";
import { parseNearPublicKey } from "./attestation";
import { fromB64, toB64 } from "./envelope";

const NEP413_TAG = 2 ** 31 + 413;

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}
function str(s: string): Uint8Array {
  const bytes = utf8ToBytes(s);
  return concatBytes(u32(bytes.length), bytes);
}

export interface Nep413Payload {
  message: string;
  nonce: Uint8Array; // 32 bytes
  recipient: string;
  callbackUrl?: string | null;
}

export function nep413Hash(p: Nep413Payload): Uint8Array {
  if (p.nonce.length !== 32) throw new Error("NEP-413 nonce must be 32 bytes");
  const cb = p.callbackUrl ? concatBytes(new Uint8Array([1]), str(p.callbackUrl)) : new Uint8Array([0]);
  return sha256(concatBytes(u32(NEP413_TAG), str(p.message), p.nonce, str(p.recipient), cb));
}

export const SignedMessage = z.object({
  accountId: z.string(),
  /** "ed25519:<base58>" */
  publicKey: z.string(),
  /** base64 ed25519 signature */
  signature: z.string(),
});
export type SignedMessage = z.infer<typeof SignedMessage>;

export function verifyNep413(p: Nep413Payload, signed: Pick<SignedMessage, "publicKey" | "signature">): boolean {
  try {
    return ed25519.verify(fromB64(signed.signature), nep413Hash(p), parseNearPublicKey(signed.publicKey));
  } catch {
    return false;
  }
}

/** Sign as a wallet would. Used by the dev wallet and tests. */
export function signNep413(p: Nep413Payload, secretKey: Uint8Array): string {
  return toB64(ed25519.sign(nep413Hash(p), secretKey));
}
