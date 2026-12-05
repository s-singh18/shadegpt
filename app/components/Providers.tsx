"use client";
// App-wide state: the wallet and session, the user's receipt key, and the enclave's verified
// attestation. Every screen that seals or opens data gets its keys from here.
import { type AgentFunctionKeyStatement, type AgentKeyStatement, type AttestationReport, type AttestationVerdict, fromB64, verifyAgentFunctionKeyStatement, verifyAgentKeyStatement } from "@shade/shared";
import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/client/api";
import { verifyEnclave } from "@/lib/client/enclave";
import { type ReceiptKey, receiptKey } from "@/lib/client/keystore";
import { DEV_WALLET, type Wallet, connectSelector, devWallet, restoreSelector } from "@/lib/client/wallet";

export interface EnclaveState {
  report: AttestationReport;
  verdict: AttestationVerdict;
  updatedAt: number | null;
  /** The enclave-signed agent key for this account, verified against the attested identity. */
  agentKey: AgentKeyStatement | null;
  agentKeyValid: boolean;
  /**
   * Testnet mode: the enclave's scoped per-contract keys, filtered to those whose enclave
   * signature verifies over (account, receiver, key). An unverified one is dropped rather than
   * shown, so our own server cannot slip in a key of its own for the user to register.
   */
  agentFunctionKeys: AgentFunctionKeyStatement[];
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
  refreshEnclave(): Promise<void>;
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

  const refreshEnclave = useCallback(async () => {
    try {
      const e = await api.enclave();
      if (!e.report) {
        setEnclave(null);
        return;
      }
      const verdict = verifyEnclave(e.report);
      const agentKeyValid = !!(e.agentKey && accountId && verifyAgentKeyStatement(e.agentKey, e.report.identityPubKey, accountId));
      const agentFunctionKeys = accountId
        ? (e.agentFunctionKeys ?? []).filter((k) => verifyAgentFunctionKeyStatement(k, e.report!.identityPubKey, accountId))
        : [];
      setEnclave({ report: e.report, verdict, updatedAt: e.updatedAt, agentKey: e.agentKey, agentKeyValid, agentFunctionKeys });
    } catch {
      // keep the last verdict; the badge shows its age
    }
  }, [accountId]);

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
          const w = DEV_WALLET ? devWallet() : await restoreSelector().catch(() => null);
          if (w && w.accountId === me.accountId) setWallet(w);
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
      (e: Error) => setError(e.message),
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
  }, []);

  const connect = useCallback(async () => {
    setConnecting(true);
    setError(null);
    try {
      await signInWith(DEV_WALLET ? devWallet() : await connectSelector());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setConnecting(false);
    }
  }, [signInWith]);

  const disconnect = useCallback(async () => {
    await api.logout().catch(() => {});
    await wallet?.signOut().catch(() => {});
    setWallet(null);
    setAccountId(null);
  }, [wallet]);

  const requireWallet = useCallback(async () => {
    if (wallet) return wallet;
    const w = DEV_WALLET ? devWallet() : await connectSelector();
    if (accountId && w.accountId !== accountId) throw new Error(`Wallet is ${w.accountId}, but you're signed in as ${accountId}.`);
    setWallet(w);
    return w;
  }, [wallet, accountId]);

  const enclaveOk = !!enclave?.verdict.ok;
  const enclavePubKey = useMemo(() => (enclave && enclaveOk ? fromB64(enclave.report.enclavePubKey) : null), [enclave, enclaveOk]);

  const value: AppState = {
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
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
