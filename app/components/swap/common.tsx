"use client";
// What the Swap and Pool pages share: your opened private balance, units, and the MPC step runner.
import { accountStamp } from "@shade/shared/privateAccount";
import type { Instruction } from "@solana/kit";
import { useState } from "react";
import { useAction } from "@/lib/client/action";
import { pollKeys, useLedger, useLedgerKey, useShadePool } from "@/lib/client/hooks";
import { BASE_DECIMALS, QUOTE_DECIMALS, type StepOptions, NOT_COMPUTED, agentCopyPending, ledgerIdle, openLedger, readAccountIn, readLedger, runStep, unlockLedgerKey } from "@/lib/client/shadePool";
import { sendInstructions } from "@/lib/client/solana";
import { useApp } from "../Providers";

export type Side = "SOL" | "USDC";
export const decimalsOf = (a: Side) => (a === "SOL" ? BASE_DECIMALS : QUOTE_DECIMALS);
export const human = (n: bigint, a: Side) => Number(n) / 10 ** decimalsOf(a);

/** Base units for a typed amount, rounded down; null when it isn't a positive number. */
export function parseAmount(text: string, a: Side): bigint | null {
  const t = text.trim();
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const d = decimalsOf(a);
  const [w = "0", f = ""] = t.split(".");
  const n = BigInt((w || "0") + (f + "0".repeat(d)).slice(0, d));
  return n > 0n ? n : null;
}

/** A balance trades in one pool at a time: why an order here has to wait. */
export const OTHER_POOL = "Your last order in another pool has to settle first, about a minute.";

/** Your private balance, opened in this tab, with everything needed to act on it. */
export function usePrivateBalance() {
  const pool = useShadePool();
  const ledger = useLedger();
  const key = useLedgerKey();
  const p = pool.data;
  const l = ledger.data;
  const opened = l && key && p?.mxeKey ? openLedger(l, key, p.mxeKey) : null;
  return {
    pool: p,
    poolError: pool.error,
    ledger: l,
    /** Read at least once. `ledger` stays null for a wallet that has never shielded. */
    ledgerLoaded: ledger.loaded,
    key,
    /** null while locked, missing, or not decryptable with this key. */
    balance: opened && opened.verified ? { SOL: opened.base, USDC: opened.quote } : null,
    /** Your shares of the pool's liquidity (earning the fee, not tradable), null while the balance is unread. */
    shares: opened && opened.verified ? opened.shares : null,
    /** The opening didn't match the commitment: a wrong key, or a ledger made with another one. */
    unreadable: !!l?.funded && !!key && !!p?.mxeKey && (!opened || !opened.verified),
    /** The last request's outcome (false: the circuit refused it and nothing moved). */
    lastOk: opened?.ok ?? true,
    /** A delegate is named, but the agent's copy is re-sealed to it only at the next MPC step. */
    agentCopyPending: !!l && !!key && !!p?.mxeKey && agentCopyPending(l, key, p.mxeKey),
  };
}

/** Opens your private balance in this tab: the wallet signs one message, and the key is derived from it. */
export function useUnlock() {
  const { requireWallet } = useApp();
  const [unlocking, setUnlocking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unlock = async () => {
    setUnlocking(true);
    setError(null);
    try {
      await unlockLedgerKey(await requireWallet());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setUnlocking(false);
    }
  };
  return { unlock, unlocking, error };
}

/** Runs wallet actions with the toasts and reloads the rest of the app uses. */
export function useShadeAction(reloadKeys?: string[], /** The curve pool the steps are on; the default is the oracle pool. */ curve?: string) {
  const { accountId, requireWallet } = useApp();
  const { run, busy } = useAction();
  const [error, setError] = useState<string | null>(null);
  // A curve pool names its own keys; the default is the oracle pool's.
  const reload = reloadKeys ?? (accountId ? [pollKeys.shadePool(), pollKeys.ledger(accountId), pollKeys.walletHoldings(accountId)] : [pollKeys.shadePool()]);

  const finish = (r: Awaited<ReturnType<typeof run>>) => {
    if (r && !r.ok && !r.cancelled) setError(r.error);
    return r?.ok ?? false;
  };

  /** A plain transaction (no MPC step). */
  const send = (name: string, build: () => Promise<Instruction[]> | Instruction[], success: string) =>
    run(
      name,
      async () => {
        setError(null);
        return sendInstructions(await requireWallet(), await build());
      },
      { success, reload, errorToast: false },
    ).then(finish);

  /** An MPC step on your ledger: waits until the encrypted result lands. `success` as a function is read once it has (null: no toast). */
  const step = (name: string, build: (offset: bigint) => Promise<Instruction[]>, success: string | (() => string | null), pending: string, done?: () => Promise<boolean>, opts?: StepOptions) =>
    run(
      name,
      async () => {
        setError(null);
        const wallet = await requireWallet();
        const read = () => (curve ? readAccountIn(curve, wallet.accountId) : readLedger(wallet.accountId));
        const before = accountStamp(await read());
        const verify = async () => {
          const now = await read();
          if (now?.hub && accountStamp(now) === before) throw new Error(NOT_COMPUTED);
          await opts?.verify?.();
        };
        // A step with its own `done` may not touch your balance (starting a pool's first epoch).
        return runStep(wallet, build, done ?? ledgerIdle(wallet.accountId), done && !curve ? opts : { ...opts, verify });
      },
      { success: typeof success === "function" ? () => success() : success, pending, reload, errorToast: false },
    ).then(finish);

  return { send, step, busy, error, setError };
}

/** Shown under a settle that is taking long, while the page keeps checking for it. */
export const SETTLE_LATE = "Arcium is taking longer than usual to settle this epoch. Nothing is lost: this page keeps checking and updates when it lands.";

/** Seconds as "~42 s" or "~3 min". */
export function approxSecs(s: number): string {
  if (s < 90) return `~${Math.max(0, Math.round(s))} s`;
  return `~${Math.round(s / 60)} min`;
}

/** Slots to seconds at Solana's ~400 ms target. */
export const slotsToSecs = (slots: bigint) => Number(slots) * 0.4;
