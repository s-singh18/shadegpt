"use client";
// Data hooks: fetch sealed blobs, open them in the browser with the receipt key, and poll.
import { AccountSnapshot, ApprovalRequest, ExecutionReceipt, StrategyPayload, type StrategyStatus, aad } from "@shade/shared";
import { useCallback, useSyncExternalStore } from "react";
import { SHADE_POOL, ledgerKeyFor, readLedger, readOldLedger, readPerpSlots, readPool, subscribeLedgerKey } from "./shadePool";
import type { PoolState } from "@shade/shared/shadePool";
import { loadCurvePool, readCurveLedger, readCurvePools, readHubMove, readWalletMints } from "./ammPools";
import { useApp } from "@/components/Providers";
import { type ApprovalStatus, api } from "./api";
import { type ArchivedReceipt, archivedReceipts, syncMemory } from "./memory";
import { readNotes } from "./notes";
import { EMPTY, pollState, reloadPoll, subscribePoll } from "./poll";
import { VAULT_PROGRAM_ID, readVault, readWalletHoldings } from "./solana";

/**
 * Reads a resource that is polled once for the whole app: every hook with the same key shares one
 * timer and one request. A null key or load means "not yet", and nothing is fetched.
 */
export function usePolling<T>(key: string | null, load: (() => Promise<T>) | null, intervalMs: number): { data: T | null; error: string | null; loaded: boolean; reload: () => Promise<void> } {
  const subscribe = useCallback(
    (onChange: () => void) => (key && load ? subscribePoll(key, load, intervalMs, onChange) : () => {}),
    [key, load, intervalMs],
  );
  const snapshot = useCallback(() => (key ? pollState<T>(key) : EMPTY), [key]);
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const reload = useCallback(async () => {
    if (key && load) await reloadPoll(key);
  }, [key, load]);
  return { data: state.data, error: state.error, loaded: state !== EMPTY, reload };
}

/**
 * The poll keys, so an action can reload exactly what it changed (useAction's `reload`) and a
 * watcher can wait on it (watchUntil). Keep these in step with the hooks below.
 */
export const pollKeys = {
  walletHoldings: (accountId: string) => `wallet-holdings:${accountId}`,
  addressHoldings: (address: string) => `address-holdings:${address}`,
  vault: (accountId: string) => `vault:${accountId}`,
  strategies: (accountId: string) => `strategies:${accountId}`,
  snapshot: (accountId: string) => `snapshot:${accountId}`,
  receipts: (accountId: string) => `receipts:${accountId}`,
  approvals: (accountId: string) => `approvals:${accountId}`,
  shadePool: () => "shade-pool",
  ledger: (accountId: string) => `shade-pool-ledger:${accountId}`,
  oldLedger: (pool: string, accountId: string) => `old-ledger:${pool}:${accountId}`,
  notes: (accountId: string) => `notes:${accountId}`,
  perpSlots: (accountId: string) => `perp-slots:${accountId}`,
  aiCredits: (accountId: string) => `ai-credits:${accountId}`,
  curvePools: () => "curve-pools",
  curvePool: (addr: string) => `curve-pool:${addr}`,
  hubMove: (pool: string) => `hub-move:${pool}`,
  curveLedger: (pool: string, accountId: string) => `curve-ledger:${pool}:${accountId}`,
  curveWallet: (pool: string, accountId: string) => `curve-wallet:${pool}:${accountId}`,
};

/** The shade_pool pool, its public reserves and the MXE key. Null key where shade_pool isn't deployed. */
export function useShadePool() {
  return usePolling(SHADE_POOL ? pollKeys.shadePool() : null, SHADE_POOL ? readPool : null, 6_000);
}

/** The signed-in account's ledger on shade_pool (still encrypted: open it with useLedgerKey). */
export function useLedger() {
  const { accountId } = useApp();
  const load = useCallback(() => readLedger(accountId!), [accountId]);
  const on = !!accountId && !!SHADE_POOL;
  return usePolling(on ? pollKeys.ledger(accountId!) : null, on ? load : null, 6_000);
}

/** The signed-in account's perps positions (still encrypted). Polled only while `on`: a pool with perps is on screen. */
export function usePerpSlots(on: boolean) {
  const { accountId } = useApp();
  const load = useCallback(() => readPerpSlots(accountId!), [accountId]);
  const go = on && !!accountId && !!SHADE_POOL;
  return usePolling(go ? pollKeys.perpSlots(accountId!) : null, go ? load : null, 3_000);
}

/** This tab's ledger key for the signed-in account, once unlocked or restored. */
export function useLedgerKey(): Uint8Array | null {
  const { accountId } = useApp();
  const get = useCallback(() => ledgerKeyFor(accountId), [accountId]);
  return useSyncExternalStore(subscribeLedgerKey, get, () => null);
}

