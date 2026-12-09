// The one place that touches Phala's verifier SDK (@phala/aci-verifier). Everything the Phala
// engine needs from it is narrowed to AciSession below, so phala.ts is testable with a fake and a
// change in the SDK's shape is fixed here alone.
//
// What the SDK does for us, per Phala's docs: fetches the gateway's attestation with a fresh nonce,
// verifies the TDX quote against Intel DCAP collateral, recomputes the workload keyset digest (RFC
// 8785 JCS), checks the nonce binding, the keyset expiry and the measured compose hash (and, given
// acceptedComposeHashes, that it is on our allowlist), then pins TLS to the attested SPKI. Its
// fetch only ever talks to that gateway. It does NOT verify per-response receipts: phala.ts does.
//
// FAIL CLOSED. This file was written against Phala's published docs before the package could be
// installed here, so field names below are taken from the docs, not from the package's types.
// Anything this mapping cannot find throws, and a throw from connect() makes the agent hold for
// that tick. A wrong guess can only stop trading; it can never let an unverified response through.
// Once the package is installed: switch to a static import and replace the lookups with its types.

import { type E2eeKey, normalizeX25519Hex } from "@shade/shared";

/** A receipt as GET /v1/aci/receipts/{id} returns it (ACI spec §9). */
export interface AciReceipt {
  api_version: string;
  receipt_id: string;
  chat_id: string | null;
  workload_keyset_digest: string;
  model: string | null;
  endpoint: string;
  method: string;
  served_at: number;
  event_log: AciEvent[];
  key_id: string;
  signature: string;
}

export interface AciEvent {
  type: string;
  body_hash?: string;
  result?: string;
  required?: boolean;
  session_id?: string;
  model_id?: string;
  reason?: string;
}

/** A verified connection to Phala's attested gateway. */
export interface AciSession {
  /** Base URL to send requests to (…/v1). */
  baseURL: string;
  /** fetch pinned to the attested gateway's TLS key. Use it only for this gateway. */
  fetch: typeof globalThis.fetch;
  /** sha256:… digest of the attested workload keyset. Receipts must name this digest. */
  keysetDigest: string;
  composeHash: string | null;
  tcbStatus: string | null;
  /** When the attested keyset expires, ms since epoch. Reconnect after this. */
  notAfter: number | null;
  /**
   * X25519 E2EE keys from the VERIFIED keyset (workload_keyset.e2ee_public_keys). The quote binds
   * the keyset digest, so these are attested. Empty when none could be read: with PHALA_E2EE on,
   * the engine then sends nothing.
   */
  e2eeKeys: E2eeKey[];
  /** Check a receipt's signature against the attested receipt-signing keys. Never throws. */
  verifyReceiptSignature(receipt: AciReceipt): Promise<boolean>;
  close(): Promise<void>;
}

export interface AciConnectOptions {
  baseURL: string;
  apiKey: string;
  /** sha256:… compose hashes to accept. Empty accepts any compose the quote measures. */
  acceptedComposeHashes: string[];
}

export type AciConnect = (o: AciConnectOptions) => Promise<AciSession>;

// A non-literal specifier keeps the build and typecheck independent of the package until it is
// installed; at runtime a missing package is a clear, fail-closed error.
const SDK_RUNTIME = "@phala/aci-verifier/runtime";

type Loose = Record<string, unknown> | undefined;
const obj = (v: unknown): Loose => (v && typeof v === "object" ? (v as Record<string, unknown>) : undefined);
const str = (...vs: unknown[]): string | null => (vs.find((v) => typeof v === "string" && v.length > 0) as string | undefined) ?? null;

export const connectPhalaAci: AciConnect = async (o) => {
  let mod: { connectAci?: (opts: unknown) => Promise<unknown> };
  try {
    mod = await import(/* @vite-ignore */ SDK_RUNTIME);
  } catch {
    throw new Error("ENGINE=phala needs @phala/aci-verifier: pnpm --filter @shade/agent add @phala/aci-verifier");
  }
  if (typeof mod.connectAci !== "function") throw new Error("@phala/aci-verifier: connectAci not found");

  const aci = obj(
    await mod.connectAci({
      baseURL: o.baseURL,
      apiKey: o.apiKey,
      serving: { requireVerified: true, requireReceipt: true },
      ...(o.acceptedComposeHashes.length ? { policy: { acceptedComposeHashes: o.acceptedComposeHashes } } : {}),
    }),
  );
  const identity = obj(aci?.identity);
  const transcript = obj(identity?.transcript);
  if (obj(transcript?.verdict)?.verified !== true) throw new Error("Phala gateway attestation did not verify");

  const fetchFn = aci?.fetch;
  if (typeof fetchFn !== "function") throw new Error("@phala/aci-verifier: no pinned fetch on the connection");
  const keyset = obj(identity?.workloadKeyset) ?? obj(transcript?.workloadKeyset);
  const keysetDigest = str(identity?.keysetDigest, identity?.workloadKeysetDigest, transcript?.keysetDigest, transcript?.workloadKeysetDigest);
  if (!keysetDigest) throw new Error("@phala/aci-verifier: attested keyset digest not found on the connection");
  const notAfterRaw = keyset?.not_after ?? keyset?.notAfter ?? identity?.notAfter;
  const notAfter = typeof notAfterRaw === "number" ? notAfterRaw * (notAfterRaw < 1e12 ? 1000 : 1) : typeof notAfterRaw === "string" ? Date.parse(notAfterRaw) || null : null;

  // Only from the keyset the verifier attested. Never from service_capabilities, which the quote
  // does not cover (E2EE spec §10.1). Entries that are not 32-byte X25519 keys are skipped.
  const rawKeys = keyset?.e2ee_public_keys ?? keyset?.e2eePublicKeys;
  const e2eeKeys: E2eeKey[] = (Array.isArray(rawKeys) ? rawKeys : []).flatMap((k) => {
    const e = obj(k);
    const publicKey = normalizeX25519Hex(e?.public_key ?? e?.publicKey);
    const algo = str(e?.algo);
    return publicKey && algo ? [{ keyId: str(e?.key_id, e?.keyId) ?? "", algo, publicKey }] : [];
  });

  const verifyReceipt = aci?.verifyReceipt;
  const close = aci?.close;
  return {
    baseURL: str(aci?.baseURL) ?? o.baseURL,
    fetch: (fetchFn as typeof globalThis.fetch).bind(aci),
    keysetDigest,
    composeHash: str(identity?.composeHash, transcript?.composeHash),
    tcbStatus: str(identity?.tcbStatus, transcript?.tcbStatus, obj(transcript?.verdict)?.tcbStatus),
    notAfter,
    e2eeKeys,
    async verifyReceiptSignature(receipt) {
      if (typeof verifyReceipt !== "function") return false;
      try {
        const r: unknown = await verifyReceipt.call(aci, receipt);
        if (r === true) return true;
        const v = obj(r);
        return v?.verified === true || v?.ok === true || v?.valid === true;
      } catch {
        return false;
      }
    },
    async close() {
      if (typeof close === "function") await close.call(aci);
    },
  };
};
