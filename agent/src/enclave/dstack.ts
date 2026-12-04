// Minimal client for the dstack guest agent (Phala Cloud / dstack TEE), over its unix socket.
// Endpoints as used by @phala/dstack-sdk: POST /GetKey {path, purpose} and POST /GetQuote
// {report_data}. Confirm against the dstack version you deploy on.
import http from "node:http";

async function call<T>(socketPath: string, endpoint: string, body: unknown): Promise<T> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path: endpoint, method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }, timeout: 30_000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 500) >= 300) return reject(new Error(`dstack ${endpoint} → ${res.statusCode}`));
          try {
            resolve(JSON.parse(text) as T);
          } catch {
            reject(new Error(`dstack ${endpoint}: bad JSON`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`dstack ${endpoint}: timeout`)));
    req.on("error", reject);
    req.end(payload);
  });
}

/** A key derived by the TEE from the app's identity: same code, same key; anything else can't get it. */
export async function dstackGetKey(socketPath: string, path: string): Promise<string> {
  const r = await call<{ key: string }>(socketPath, "/GetKey", { path, purpose: "" });
  if (!/^[0-9a-f]{64,}$/i.test(r.key)) throw new Error("dstack GetKey: unexpected key format");
  return r.key.toLowerCase();
}

/** A TDX quote over the given 64-byte report_data (hex). */
export async function dstackGetQuote(socketPath: string, reportDataHex: string): Promise<string> {
  const r = await call<{ quote: string }>(socketPath, "/GetQuote", { report_data: reportDataHex });
  return r.quote.replace(/^0x/, "").toLowerCase();
}
