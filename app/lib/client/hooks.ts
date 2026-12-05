"use client";
// Data hooks: fetch sealed blobs, open them in the browser with the receipt key, and poll.
import { AccountSnapshot, ApprovalRequest, ExecutionReceipt, StrategyPayload, type StrategyStatus, aad } from "@shade/shared";
import { useCallback, useEffect, useState } from "react";
import { useApp } from "@/components/Providers";
import { type ApprovalStatus, api } from "./api";
import { readSetupStatus } from "./testnetSetup";

function usePolling<T>(load: (() => Promise<T>) | null, intervalMs: number): { data: T | null; error: string | null; reload: () => Promise<void> } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    if (!load) return;
    try {
      setData(await load());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [load]);
  useEffect(() => {
    if (!load) return;
    const first = setTimeout(() => void reload(), 0);
    const t = setInterval(() => void reload(), intervalMs);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [load, reload, intervalMs]);
  return { data, error, reload };
}

/**
 * Testnet mode: whether the agent's scoped keys and storage registrations are in place.
 * Reads the chain directly (not our own API), so it reflects reality rather than our records.
 * Only the keys whose enclave signature verified are checked.
 */
export function useTestnetSetup(rpcUrl: string) {
  const { accountId, enclave } = useApp();
  const keys = enclave?.agentFunctionKeys ?? [];
  const keyIds = keys.map((k) => k.publicKey).join(",");
  const load = useCallback(
    () => readSetupStatus(rpcUrl, accountId!, keys),
    // keys is rebuilt each render; key identity is what matters, not the array's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rpcUrl, accountId, keyIds],
  );
  return usePolling(accountId && keys.length ? load : null, 15_000);
}

export interface OpenedStrategy {
  id: string;
  status: StrategyStatus;
  kid: string;
  createdAt: number;
  updatedAt: number;
  payload: StrategyPayload | null;
}

export function useStrategies() {
  const { accountId, receiptKey } = useApp();
  const load = useCallback(async (): Promise<OpenedStrategy[]> => {
    const { strategies } = await api.strategies();
    return strategies.map((s) => {
      let payload: StrategyPayload | null = null;
      try {
        payload = receiptKey!.open(s.userEnvelope, aad.strategy(s.id, accountId!), StrategyPayload);
      } catch {
        // sealed to a key from another browser
      }
      return { id: s.id, status: s.status, kid: s.kid, createdAt: s.createdAt, updatedAt: s.updatedAt, payload };
    });
  }, [accountId, receiptKey]);
  return usePolling(accountId && receiptKey ? load : null, 15_000);
}

export function useSnapshot() {
  const { accountId, receiptKey } = useApp();
  const load = useCallback(async (): Promise<{ snapshot: AccountSnapshot | null; updatedAt: number | null }> => {
    const { snapshot } = await api.snapshot();
    if (!snapshot) return { snapshot: null, updatedAt: null };
    try {
      return { snapshot: receiptKey!.open(snapshot.envelope, aad.snapshot(accountId!), AccountSnapshot), updatedAt: snapshot.updatedAt };
    } catch {
      return { snapshot: null, updatedAt: snapshot.updatedAt };
    }
  }, [accountId, receiptKey]);
  return usePolling(accountId && receiptKey ? load : null, 10_000);
}

export function useReceipts() {
  const { accountId, receiptKey } = useApp();
  const load = useCallback(async () => {
    const { receipts } = await api.receipts();
    return receipts.flatMap((r) => {
      try {
        return [{ ...receiptKey!.open(r.envelope, aad.receipt(r.id), ExecutionReceipt), attestationHash: r.attestationHash }];
      } catch {
        return [];
      }
    });
  }, [receiptKey]);
  return usePolling(accountId && receiptKey ? load : null, 10_000);
}

export interface OpenedApproval {
  id: string;
  strategyId: string;
  status: ApprovalStatus;
  expiresAt: number;
  createdAt: number;
  request: ApprovalRequest | null;
}

export function useApprovals() {
  const { accountId, receiptKey } = useApp();
  const load = useCallback(async (): Promise<OpenedApproval[]> => {
    const { approvals } = await api.approvals();
    return approvals.map((a) => {
      let request: ApprovalRequest | null = null;
      try {
        request = receiptKey!.open(a.envelope, aad.approval(a.id), ApprovalRequest);
      } catch {
        // not readable in this browser
      }
      return { id: a.id, strategyId: a.strategyId, status: a.status, expiresAt: a.expiresAt, createdAt: a.createdAt, request };
    });
  }, [receiptKey]);
  return usePolling(accountId && receiptKey ? load : null, 5_000);
}