/** Private transfers waiting for the signed-in account, and everybody's notes. Read once the balance is unlocked. */
export function useNotes() {
  const { accountId } = useApp();
  const key = useLedgerKey();
  const load = useCallback(() => readNotes(accountId!), [accountId]);
  const on = !!accountId && !!SHADE_POOL && !!key;
  return usePolling(on ? pollKeys.notes(accountId!) : null, on ? load : null, 20_000);
}

/** What the connected wallet holds on chain (SOL and each SPL asset). Read from the RPC directly. */
export function useWalletHoldings() {
  const { accountId } = useApp();
  const load = useCallback(() => readWalletHoldings(accountId!), [accountId]);
  return usePolling(accountId ? pollKeys.walletHoldings(accountId) : null, accountId ? load : null, 15_000);
}

/** What any one address holds on chain (an agent's own wallet, say). A null address polls nothing. */
export function useAddressHoldings(address: string | null) {
  const load = useCallback(() => readWalletHoldings(address!), [address]);
  return usePolling(address ? pollKeys.addressHoldings(address) : null, address ? load : null, 15_000);
}

/**
 * The signed-in account's vault: whether it exists, its delegate and caps, and its balances, read
 * from the chain rather than our API. Null key (nothing polled) where the program isn't deployed.
 */
export function useVault() {
  const { accountId } = useApp();
  const load = useCallback(() => readVault(accountId!), [accountId]);
  const on = !!accountId && !!VAULT_PROGRAM_ID;
  return usePolling(on ? pollKeys.vault(accountId!) : null, on ? load : null, 15_000);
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
  const load = useCallback(async (): Promise<{ snapshot: AccountSnapshot | null; updatedAt: number | null; unreadable: boolean }> => {
    const { snapshot } = await api.snapshot();
    if (!snapshot) return { snapshot: null, updatedAt: null, unreadable: false };
    try {
      return { snapshot: receiptKey!.open(snapshot.envelope, aad.snapshot(accountId!), AccountSnapshot), updatedAt: snapshot.updatedAt, unreadable: false };
    } catch {
      // Sealed to an earlier enclave key: there is a snapshot, but this browser can't open it.
      return { snapshot: null, updatedAt: snapshot.updatedAt, unreadable: true };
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

/** Every curve pool on shade_pool (found on chain). Empty where shade_pool isn't deployed. */
export function useCurvePools() {
  return usePolling(SHADE_POOL ? pollKeys.curvePools() : null, SHADE_POOL ? readCurvePools : null, 15_000);
}

/** One curve pool, by address. */
export function useCurvePool(addr: string) {
  const load = useCallback(() => loadCurvePool(addr), [addr]);
  return usePolling(SHADE_POOL ? pollKeys.curvePool(addr) : null, SHADE_POOL ? load : null, 6_000);
}

/** Whether this pool could move to the hub now. A null pool polls nothing. */
export function useHubMove(pool: string | null, state: Pick<PoolState, "priceSource" | "baseMint" | "quoteMint">) {
  const { priceSource, baseMint, quoteMint } = state;
  const load = useCallback(() => readHubMove({ priceSource, baseMint, quoteMint }), [priceSource, baseMint, quoteMint]);
  return usePolling(pool ? pollKeys.hubMove(pool) : null, pool ? load : null, 15_000);
}

/** The signed-in account's ledger on one curve pool (still encrypted: open it with useLedgerKey). */
export function useCurveLedger(pool: string) {
  const { accountId } = useApp();
  const load = useCallback(() => readCurveLedger(pool, accountId!), [pool, accountId]);
  const on = !!accountId && !!SHADE_POOL;
  return usePolling(on ? pollKeys.curveLedger(pool, accountId!) : null, on ? load : null, 6_000);
}

/** What the signed-in account left in a pool's own ledger from before the hub. A null pool polls nothing. */
export function useOldLedger(pool: string | null) {
  const { accountId } = useApp();
  const load = useCallback(() => readOldLedger(pool!, accountId!), [pool, accountId]);
  const on = !!pool && !!accountId && !!SHADE_POOL;
  return usePolling(on ? pollKeys.oldLedger(pool, accountId!) : null, on ? load : null, 15_000);
}

/** What the connected wallet holds of a curve pool's two mints, in base units: [base, quote]. */
export function useCurveWallet(pool: string, baseMint: string, quoteMint: string) {
  const { accountId } = useApp();
  const load = useCallback(() => readWalletMints(accountId!, [baseMint, quoteMint]), [accountId, baseMint, quoteMint]);
  return usePolling(accountId ? pollKeys.curveWallet(pool, accountId) : null, accountId ? load : null, 15_000);
}
