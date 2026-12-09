// The user's recovery authorization: which of their keys the agent may add to the trading account.
//
// The agent, not the wallet, adds the user's recovery key to the implicit trading account, because
// wallets refuse to sign AddKey for a website. That makes "which key" the agent's decision, and two
// wrong answers are easy: a key picked from RPC output (the owner's account may carry stale,
// shared or backup full-access keys, none of which should control these funds), or a key our own
// server names. So the user's wallet signs a NEP-413 message naming the owner and the trading
// account, and the browser seals it to the enclave. The key authorized is the key that signed:
// the browser cannot know which key a wallet will use before it signs, and the signature binds it
// anyway. The agent adds that key only, and only after checking on chain that it is full access
// on the owner — which is also what proves the strategy's owner id is really the user's.
import { z } from "zod";
import { parseNearPublicKey } from "./attestation";
import { fromB64 } from "./envelope";
import { NEP413_RECIPIENT } from "./internal";
import { verifyNep413 } from "./nep413";
import { implicitAccountId } from "./trading";

/**
 * The NEP-413 message the wallet signs. The owner and trading account are inside it; the key is
 * whichever key signs it.
 */
export function recoveryAuthMessage(accountId: string, tradingAccountId: string): string {
  return (
    `ShadeGPT.AI: add the key signing this message as the recovery key of my agent trading account ` +
    `${tradingAccountId}, so I can always withdraw from it.\n\nshade-recovery-key:v1:${accountId}:${tradingAccountId}`
  );
}

/** Sealed to the enclave under aad.recovery(accountId). */
export const RecoveryAuth = z.object({
  v: z.literal(1),
  accountId: z.string(),
  tradingAccountId: z.string(),
  recoveryPublicKey: z.string().startsWith("ed25519:"),
  /** base64 32-byte NEP-413 nonce */
  nonce: z.string(),
  /** base64 NEP-413 signature by recoveryPublicKey: the authorized key is the signing key. */
  signature: z.string(),
  createdAt: z.number().int().positive(),
});
export type RecoveryAuth = z.infer<typeof RecoveryAuth>;

/**
 * Valid when it names this owner and this trading account, and `recoveryPublicKey` itself signed
 * the message. Whether that key is full access on the owner is an on-chain question the caller
 * must still ask.
 */
export function verifyRecoveryAuth(auth: RecoveryAuth, accountId: string, tradingAccountId: string): boolean {
  if (auth.accountId !== accountId || auth.tradingAccountId !== tradingAccountId) return false;
  try {
    if (implicitAccountId(auth.recoveryPublicKey) === tradingAccountId) return false; // the agent's own key
    parseNearPublicKey(auth.recoveryPublicKey);
    const nonce = fromB64(auth.nonce);
    if (nonce.length !== 32) return false;
    return verifyNep413(
      { message: recoveryAuthMessage(accountId, tradingAccountId), nonce, recipient: NEP413_RECIPIENT },
      { publicKey: auth.recoveryPublicKey, signature: auth.signature },
    );
  } catch {
    return false;
  }
}
