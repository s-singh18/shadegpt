// Sealed envelopes: the only form a strategy, receipt or approval takes outside the browser and
// the enclave. Our server and database only ever hold these.
//
// Public-key envelope (browser → enclave, enclave → user):
//   e   = fresh X25519 key pair (one per envelope)
//   K   = HKDF-SHA256(ikm = X25519(e, recipient), salt = epk ‖ recipientPub, info = "shade-envelope-v1|" ‖ aad)
//   ct  = AES-256-GCM(K, iv, plaintext, additionalData = aad)
// The aad names what the envelope is for (e.g. "strategy:<id>:<account>"), so a blob can't be
// replayed as a different strategy, account or record. Opening fails on any mismatch.
//
// Symmetric envelope (enclave → itself, for agent state): AES-256-GCM under an enclave-held key.
import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64 } from "@scure/base";
import { z } from "zod";

const b64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, "base64").max(1_500_000);

export const SealedEnvelope = z.object({
  v: z.literal(1),
  alg: z.literal("X25519-HKDF-SHA256-AES256GCM"),
  /** Key id of the recipient's public key (see keyId). */
  kid: z.string().regex(/^[0-9a-f]{16}$/),
  epk: b64,
  iv: b64,
  ct: b64,
  aad: z.string().min(1).max(256),
});
export type SealedEnvelope = z.infer<typeof SealedEnvelope>;

export const SymEnvelope = z.object({
  v: z.literal(1),
  alg: z.literal("AES256GCM"),
  kid: z.string().regex(/^[0-9a-f]{16}$/),
  iv: b64,
  ct: b64,
  aad: z.string().min(1).max(256),
});
export type SymEnvelope = z.infer<typeof SymEnvelope>;

export class EnvelopeError extends Error {}

const enc = new TextEncoder();
const dec = new TextDecoder();

export const toB64 = (b: Uint8Array): string => base64.encode(b);
export const fromB64 = (s: string): Uint8Array => base64.decode(s);

/** Short public id for a key: first 8 bytes of sha256, hex. */
export function keyId(key: Uint8Array): string {
  return bytesToHex(sha256(key)).slice(0, 16);
}

export function sha256Hex(data: Uint8Array | string): string {
  return bytesToHex(sha256(typeof data === "string" ? utf8ToBytes(data) : data));
}

/** JSON with object keys sorted at every level, so equal values hash equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return v;
  });
}

export interface X25519KeyPair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export function generateX25519(): X25519KeyPair {
  const secretKey = x25519.utils.randomSecretKey();
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

export function x25519PublicKey(secretKey: Uint8Array): Uint8Array {
  return x25519.getPublicKey(secretKey);
}

function deriveKey(shared: Uint8Array, epk: Uint8Array, recipient: Uint8Array, aad: string): Uint8Array {
  return hkdf(sha256, shared, concatBytes(epk, recipient), utf8ToBytes(`shade-envelope-v1|${aad}`), 32);
}

/** Encrypt bytes to a recipient's X25519 public key. */
export function sealBytes(recipientPub: Uint8Array, aad: string, plaintext: Uint8Array): SealedEnvelope {
  if (recipientPub.length !== 32) throw new EnvelopeError("recipient key must be 32 bytes");
  const e = generateX25519();
  const shared = x25519.getSharedSecret(e.secretKey, recipientPub);
  const key = deriveKey(shared, e.publicKey, recipientPub, aad);
  const iv = randomBytes(12);
  const ct = gcm(key, iv, enc.encode(aad)).encrypt(plaintext);
  return { v: 1, alg: "X25519-HKDF-SHA256-AES256GCM", kid: keyId(recipientPub), epk: toB64(e.publicKey), iv: toB64(iv), ct: toB64(ct), aad };
}

/** Decrypt with the recipient's X25519 secret key. expectedAad must match exactly. */
export function openBytes(secretKey: Uint8Array, envelope: SealedEnvelope, expectedAad: string): Uint8Array {
  const env = SealedEnvelope.parse(envelope);
  if (env.aad !== expectedAad) throw new EnvelopeError("envelope is for a different record");
  const recipient = x25519.getPublicKey(secretKey);
  if (env.kid !== keyId(recipient)) throw new EnvelopeError("envelope is sealed to a different key");
  const epk = fromB64(env.epk);
  const shared = x25519.getSharedSecret(secretKey, epk);
  const key = deriveKey(shared, epk, recipient, env.aad);
  try {
    return gcm(key, fromB64(env.iv), enc.encode(env.aad)).decrypt(fromB64(env.ct));
  } catch {
    throw new EnvelopeError("envelope failed authentication");
  }
}

export function seal(recipientPub: Uint8Array, aad: string, value: unknown): SealedEnvelope {
  return sealBytes(recipientPub, aad, enc.encode(JSON.stringify(value)));
}

/** Open and validate against a schema. */
export function open<T>(secretKey: Uint8Array, envelope: SealedEnvelope, expectedAad: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(dec.decode(openBytes(secretKey, envelope, expectedAad))));
}

export function sealSym(key: Uint8Array, aad: string, value: unknown): SymEnvelope {
  if (key.length !== 32) throw new EnvelopeError("key must be 32 bytes");
  const iv = randomBytes(12);
  const ct = gcm(key, iv, enc.encode(aad)).encrypt(enc.encode(JSON.stringify(value)));
  return { v: 1, alg: "AES256GCM", kid: keyId(key), iv: toB64(iv), ct: toB64(ct), aad };
}

export function openSym<T>(key: Uint8Array, envelope: SymEnvelope, expectedAad: string, schema: z.ZodType<T>): T {
  const env = SymEnvelope.parse(envelope);
  if (env.aad !== expectedAad) throw new EnvelopeError("envelope is for a different record");
  if (env.kid !== keyId(key)) throw new EnvelopeError("envelope is sealed to a different key");
  let plain: Uint8Array;
  try {
    plain = gcm(key, fromB64(env.iv), enc.encode(env.aad)).decrypt(fromB64(env.ct));
  } catch {
    throw new EnvelopeError("envelope failed authentication");
  }
  return schema.parse(JSON.parse(dec.decode(plain)));
}

/** The aad strings, in one place so browser and enclave agree. */
export const aad = {
  strategy: (strategyId: string, accountId: string) => `strategy:${strategyId}:${accountId}`,
  receipt: (receiptId: string) => `receipt:${receiptId}`,
  approval: (approvalId: string) => `approval:${approvalId}`,
  approvalAgent: (approvalId: string) => `approval-agent:${approvalId}`,
  snapshot: (accountId: string) => `snapshot:${accountId}`,
  state: (strategyId: string) => `state:${strategyId}`,
  /** Every account's AI usage and proved deposits, sealed under the enclave's state key (agent/src/creditStore.ts). */
  credits: () => "credits",
  /** The browser's long-term memory digest for one strategy, sealed to the enclave. */
  memory: (strategyId: string, accountId: string) => `memory:${strategyId}:${accountId}`,
  /** The user's signed recovery-key authorization for their trading account, sealed to the enclave. */
  recovery: (accountId: string) => `recovery:${accountId}`,
  /** The user's signed request to send their trading account back to them, sealed to the enclave. */
  withdraw: (accountId: string) => `withdraw:${accountId}`,
};
