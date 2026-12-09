// The user's signed withdrawal request: send everything in the trading account back to the owner.
//
// Until now the only way out of the trading account was the user's recovery key, driven by hand
// through near-cli-rs. That is not a path we can ship: it asks the user to export a key, install a
// Rust CLI and hand-write ft_transfer calls, and it does not work at all for a wallet that keeps
// its keys internal. So the agent performs the withdrawal, on the user's signed instruction.
//
// A withdrawal is NOT a trade, so guardrails.ts does not see it — the same line AddKey sits on
// (see agent/src/adapters/tradingAccount.ts). A limit on a withdrawal would be a limit on the
// user, and guardrails exist to bound the agent. What bounds this instead:
//
//   - The destination is the OWNER, bound into the signed message. It is never user-supplied text
//     and the enclave never reads it from anywhere else, so there is no "withdraw to" field to
//     attack. This is also why replay is not a theft vector: a replayed request can only move
//     funds where the user already asked them to go.
//   - The expiry is inside the signature, and the enclave refuses a request past it. That, not any
//     single-use ledger, is what stops a stale request firing later: the enclave's resend guard
//     lives in RAM and does not survive a restart, so it must not be relied on for this.
//   - The signing key must be full access on the owner, which the caller checks on chain. That is
//     also what proves the server-supplied owner id really is the user's: our own server could
//     otherwise seal a request naming an account it controls.
//   - Broadcasting is gated by EXECUTION_ENABLED, like every other chain write.
import { z } from "zod";
import { parseNearPublicKey } from "./attestation";
import { fromB64 } from "./envelope";
import { NEP413_RECIPIENT } from "./internal";
import { verifyNep413 } from "./nep413";
import { implicitAccountId } from "./trading";

/** How long a signed withdrawal request stays valid. The expiry is signed, so this is not advisory. */
export const WITHDRAW_TTL_MS = 30 * 60_000;

/**
 * The NEP-413 message the wallet signs. Everything that decides where the funds go is in here:
 * the owner, the trading account, the request id and the expiry.
 */
export function withdrawRequestMessage(accountId: string, tradingAccountId: string, requestId: string, expiresAt: number): string {
  return (
    `ShadeGPT.AI: send everything in my agent trading account ${tradingAccountId} back to ${accountId}, ` +
    `and nowhere else.\n\nshade-withdraw:v1:${accountId}:${tradingAccountId}:${requestId}:${expiresAt}`
  );
}

/** Sealed to the enclave under aad.withdraw(accountId). */
export const WithdrawRequest = z.object({
  v: z.literal(1),
  accountId: z.string(),
  tradingAccountId: z.string(),
  requestId: z.uuid(),
  expiresAt: z.number().int().positive(),
  /** The key that signed, and so the key that must be full access on the owner. */
  publicKey: z.string().startsWith("ed25519:"),
  /** base64 32-byte NEP-413 nonce */
  nonce: z.string(),
  /** base64 NEP-413 signature by publicKey */
  signature: z.string(),
  createdAt: z.number().int().positive(),
});
export type WithdrawRequest = z.infer<typeof WithdrawRequest>;

/**
 * Valid when it names this owner and this trading account, has not expired, and `publicKey` itself
 * signed the message. Whether that key is full access on the owner is an on-chain question the
 * caller must still ask.
 */
export function verifyWithdrawRequest(req: WithdrawRequest, accountId: string, tradingAccountId: string, now: number): boolean {
  if (req.accountId !== accountId || req.tradingAccountId !== tradingAccountId) return false;
  if (now >= req.expiresAt) return false;
  try {
    if (implicitAccountId(req.publicKey) === tradingAccountId) return false; // the agent's own key
    parseNearPublicKey(req.publicKey);
    const nonce = fromB64(req.nonce);
    if (nonce.length !== 32) return false;
    return verifyNep413(
      { message: withdrawRequestMessage(accountId, tradingAccountId, req.requestId, req.expiresAt), nonce, recipient: NEP413_RECIPIENT },
      { publicKey: req.publicKey, signature: req.signature },
    );
  } catch {
    return false;
  }
}
