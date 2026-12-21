"use client";
// Data hooks: fetch sealed blobs, open them in the browser with the receipt key, and poll.
import { AccountSnapshot, ApprovalRequest, ExecutionReceipt, StrategyPayload, type StrategyStatus, aad } from "@shade/shared";
import { useCallback, useSyncExternalStore } from "react";
import { useApp } from "@/components/Providers";
import { type ApprovalStatus, api } from "./api";
import { type ArchivedReceipt, archivedReceipts, syncMemory } from "./memory";
import { type PollState, pollState, reloadPoll, subscribePoll } from "./poll";
import { readAccountHoldings, readSetupStatus } from "./testnetSetup";

/**
 * Reads a resource that is polled once for the whole app: every hook with the same key shares one
 * timer and one request. A null key or load means "not yet", and nothing is fetched.
 */
function usePolling<T>(key: string | null, load: (() => Promise<T>) | null, intervalMs: number): { data: T | null; error: string | null; reload: () => Promise<void> } {
  const subscribe = useCallback(
    (onChange: () => void) => (key && load ? subscribePoll(key, load, intervalMs, onChange) : () => {}),
    [key, load, intervalMs],
  );
  const snapshot = useCallback(() => (key ? pollState<T>(key) : EMPTY_STATE), [key]);
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const reload = useCallback(async () => {
    if (key && load) await reloadPoll(key);
  }, [key, load]);
  return { data: state.data, error: state.error, reload };
}

const EMPTY_STATE: PollState<never> = { data: null, error: null };

/**
 * The poll keys, so an action can reload exactly what it changed (useAction's `reload`) and a
 * watcher can wait on it (watchUntil). Keep these in step with the hooks below.
 */
export const pollKeys = {
  setup: (accountId: string) => `setup:${accountId}`,
  holdings: (rpcUrl: string, accountId: string) => `holdings:${rpcUrl}:${accountId}`,
  strategies: (accountId: string) => `strategies:${accountId}`,
  snapshot: (accountId: string) => `snapshot:${accountId}`,
  receipts: (accountId: string) => `receipts:${accountId}`,
  approvals: (accountId: string) => `approvals:${accountId}`,
  withdraw: (accountId: string) => `withdraw:${accountId}`,
};

/**
 * Testnet mode: the agent's trading account's phase (unfunded / activating / active), whether your
 * recovery key is verified on it, its balance and storage registration. Reads the chain directly
 * (not our own API), so it reflects reality rather than our records.
 *
 * Returns null data until the enclave's trading-key statement has verified against an attested
 * report. That gate is the point: without it there is no account we are willing to show the
 * user, let alone ask them to fund.
 */
export function useTestnetSetup(rpcUrl: string) {
  const { accountId, enclave } = useApp();
  const key = enclave?.agentTradingKey ?? null;
  const load = useCallback(
    () => readSetupStatus(rpcUrl, accountId!, key!),
    // key is a fresh object each poll; its public key is what matters, not the object's identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rpcUrl, accountId, key?.publicKey],
  );
  return usePolling(accountId && key ? pollKeys.setup(accountId) : null, accountId && key ? load : null, 15_000);
}

/** Token balances and the NEAR price for a trading account that useTestnetSetup has verified. */
/** What one account holds on chain. Pass a null accountId to hold off until it is known. */
export function useAccountHoldings(rpcUrl: string, accountId: string | null) {
  const load = useCallback(() => readAccountHoldings(rpcUrl, accountId!), [rpcUrl, accountId]);
  return usePolling(accountId ? pollKeys.holdings(rpcUrl, accountId) : null, accountId ? load : null, 15_000);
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
  return usePolling(accountId && receiptKey ? pollKeys.strategies(accountId) : null, accountId && receiptKey ? load : null, 15_000);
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
  return usePolling(accountId && receiptKey ? pollKeys.snapshot(accountId) : null, accountId && receiptKey ? load : null, 10_000);
}

/**
 * Receipts, newest first: the server's recent ones merged with this browser's long-term archive,
 * so history the server has pruned still shows here. Each poll also syncs agent memory (archive,
 * acknowledge, upload digests). If local memory is unavailable, this falls back to the server's.
 */
export function useReceipts() {
  const { accountId, receiptKey, enclavePubKey, enclave } = useApp();
  const kid = enclave?.report.kid ?? null;
  const load = useCallback(async (): Promise<ArchivedReceipt[]> => {
    const { receipts } = await api.receipts();
    const fresh = receipts.flatMap((r) => {
      try {
        return [{ ...receiptKey!.open(r.envelope, aad.receipt(r.id), ExecutionReceipt), attestationHash: r.attestationHash }];
      } catch {
        return [];
      }
    });
    try {
      await syncMemory({ accountId: accountId!, fresh, enclave: enclavePubKey && kid ? { pubKey: enclavePubKey, kid } : null });
      const byId = new Map((await archivedReceipts(accountId!)).map((r) => [r.id, r]));
      for (const r of fresh) byId.set(r.id, r);
      return [...byId.values()].sort((a, b) => b.at - a.at);
    } catch {
      return fresh;
    }
  }, [accountId, receiptKey, enclavePubKey, kid]);
  return usePolling(accountId && receiptKey ? pollKeys.receipts(accountId) : null, accountId && receiptKey ? load : null, 10_000);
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
  return usePolling(accountId && receiptKey ? pollKeys.approvals(accountId) : null, accountId && receiptKey ? load : null, 5_000);
}

export type WithdrawStatus = Awaited<ReturnType<typeof api.withdrawStatus>>["withdrawal"];

/**
 * The account's withdrawal request, if one is open. The server deletes the row once the agent
 * reports it done, so pending -> null is how completion shows up.
 */
export function useWithdrawStatus(enabled = true) {
  const { accountId } = useApp();
  const load = useCallback(async (): Promise<{ withdrawal: WithdrawStatus }> => api.withdrawStatus(), []);
  return usePolling(accountId && enabled ? pollKeys.withdraw(accountId) : null, accountId && enabled ? load : null, 15_000);
}
