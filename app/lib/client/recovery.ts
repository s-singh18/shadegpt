// Testnet mode: authorizing the agent to add your recovery key to your trading account.
//
// Wallets will not sign AddKey for a website, so the agent adds your key itself, signing as the
// trading account. This is how it learns WHICH key: your wallet signs a NEP-413 message naming
// your account and the trading account, and the key that signs is the key that gets added. The
// signed authorization is sealed to the enclave, so our server relays it without seeing it, and
// could not forge one: the agent checks the signature, and checks on chain that the key is full
// access on your account.
import { NEP413_RECIPIENT, RecoveryAuth, aad, recoveryAuthMessage, seal, toB64 } from "@shade/shared";
import { api } from "./api";
import type { Wallet } from "./wallet";

export async function authorizeRecovery(args: {
  wallet: Wallet;
  accountId: string;
  tradingAccountId: string;
  /** The verified enclave's X25519 key (Providers.enclavePubKey). */
  enclavePubKey: Uint8Array;
  /** Full-access keys on your own account, read from the chain (SetupStatus.ownerFullAccessKeys). */
  ownerFullAccessKeys: string[];
}): Promise<RecoveryAuth> {
  const { wallet, accountId, tradingAccountId, enclavePubKey, ownerFullAccessKeys } = args;
  if (wallet.accountId !== accountId) throw new Error(`Your wallet is ${wallet.accountId}, but you're signed in as ${accountId}.`);
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const signed = await wallet.signMessage({ message: recoveryAuthMessage(accountId, tradingAccountId), recipient: NEP413_RECIPIENT, nonce });
  if (signed.accountId && signed.accountId !== accountId) throw new Error(`The wallet signed as ${signed.accountId}, not ${accountId}.`);
  // Check now rather than let the agent refuse silently a minute later. The agent checks again.
  if (!ownerFullAccessKeys.includes(signed.publicKey)) {
    throw new Error(
      `Your wallet signed with ${signed.publicKey.slice(0, 16)}…, which is not a full-access key of ${accountId}. ` +
        "The agent only adds a key that can already control your own account. Use a wallet that holds one of your full-access keys.",
    );
  }
  const auth = RecoveryAuth.parse({
    v: 1,
    accountId,
    tradingAccountId,
    recoveryPublicKey: signed.publicKey,
    nonce: toB64(nonce),
    signature: signed.signature,
    createdAt: Date.now(),
  });
  await api.saveRecoveryAuth(seal(enclavePubKey, aad.recovery(accountId), auth));
  return auth;
}
