"use client";
import { encodeOpening } from "@shade/shared";
import { sharesProof } from "@shade/shared/privateAccount";
import { useCallback, useSyncExternalStore } from "react";
import { askCredits, pollCredits, setSharesDeposit, sharesDeposit, subscribeShares } from "@/lib/client/aiCredits";
import { pollKeys, useLedger, useLedgerKey, usePolling, useShadePool } from "@/lib/client/hooks";
import { reloadPoll } from "@/lib/client/poll";
import { openLedger } from "@/lib/client/shadePool";
import { useApp } from "../Providers";

/** Whether this browser counts the account's pool deposit toward its AI tier. */
export function useSharesDeposit(): boolean {
  const { accountId } = useApp();
  return useSyncExternalStore(subscribeShares, () => sharesDeposit(accountId), () => false);
}

/** The AI allowance as the enclave last reported it. Null data until a verified enclave answers. */
export function useAiCredits() {
  const { accountId, enclavePubKey, receiptKey } = useApp();
  const sharing = useSharesDeposit();
  const ledger = useLedger().data;
  const mxe = useShadePool().data?.mxeKey ?? null;
  const key = useLedgerKey();

  const opened = sharing && key && mxe && ledger?.funded && !ledger.exited ? openLedger(ledger, key, mxe) : null;
  const opening = ledger?.commitment && opened?.verified ? encodeOpening(sharesProof(ledger, opened)) : null;

  const load = useCallback(() => pollCredits({ accountId: accountId!, enclavePubKey: enclavePubKey!, receiptKey: receiptKey! }, opening), [accountId, enclavePubKey, receiptKey, opening]);
  const on = !!accountId && !!enclavePubKey && !!receiptKey;
  const poll = usePolling(on ? pollKeys.aiCredits(accountId) : null, on ? load : null, 60_000);

  const share = useCallback(() => accountId && setSharesDeposit(accountId, true), [accountId]);
  const stopSharing = useCallback(async () => {
    if (!accountId || !enclavePubKey || !receiptKey) return;
    setSharesDeposit(accountId, false);
    await askCredits({ accountId, enclavePubKey, receiptKey }, { action: "forget" });
    await reloadPoll(pollKeys.aiCredits(accountId));
  }, [accountId, enclavePubKey, receiptKey]);

  return { data: poll.data, sharing, opening, unlocked: !!key, funded: !!ledger?.funded, share, stopSharing };
}
