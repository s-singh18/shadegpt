// NEAR JSON-RPC: view calls and the access-key check behind NEP-413 approvals.
import { fetchJson } from "./http";

interface RpcResponse<T> {
  result?: T;
  error?: { message?: string; cause?: { name?: string }; data?: unknown };
}

/**
 * NEAR puts the useful part of a rejection in `data` and a generic label in `cause.name`, so
 * reporting only the label turns every bad transaction into "INVALID_TRANSACTION". Include the
 * detail, capped: these strings come from our own calls and from contract panics, not user data.
 */
function rpcErrorMessage(error: NonNullable<RpcResponse<unknown>["error"]>): string {
  const label = error.cause?.name ?? error.message ?? "no result";
  if (error.data === undefined || error.data === null) return label;
  const detail = typeof error.data === "string" ? error.data : JSON.stringify(error.data);
  return detail && detail !== "{}" ? `${label}: ${detail.slice(0, 300)}` : label;
}

/**
 * A NEAR RPC rejection. `code` is the machine-readable `cause.name` (UNKNOWN_ACCOUNT,
 * TIMEOUT_ERROR, …), so callers branch on it rather than on message text. The message may embed
 * account ids from `data`: never log it, only the code.
 */
export class NearRpcError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "NearRpcError";
  }
}

/** The RPC's error code, if `e` is a NEAR RPC rejection. */
export function rpcErrorCode(e: unknown): string | null {
  return e instanceof NearRpcError ? e.code : null;
}

/**
 * Whether a failed RPC call leaves the request's fate unknown.
 *
 * Only a structured rejection from the node itself proves a transaction was never applied. A
 * provider's own timeout ("Request timeout on the free plan"), a gateway error or a dropped
 * connection does not: the node may have it already. Those arrive with no `cause.name`, so
 * matching on TIMEOUT_ERROR alone treats a landed swap as failed — and the model, told the trade
 * failed, proposes it again and trades twice.
 */
export function mayBeInFlight(e: unknown): boolean {
  return e instanceof NearRpcError ? e.code === null || e.code === "TIMEOUT_ERROR" : true;
}

export async function nearRpc<T>(rpcUrl: string, method: string, params: unknown, timeoutMs?: number): Promise<T> {
  const r = await fetchJson<RpcResponse<T>>(rpcUrl, {
    jsonErrors: true,
    ...(timeoutMs ? { timeoutMs } : {}),
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "shade", method, params }),
  });
  if (r.error || r.result === undefined) {
    throw new NearRpcError(`NEAR RPC ${method}: ${r.error ? rpcErrorMessage(r.error) : "no result"}`, r.error?.cause?.name ?? null);
  }
  return r.result;
}

export async function viewFunction<T>(rpcUrl: string, contractId: string, method: string, args: unknown): Promise<T> {
  const r = await nearRpc<{ result: number[] }>(rpcUrl, "query", {
    request_type: "call_function",
    finality: "final",
    account_id: contractId,
    method_name: method,
    args_base64: Buffer.from(JSON.stringify(args)).toString("base64"),
  });
  return JSON.parse(Buffer.from(r.result).toString("utf8")) as T;
}

/**
 * The account's NEP-141 balance in raw units. An unregistered account answers "0" on both testnet
 * tokens, and a token that panics instead of answering genuinely holds nothing for it, so both
 * read as 0. Anything else — a timeout, a rate limit, a 5xx — throws: an unread balance must never
 * be mistaken for an empty one by a caller deciding whether there is anything left to move.
 */
export async function ftBalanceRaw(rpcUrl: string, tokenId: string, accountId: string): Promise<bigint> {
  try {
    return BigInt(await viewFunction<string>(rpcUrl, tokenId, "ft_balance_of", { account_id: accountId }));
  } catch (e) {
    if (rpcErrorCode(e) === "CONTRACT_EXECUTION_ERROR") return 0n;
    throw e;
  }
}

/**
 * The account's native balance in yoctoNEAR, or null when the account does not exist.
 */
export async function nativeBalanceYocto(rpcUrl: string, accountId: string): Promise<bigint | null> {
  try {
    const a = await nearRpc<{ amount: string }>(rpcUrl, "query", { request_type: "view_account", finality: "final", account_id: accountId });
    return BigInt(a.amount);
  } catch (e) {
    if (rpcErrorCode(e) === "UNKNOWN_ACCOUNT") return null;
    throw e;
  }
}

/**
 * Which of `tokenIds` the account is NOT storage-registered on. A NEP-141 transfer to an
 * unregistered receiver fails, so checking first turns an opaque on-chain failure into something
 * the user can act on. Fails closed: an unreadable answer counts as unregistered.
 */
export async function unregisteredTokens(rpcUrl: string, accountId: string, tokenIds: readonly string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const id of new Set(tokenIds)) {
    try {
      const r = await viewFunction<{ total: string } | null>(rpcUrl, id, "storage_balance_of", { account_id: accountId });
      if (r === null) missing.push(id);
    } catch {
      missing.push(id);
    }
  }
  return missing;
}

interface AccessKeyListed {
  public_key: string;
  access_key: { permission: "FullAccess" | { FunctionCall: unknown } };
}

/**
 * The account's full-access keys, sorted, read at `finality: final` from EVERY endpoint in
 * `rpcUrls`, which must all agree. Returns null when every endpoint says the account does not
 * exist. Throws (fail closed) when any endpoint errors or they disagree.
 *
 * The answer decides whether the agent adds a key to a funded account and whether it may trade,
 * so one lying or stale RPC must not be able to decide it alone. Endpoints can briefly disagree
 * right after a change (different final heights); the caller simply retries next tick.
 * NEAR's view_access_key_list is not paginated: it returns every key.
 */
export async function fullAccessKeysQuorum(rpcUrls: readonly string[], accountId: string): Promise<string[] | null> {
  if (rpcUrls.length < 2) throw new NearRpcError("need at least two RPC endpoints to agree", "rpc_quorum");
  const answers = await Promise.all(
    rpcUrls.map(async (url) => {
      try {
        const r = await nearRpc<{ keys: AccessKeyListed[] }>(url, "query", {
          request_type: "view_access_key_list",
          finality: "final",
          account_id: accountId,
        });
        return r.keys
          .filter((k) => k.access_key.permission === "FullAccess")
          .map((k) => k.public_key)
          .sort();
      } catch (e) {
        if (rpcErrorCode(e) === "UNKNOWN_ACCOUNT") return null;
        throw new NearRpcError("RPC endpoint failed", "rpc_unavailable");
      }
    }),
  );
  const first = JSON.stringify(answers[0]);
  if (answers.some((a) => JSON.stringify(a) !== first)) throw new NearRpcError("RPC endpoints disagree", "rpc_disagreement");
  return answers[0]!;
}

/** True if publicKey is an access key of accountId (full access or function call). */
export async function hasAccessKey(rpcUrl: string, accountId: string, publicKey: string): Promise<boolean> {
  try {
    await nearRpc(rpcUrl, "query", { request_type: "view_access_key", finality: "final", account_id: accountId, public_key: publicKey });
    return true;
  } catch {
    return false;
  }
}
