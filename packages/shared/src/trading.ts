// The agent's trading account.
//
// The agent cannot sign swaps with a key on the user's own account. A NEAR FunctionCall access
// key permits exactly one receiver_id and, crucially, **cannot attach a deposit** — but every
// action in a swap needs one: `near_deposit` attaches the wrap amount and `ft_transfer_call`
// attaches 1 yoctoNEAR. So the agent needs a full-access key, and a full-access key must never
// sit on an account holding the user's own funds.
//
// Instead the agent trades from a NEAR-implicit account: the 64-hex form of the enclave's derived
// trading public key. It needs no CreateAccount and no AddKey from the user's wallet — a plain
// Transfer to the id creates it, with that key as its only full-access key. Wallets refuse to
// sign AddKey/FullAccess for a website (Meteor blocks it outright), so this is the only shape a
// browser flow can reach. The user then funds it with the capital they are willing to put at
// risk, and the agent adds the user's recovery key by signing as the account itself (AddKey only
// needs predecessor == receiver). The agent's authority is bounded by that account's balance, the
// user can always withdraw and revoke, and nothing is pooled.
//
// The id is derived from the key, not stored, so the server has no say in which account the agent
// trades from.
import { base58 } from "@scure/base";
import { bytesToHex } from "@noble/hashes/utils.js";

/**
 * The NEAR-implicit account id for an ed25519 public key: the key's 32 bytes, lowercase hex.
 * e.g. `ed25519:CNDke4j2…` -> `a8e02c1f…`. Throws on anything that is not an ed25519 key.
 */
export function implicitAccountId(publicKey: string): string {
  if (!publicKey.startsWith("ed25519:")) throw new Error("only ed25519 keys have a NEAR-implicit account");
  const bytes = base58.decode(publicKey.slice(8));
  if (bytes.length !== 32) throw new Error("ed25519 key must be 32 bytes");
  return bytesToHex(bytes);
}

/** Whether `id` is a NEAR-implicit account id (64 lowercase hex characters). */
export function isImplicitAccountId(id: string): boolean {
  return /^[0-9a-f]{64}$/.test(id);
}
