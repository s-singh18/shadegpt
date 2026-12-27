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

// The agent image ships only the esbuild bundle, so the SDK is imported statically (esbuild inlines
// it) rather than resolved at runtime. The ./runtime subpath resolves to the Node build. Field names
// below come from the package's own types (ConnectAciOptions, AciConnection, VerifiedAciIdentity,
// WorkloadKeyset, Verdict), so a drift in the SDK is a typecheck error here, caught before release.
import { connectAci } from "@phala/aci-verifier/runtime";

// Not yet confirmed against a live gateway: the keyset→E2EE-key extraction and the
// verifyReceipt(id)→verdict mapping below are typed, but one live tick must still prove a verified
// receipt before PHALA_E2EE is turned up. A throw here only holds trading; it never lets an
// unverified response through.
export const connectPhalaAci: AciConnect = async (o) => {
  // `apiKey` is sent as a bearer header by phala.ts on each request, not at connect time: the SDK's
  // connect only establishes and attests the pinned channel. An attestation failure throws an
  // AciConnectionError, so a returned connection is already verified (VerifiedAciIdentity).
  const aci = await connectAci({
    baseURL: o.baseURL,
    serving: { requireVerified: true, requireReceipt: true },
    ...(o.acceptedComposeHashes.length ? { policy: { acceptedComposeHashes: o.acceptedComposeHashes } } : {}),
  });
  const { identity } = aci;
  const keyset = identity.keyset;

  // Only from the keyset the verifier attested (identity.keyset), never from service capabilities,
  // which the quote does not cover (E2EE spec §10.1). Entries that are not 32-byte X25519 keys are
  // skipped by normalizeX25519Hex.
  const e2eeKeys: E2eeKey[] = (keyset?.e2ee_public_keys ?? []).flatMap((k) => {
    const publicKey = normalizeX25519Hex(k.public_key);
    return publicKey && k.algo ? [{ keyId: k.key_id ?? "", algo: k.algo, publicKey }] : [];
  });

  return {
    baseURL: aci.baseURL,
    fetch: aci.fetch as typeof globalThis.fetch,
    keysetDigest: identity.workloadKeysetDigest,
    composeHash: identity.composeHash ?? null,
    tcbStatus: null,
    // The SDK pins a fixed keyset per connection; phala.ts reconnects before expiry.
    notAfter: typeof identity.expiresAt === "number" ? identity.expiresAt : null,
    e2eeKeys,
    async verifyReceiptSignature(receipt) {
      // Re-verify the gateway's recorded receipt for this id (phala.ts cross-checks the body hashes
      // on the receipt it fetched separately). A missing receipt or any verification error is a
      // failure, not a throw, so the caller holds rather than crashing.
      try {
        const audit = await aci.verifyReceipt(receipt.receipt_id);
        return audit.transcript.verdict.verified === true;
      } catch {
        return false;
      }
    },
    async close() {
      await aci.close();
    },
  };
};
