// Asking the agent to send your trading account back to you.
//
// Your wallet cannot sign for the trading account: it is an implicit account whose only keys are
// the enclave's and your recovery key, and a website cannot ask a wallet to use the latter. So the
// agent performs the withdrawal, and this is how it is told to: your wallet signs a NEP-413
// message naming your account, the trading account, a request id and an expiry, and the browser
// seals that to the enclave. Our server relays it without seeing it and could not forge one.
//
// The destination is inside the message you sign. There is no "withdraw to" field anywhere in this
// flow — not in the request, not in the API, not in the enclave — so the funds can only go to the
// account you signed in as.
import { WITHDRAW_TTL_MS, WithdrawRequest, NEP413_RECIPIENT, aad, seal, toB64, withdrawRequestMessage } from "@shade/shared";
import { api } from "./api";
import type { Wallet } from "./wallet";

export async function requestWithdraw(args: {
  wallet: Wallet;
  accountId: string;
  tradingAccountId: string;
  /** The verified enclave's X25519 key (Providers.enclavePubKey). */
  enclavePubKey: Uint8Array;
  /** Full-access keys on your own account, read from the chain (SetupStatus.ownerFullAccessKeys). */
  ownerFullAccessKeys: string[];
}): Promise<WithdrawRequest> {
  const { wallet, accountId, tradingAccountId, enclavePubKey, ownerFullAccessKeys } = args;
  if (wallet.accountId !== accountId) throw new Error(`Your wallet is ${wallet.accountId}, but you're signed in as ${accountId}.`);
  const requestId = crypto.randomUUID();
  const expiresAt = Date.now() + WITHDRAW_TTL_MS;
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const signed = await wallet.signMessage({
    message: withdrawRequestMessage(accountId, tradingAccountId, requestId, expiresAt),
    recipient: NEP413_RECIPIENT,
    nonce,
  });
  if (signed.accountId && signed.accountId !== accountId) throw new Error(`The wallet signed as ${signed.accountId}, not ${accountId}.`);
  // Check now rather than let the agent refuse silently a minute later. The agent checks again,
  // on chain, because that check is also what proves this owner id is really yours.
  if (!ownerFullAccessKeys.includes(signed.publicKey)) {
    throw new Error(
      `Your wallet signed with ${signed.publicKey.slice(0, 16)}…, which is not a full-access key of ${accountId}. ` +
        "The agent only acts on a request signed by a key that can already control your own account. Use a wallet that holds one of your full-access keys.",
    );
  }
  const req = WithdrawRequest.parse({
    v: 1,
    accountId,
    tradingAccountId,
    requestId,
    expiresAt,
    publicKey: signed.publicKey,
    nonce: toB64(nonce),
    signature: signed.signature,
    createdAt: Date.now(),
  });
  await api.requestWithdraw(requestId, seal(enclavePubKey, aad.withdraw(accountId), req));
  return req;
}
