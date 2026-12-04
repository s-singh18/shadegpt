// NEAR RPC: is this public key really an access key of this account?
import { getConfig } from "./config";

export async function hasAccessKey(accountId: string, publicKey: string): Promise<boolean> {
  try {
    const res = await fetch(getConfig().nearRpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "shade",
        method: "query",
        params: { request_type: "view_access_key", finality: "final", account_id: accountId, public_key: publicKey },
      }),
      signal: AbortSignal.timeout(8000),
    });
    const body = (await res.json()) as { result?: unknown; error?: unknown };
    return res.ok && body.result !== undefined && !body.error;
  } catch {
    return false;
  }
}
