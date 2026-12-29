"use client";
// App-wide state: the wallet and session, the user's receipt key, and the enclave's verified
// attestation. Every screen that seals or opens data gets its keys from here.
import {
  type AgentKeyStatement,
  type AgentSolanaDelegateStatement,
  type AttestationReport,
  type AttestationVerdict,
  fromB64,
  verifyAgentKeyStatement,
} from "@shade/shared";
import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/client/api";
import { acceptSolanaDelegate, verifyEnclave } from "@/lib/client/enclave";
import { type ReceiptKey, receiptKey } from "@/lib/client/keystore";
import { SHADE_POOL, forgetLedgerKeys, restoreLedgerKey, unlockLedgerKey } from "@/lib/client/shadePool";
import { type Wallet, connectWallet, restoreWallet } from "@/lib/client/wallet";
import { isCancellation } from "@/lib/client/action";
import { toast } from "@/lib/client/toast";
import { Toaster } from "./Toaster";
import { WalletPicker } from "./WalletPicker";

export interface EnclaveState {
  report: AttestationReport;
  verdict: AttestationVerdict;
  updatedAt: number | null;
  /** The enclave-signed agent key for this account, verified against the attested identity. */
  agentKey: AgentKeyStatement | null;
  agentKeyValid: boolean;
  /**
   * The enclave's delegate key for this account's vault, or null unless the report attested AND
   * the statement verifies over (account, delegate). See acceptSolanaDelegate.
   *
   * Null is load-bearing. The delegate card names whatever key this carries as the vault's
   * trader, so it must refuse without a verified statement — otherwise our own server could name
   * a key of its own and trade the vault within its caps.
   */
  agentSolanaDelegate: AgentSolanaDelegateStatement | null;
}

interface AppState {
  ready: boolean;
  accountId: string | null;
  wallet: Wallet | null;
  deposits: "live" | "mock";
  receiptKey: ReceiptKey | null;
  enclave: EnclaveState | null;
  /** Encryption is allowed only to a verified enclave. */
  enclaveOk: boolean;
  enclavePubKey: Uint8Array | null;
  connecting: boolean;
  error: string | null;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /**
   * Re-fetch and re-verify the attestation. Polls call it bare: errors are swallowed and the last
   * verdict stays. `strict` is for a click the user is waiting on: a failed fetch throws, and the
   * current state comes back even when nothing changed, so the caller can report the verdict.
   */
  refreshEnclave(opts?: { strict?: boolean }): Promise<EnclaveState | null>;
  /** Ensure a wallet is connected for signing (after a reload the session may outlive it). */
  requireWallet(): Promise<Wallet>;
}

const Ctx = createContext<AppState | null>(null);

export function useApp(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useApp outside Providers");
  return v;
}

