// fetch with a hard timeout and a response-size cap. Every outbound call from the enclave goes
// through this, so a slow or huge response can't stall a tick or flood memory.
export async function fetchJson<T = unknown>(
  url: string,
  init: RequestInit & { timeoutMs?: number; maxBytes?: number; jsonErrors?: boolean } = {},
): Promise<T> {
  const { timeoutMs = 8000, maxBytes = 2_000_000, jsonErrors = false, ...rest } = init;
  const res = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  // JSON-RPC servers (NEAR's included) send their structured error with a 4xx/5xx status, e.g.
  // TIMEOUT_ERROR as HTTP 408. jsonErrors reads that body instead of discarding it.
  if (!res.ok && !(jsonErrors && (res.headers.get("content-type") ?? "").includes("json"))) {
    throw new Error(`${new URL(url).host} → HTTP ${res.status}`);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("empty response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}
