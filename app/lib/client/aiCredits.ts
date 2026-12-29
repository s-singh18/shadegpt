// The AI allowance, asked of the enclave over the sealed chat queue. Our server relays two blobs of
// fixed size and learns neither the usage nor the deposit.
//
// Counting a pool deposit means giving the enclave the opening of your private balance, so it is
// opt-in, per account and per browser, and off until you say so.
import { CREDITS_ACTION, CreditsReplyPayload, CreditsRequestPayload, NO_OPENING } from "@shade/shared";
import { type EnclaveChatDeps, askEnclave } from "./enclaveChat";

export type CreditsAsk = { action: "status" } | { action: "prove"; opening: string } | { action: "forget" };

export function askCredits(d: EnclaveChatDeps, ask: CreditsAsk): Promise<CreditsReplyPayload> {
  return askEnclave(
    { timeoutMs: 30_000, ...d },
    (id) =>
      CreditsRequestPayload.parse({
        v: 1,
        kind: "credits",
        requestId: id,
        accountId: d.accountId,
        action: CREDITS_ACTION[ask.action],
        opening: ask.action === "prove" ? ask.opening : NO_OPENING,
        replyPubKey: d.receiptKey.publicKeyB64,
        createdAt: Date.now(),
      }),
    CreditsReplyPayload,
  );
}

/** The last opening the enclave accepted from this tab, per account. Memory only. */
const accepted = new Map<string, string>();

/** One poll: send the opening if the enclave hasn't got this one yet, else just ask. */
export async function pollCredits(d: EnclaveChatDeps, opening: string | null): Promise<CreditsReplyPayload> {
  const send = opening !== null && accepted.get(d.accountId) !== opening;
  const r = await askCredits(d, send ? { action: "prove", opening } : { action: "status" });
  if (send && r.proved) accepted.set(d.accountId, opening);
  // The enclave lost it, or saw the ledger change: send it again next time.
  if (!r.account || r.account.deposit === "none" || r.account.deposit === "changed") accepted.delete(d.accountId);
  return r;
}

const EVENT = "shadegpt:ai-credits";
const storageKey = (accountId: string) => `shadegpt.aiCredits.share:${accountId}`;

export const sharesDeposit = (accountId: string | null) => !!accountId && localStorage.getItem(storageKey(accountId)) === "1";
export function setSharesDeposit(accountId: string, on: boolean): void {
  if (on) localStorage.setItem(storageKey(accountId), "1");
  else localStorage.removeItem(storageKey(accountId));
  accepted.delete(accountId);
  window.dispatchEvent(new Event(EVENT));
}
export function subscribeShares(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(EVENT, onChange);
  };
}
