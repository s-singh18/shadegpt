// The question "which wallet?", asked from plain code (connectSolana) and answered by the
// WalletPicker component. One pending question at a time: asking again cancels the earlier one.
import { useSyncExternalStore } from "react";
import type { StdWallet } from "./solanaWallet";

/** An installed wallet, or the local dev wallet (offered only when NEXT_PUBLIC_DEV_WALLET=1). */
export type WalletChoice = StdWallet | "dev";

interface Pending {
  resolve(w: WalletChoice): void;
  reject(e: Error): void;
}

let pending: Pending | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export const WALLET_CANCELLED = "Wallet connection cancelled.";

/** Opens the picker; resolves with the wallet the user chose, or rejects if they close it. */
export function chooseWallet(): Promise<WalletChoice> {
  pending?.reject(new Error(WALLET_CANCELLED));
  let mine: Pending | null = null;
  return new Promise<WalletChoice>((resolve, reject) => {
    mine = { resolve, reject };
    pending = mine;
    notify();
  }).finally(() => {
    // A later question may already have replaced this one; leave that one open.
    if (pending === mine) pending = null;
    notify();
  });
}

export function answerWalletChoice(w: WalletChoice | null): void {
  if (!pending) return;
  if (w) pending.resolve(w);
  else pending.reject(new Error(WALLET_CANCELLED));
}

/** Whether the picker should be open. */
export function useWalletChoicePending(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => pending !== null,
    () => false,
  );
}
