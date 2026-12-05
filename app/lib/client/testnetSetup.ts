// The one-time on-chain setup that lets the agent trade on testnet for you.
//
// Two things must be true before the agent can swap:
//   1. Each contract it calls has a FunctionCall access key on YOUR account, held by the
//      enclave. A NEAR FunctionCall key permits exactly one receiver_id and a public key can
//      appear only once on an account, so there is one key per contract — not one key total.
//   2. Your account is storage-registered on both token contracts. An ft_transfer_call to an
//      unregistered account fails.
//
// Every key is added with allowance: null and an explicit method list, so the agent can swap
// and can never transfer NEAR out, add keys, or delete the account. Your own full-access key is
// untouched and stays in your wallet.
//
// This module reads current chain state first and only asks for what is missing, so a second
// run after a partial failure is safe.
import { TESTNET_TOKENS, type AgentFunctionKeyStatement } from "@shade/shared";

/** Methods the agent needs on each contract. Deliberately the shortest list that works. */
export const ALLOWED_METHODS: Record<string, string[]> = {
  [TESTNET_TOKENS.NEAR.tokenId]: ["near_deposit", "near_withdraw", "ft_transfer_call"],
  [TESTNET_TOKENS.USDC.tokenId]: ["ft_transfer_call"],
};
/** The exchange is only ever reached through a token's ft_transfer_call, but register it anyway
 *  so a future direct `swap` against an in-exchange deposit does not need a new key. */
export const REF_METHODS = ["swap"];

export const STORAGE_TOKENS = [TESTNET_TOKENS.NEAR.tokenId, TESTNET_TOKENS.USDC.tokenId];
/** NEP-145 minimum for a token account record; both tokens accept this. */
export const STORAGE_DEPOSIT_YOCTO = "1250000000000000000000";

export interface KeyStatus {
  receiverId: string;
  publicKey: string;
  /** Already present on the account, scoped to this receiver. */
  registered: boolean;
  /** Present but scoped to a different contract, or full access: a mismatch worth surfacing. */
  mismatch: string | null;
}

export interface SetupStatus {
  keys: KeyStatus[];
  storage: { tokenId: string; registered: boolean }[];
  ready: boolean;
}

interface AccessKeyListed {
  public_key: string;
  access_key: { permission: "FullAccess" | { FunctionCall: { receiver_id: string; method_names: string[] } } };
}

async function rpc<T>(rpcUrl: string, params: unknown): Promise<T> {
  const r = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "shade", method: "query", params }),
  });
  const j = (await r.json()) as { result?: T; error?: unknown };
  if (!j.result) throw new Error("NEAR RPC call failed");
  return j.result;
}

/** What still needs doing. Reads the chain, so it reflects reality rather than local state. */
export async function readSetupStatus(
  rpcUrl: string,
  accountId: string,
  agentKeys: AgentFunctionKeyStatement[],
): Promise<SetupStatus> {
  const [list, storage] = await Promise.all([
    rpc<{ keys: AccessKeyListed[] }>(rpcUrl, { request_type: "view_access_key_list", finality: "final", account_id: accountId }),
    Promise.all(
      STORAGE_TOKENS.map(async (tokenId) => {
        try {
          const r = await rpc<{ result: number[] }>(rpcUrl, {
            request_type: "call_function",
            finality: "final",
            account_id: tokenId,
            method_name: "storage_balance_of",
            args_base64: btoa(JSON.stringify({ account_id: accountId })),
          });
          const parsed = JSON.parse(new TextDecoder().decode(new Uint8Array(r.result))) as { total: string } | null;
          return { tokenId, registered: parsed !== null };
        } catch {
          return { tokenId, registered: false };
        }
      }),
    ),
  ]);

  const byKey = new Map(list.keys.map((k) => [k.public_key, k.access_key.permission]));
  const keys: KeyStatus[] = agentKeys.map((k) => {
    const permission = byKey.get(k.publicKey);
    if (!permission) return { receiverId: k.receiverId, publicKey: k.publicKey, registered: false, mismatch: null };
    if (permission === "FullAccess") {
      // Should never happen, and would be a serious over-grant: say so loudly.
      return { receiverId: k.receiverId, publicKey: k.publicKey, registered: false, mismatch: "full access" };
    }
    const actual = permission.FunctionCall.receiver_id;
    return {
      receiverId: k.receiverId,
      publicKey: k.publicKey,
      registered: actual === k.receiverId,
      mismatch: actual === k.receiverId ? null : `scoped to ${actual}`,
    };
  });

  return { keys, storage, ready: keys.length > 0 && keys.every((k) => k.registered) && storage.every((s) => s.registered) };
}

export interface SetupTransaction {
  receiverId: string;
  actions: { type: "AddKey"; publicKey: string; allowedReceiverId: string; methodNames: string[] }[] | { type: "FunctionCall"; methodName: string; args: object; deposit: string }[];
}

/**
 * The transactions still needed, in order. AddKey and storage_deposit cannot share a
 * transaction: a NEAR transaction has one receiver_id, AddKey targets your own account, and
 * each storage_deposit targets its token contract.
 */
export function planSetup(accountId: string, status: SetupStatus): SetupTransaction[] {
  const out: SetupTransaction[] = [];
  const missingKeys = status.keys.filter((k) => !k.registered);
  if (missingKeys.length) {
    out.push({
      receiverId: accountId,
      actions: missingKeys.map((k) => ({
        type: "AddKey" as const,
        publicKey: k.publicKey,
        allowedReceiverId: k.receiverId,
        methodNames: ALLOWED_METHODS[k.receiverId] ?? REF_METHODS,
      })),
    });
  }
  for (const s of status.storage) {
    if (s.registered) continue;
    out.push({
      receiverId: s.tokenId,
      actions: [{ type: "FunctionCall" as const, methodName: "storage_deposit", args: { account_id: accountId, registration_only: true }, deposit: STORAGE_DEPOSIT_YOCTO }],
    });
  }
  return out;
}
