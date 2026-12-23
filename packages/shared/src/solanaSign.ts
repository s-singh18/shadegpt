// Solana off-chain message signing: how a Solana wallet proves "this address approves this text".
// Used for sign-in and for approving copilot trades, in place of NEAR's NEP-413.
//
// Wallet Standard's `solana:signMessage` signs raw bytes with the account's ed25519 key, and a
// Solana address IS that key (base58), so a valid signature proves control of the account with no
// RPC lookup — unlike NEAR, where a key must be checked against the account's access keys.
//
// NEP-413 binds a nonce and recipient inside its hash; here both go into the signed text instead.
// The text deliberately does not use the Sign-In With Solana header ("<domain> wants you to sign
// in…"): wallets parse that form and warn when the domain differs from the page origin, and the
// same text is also used for trade approvals, which are not sign-ins.
import { ed25519 } from "@noble/curves/ed25519.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { base58 } from "@scure/base";
import { fromB64, toB64 } from "./envelope";

export interface SolanaSignPayload {
  /** The statement, e.g. "Sign in to ShadeGPT.AI" or an approval message. */
  message: string;
  /** 32 random bytes; single-use, checked by whoever issued it. */
  nonce: Uint8Array;
  /** Who the signature is for, like NEP-413's recipient ("shadegpt"). */
  recipient: string;
  /** The signing account's base58 address. */
  address: string;
}

/** The exact text a Solana wallet is asked to sign. */
export function solanaSignText(p: SolanaSignPayload): string {
  if (p.nonce.length !== 32) throw new Error("nonce must be 32 bytes");
  return `${p.message}\n\nFor: ${p.recipient}\nAccount: ${p.address}\nNonce: ${toB64(p.nonce)}`;
}

/** Decodes a base58 Solana address to its 32-byte ed25519 key, or throws. */
export function parseSolanaAddress(address: string): Uint8Array {
  const k = base58.decode(address);
  if (k.length !== 32) throw new Error("a Solana address is a 32-byte ed25519 key");
  return k;
}

export function isSolanaAddress(s: string): boolean {
  try {
    parseSolanaAddress(s);
    return true;
  } catch {
    return false;
  }
}

/** base58 address of an ed25519 public key. */
export function solanaAddress(ed25519Pub: Uint8Array): string {
  if (ed25519Pub.length !== 32) throw new Error("ed25519 key must be 32 bytes");
  return base58.encode(ed25519Pub);
}

/**
 * `signed.publicKey` must be the address itself: there is no other key that can speak for a
 * Solana account, so a mismatch is a forgery, not a delegation.
 */
export function verifySolanaMessage(p: SolanaSignPayload, signed: { publicKey: string; signature: string }): boolean {
  try {
    if (signed.publicKey !== p.address) return false;
    return ed25519.verify(fromB64(signed.signature), utf8ToBytes(solanaSignText(p)), parseSolanaAddress(p.address));
  } catch {
    return false;
  }
}

/** Sign as a wallet would. Used by the dev wallet and tests. Returns a base64 signature. */
export function signSolanaMessage(p: SolanaSignPayload, secretKey: Uint8Array): string {
  return toB64(ed25519.sign(utf8ToBytes(solanaSignText(p)), secretKey));
}