export function Providers({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [deposits, setDeposits] = useState<"live" | "mock">("mock");
  const [rkState, setRkState] = useState<{ accountId: string; key: ReceiptKey } | null>(null);
  const rk = rkState && rkState.accountId === accountId ? rkState.key : null;
  const [enclave, setEnclave] = useState<EnclaveState | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const walletAccountId = wallet?.accountId ?? null;

  // The last raw answer, so a poll that finds nothing new doesn't replace the state. Every consumer
  // of useApp() re-renders when that object changes, and the enclave is polled every 30 s.
  const lastEnclaveSig = useRef<string | null>(null);
  // The latest state, so a strict refresh that finds nothing new can still hand back the verdict.
  const enclaveRef = useRef<EnclaveState | null>(null);
  const refreshEnclave = useCallback(async (opts?: { strict?: boolean }): Promise<EnclaveState | null> => {
    try {
      const e = await api.enclave();
      const sig = JSON.stringify([e, accountId, walletAccountId]);
      if (sig === lastEnclaveSig.current) return enclaveRef.current;
      lastEnclaveSig.current = sig;
      if (!e.report) {
        enclaveRef.current = null;
        setEnclave(null);
        return null;
      }
      const verdict = verifyEnclave(e.report);
      const agentKeyValid = !!(e.agentKey && accountId && verifyAgentKeyStatement(e.agentKey, e.report.identityPubKey, accountId));
      const agentSolanaDelegate = acceptSolanaDelegate(e.agentSolanaDelegate, e.report, verdict, accountId, walletAccountId);
      const next: EnclaveState = {
        report: e.report,
        verdict,
        updatedAt: e.updatedAt,
        agentKey: e.agentKey,
        agentKeyValid,
        agentSolanaDelegate,
      };
      enclaveRef.current = next;
      setEnclave(next);
      return next;
    } catch (err) {
      if (opts?.strict) throw err;
      // keep the last verdict; the badge shows its age
      return enclaveRef.current;
    }
  }, [accountId, walletAccountId]);

  // Restore session + wallet on load.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const me = await api.me();
        if (cancelled) return;
        setDeposits(me.deposits);
        if (me.accountId) {
          setAccountId(me.accountId);
          void restoreLedgerKey(me.accountId);
          const w = await restoreWallet().catch(() => null);
          if (w && w.accountId === me.accountId) setWallet(w);
        } else {
          void forgetLedgerKeys(); // signed out, or the session expired
        }
      } catch (e) {
        setError((e as Error).message);
      } finally {
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!accountId) return;
    receiptKey(accountId).then(
      (key) => setRkState({ accountId, key }),
      (e: Error) => {
        setError(e.message);
        // Only Gate and Landing render `error`; on any other page this would fail silently.
        toast.push({ tone: "bad", title: "Couldn't set up this browser's key", body: e.message });
      },
    );
  }, [accountId]);

  useEffect(() => {
    const first = setTimeout(() => void refreshEnclave(), 0);
    const t = setInterval(() => void refreshEnclave(), 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [refreshEnclave]);

  const signInWith = useCallback(async (w: Wallet) => {
    const c = await api.challenge();
    const signed = await w.signMessage({ message: c.message, recipient: c.recipient, nonce: fromB64(c.nonce) });
    const r = await api.verify({ ...signed, nonce: c.nonce });
    setWallet(w);
    setAccountId(r.accountId);
    return r.accountId;
  }, []);

  // Open the private balance as part of connecting, so no page has to ask for it later.
  const unlockOnConnect = useCallback(async (w: Wallet) => {
    if (!SHADE_POOL || (await restoreLedgerKey(w.accountId))) return;
    try {
      await unlockLedgerKey(w);
    } catch (e) {
      const msg = (e as Error)?.message || String(e);
      // Still signed in: every page that needs the key has its own Unlock button.
      toast.push({ tone: "warn", title: "Private balance still locked", body: isCancellation(msg) ? "You can unlock it later." : msg });
    }
  }, []);

  const connect = useCallback(async () => {
    setConnecting(true);
    setError(null);
    try {
      const w = await connectWallet();
      const id = await signInWith(w);
      toast.push({ tone: "good", title: "Connected", body: id });
      await unlockOnConnect(w);
    } catch (e) {
      const msg = (e as Error)?.message || String(e);
      setError(msg);
      // The Header has no ErrorNote, so without a toast a failed connect there looks like nothing happened.
      toast.push(isCancellation(msg) ? { tone: "warn", title: "Cancelled", body: "Nothing was signed." } : { tone: "bad", title: "Couldn't connect", body: msg });
    } finally {
      setConnecting(false);
    }
  }, [signInWith, unlockOnConnect]);

  const disconnect = useCallback(async () => {
    await api.logout().catch(() => {});
    await wallet?.signOut().catch(() => {});
    await forgetLedgerKeys();
    setWallet(null);
    setAccountId(null);
  }, [wallet]);

  const requireWallet = useCallback(async () => {
    if (wallet) return wallet;
    const w = await connectWallet();
    if (accountId && w.accountId !== accountId) throw new Error(`Wallet is ${w.accountId}, but you're signed in as ${accountId}.`);
    setWallet(w);
    return w;
  }, [wallet, accountId]);

  const enclaveOk = !!enclave?.verdict.ok;
  // Keyed on the key's string, not the enclave object: refreshEnclave builds a new object every
  // poll, and a new Uint8Array each time would restart every polling hook that depends on it.
  const pubKeyB64 = enclave && enclaveOk ? enclave.report.enclavePubKey : null;
  const enclavePubKey = useMemo(() => (pubKeyB64 ? fromB64(pubKeyB64) : null), [pubKeyB64]);

  // Memoized so consumers (the home page included) only re-render when something they read changes.
  const value = useMemo<AppState>(
    () => ({
      ready,
      accountId,
      wallet,
      deposits,
      receiptKey: rk,
      enclave,
      enclaveOk,
      enclavePubKey,
      connecting,
      error,
      connect,
      disconnect,
      refreshEnclave,
      requireWallet,
    }),
    [ready, accountId, wallet, deposits, rk, enclave, enclaveOk, enclavePubKey, connecting, error, connect, disconnect, refreshEnclave, requireWallet],
  );
  return (
    <Ctx.Provider value={value}>
      {children}
      <WalletPicker />
      <Toaster />
    </Ctx.Provider>
  );
}
