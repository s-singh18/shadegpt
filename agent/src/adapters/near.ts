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

export async function nearRpc<T>(rpcUrl: string, method: string, params: unknown): Promise<T> {
  const r = await fetchJson<RpcResponse<T>>(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "shade", method, params }),
  });
  if (r.error || r.result === undefined) throw new Error(`NEAR RPC ${method}: ${r.error ? rpcErrorMessage(r.error) : "no result"}`);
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

/** True if publicKey is an access key of accountId (full access or function call). */
export async function hasAccessKey(rpcUrl: string, accountId: string, publicKey: string): Promise<boolean> {
  try {
    await nearRpc(rpcUrl, "query", { request_type: "view_access_key", finality: "final", account_id: accountId, public_key: publicKey });
    return true;
  } catch {
    return false;
  }
}
