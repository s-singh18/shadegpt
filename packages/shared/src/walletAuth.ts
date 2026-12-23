// One check for "this account's wallet signed this message", whichever chain the deployment runs.
// Sign-in (app server) and copilot approvals (enclave) both go through here, so the two can never
// disagree about what a valid signature is.
//
// The chain is a deployment setting (CHAIN), never taken from the request: a client that could
// pick the chain could pick the weaker check.
import { z } from "zod";
import { verifyNep413 } from "./nep413";
import { verifySolanaMessage } from "./solanaSign";

export const CHAINS = ["near", "solana"] as const;
export const Chain = z.enum(CHAINS);
export type Chain = z.infer<typeof Chain>;

export interface WalletSignedPayload {
  message: string;
  nonce: Uint8Array;
  recipient: string;
  /** The account that claims to have signed. On Solana it must equal the signing key. */
  accountId: string;
}

/**
 * Verifies the signature only. On NEAR the caller must still check that `publicKey` is an access
 * key of `accountId` (view_access_key); on Solana the address is the key, so this is complete.
 */
export function verifyWalletSignature(chain: Chain, p: WalletSignedPayload, signed: { publicKey: string; signature: string }): boolean {
  switch (chain) {
    case "near":
      return verifyNep413({ message: p.message, nonce: p.nonce, recipient: p.recipient }, signed);
    case "solana":
      return verifySolanaMessage({ message: p.message, nonce: p.nonce, recipient: p.recipient, address: p.accountId }, signed);
  }
}

/** Whether a valid signature still needs an on-chain check that the key belongs to the account. */
export function needsAccessKeyCheck(chain: Chain): boolean {
  return chain === "near";
}
