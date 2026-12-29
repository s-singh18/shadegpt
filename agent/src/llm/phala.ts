// The decision model on Phala Confidential AI: an OpenAI-compatible API served from TEEs, whose
// gateway signs a receipt for every response.
//
// Trust model, and how it differs from NEAR AI E2EE: the prompt travels over TLS pinned to the
// key in the gateway's verified attestation (phalaAci.ts), and TLS terminates INSIDE that gateway
// TEE, so the gateway sees the plaintext prompt. It forwards it to the model's TEE over an
// attested upstream session. Only attested TEEs ever see plaintext, but the gateway is one of them.
// That is why we pin its compose hash (PHALA_COMPOSE_HASHES) and why every response must carry a
// receipt proving the upstream model TEE was verified.
//
// PHALA_E2EE (off by default): additionally field-encrypt every message, and require the reply's
// content encrypted back, under Phala's ACI E2EE (packages/shared/src/phalaE2ee.ts) to the key in
// the gateway's attested keyset. That keeps the prompt out of anything in front of the enclave that
// could see inside TLS (a terminating proxy, the API's request handling), and with v2.1 nothing on
// the path can read the reply or alter the request. It still decrypts inside the gateway TEE, not
// the model's: it narrows who sees plaintext to that one attested gateway, it does not remove it.
// With E2EE on, no usable attested key means decide() throws and nothing is sent; a reply that is
// not encrypted, or does not verify, throws too. There is no fallback to plaintext.
//
// Fail closed, twice over:
//   - No verified connection to the gateway: decide() throws. loop.ts contains that to the one
//     strategy, writes an `error` receipt and holds. The prompt is never sent unpinned.
//   - The response's receipt fails any check below: the decision is discarded (decision: null,
//     invalid: "unverified") and the strategy holds, even if the output parsed. Stricter than the
//     NEAR path, which marks an unverified receipt but still acts on it.
import OpenAI from "openai";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { type E2eeKey, type E2eeRequestContext, type E2eeVersion, type LlmAttestation, decryptChatResponse, encryptChatRequest, parseDecision, selectE2eeKey } from "@shade/shared";
import { usageOf } from "../credits";
import type { AgentConfig } from "../config";
import { type DecisionModel, type DecisionRequest, type LlmResult, REQUEST_TIMEOUT_MS, blankAttestation, requestDecision } from "./model";
import { type AciConnect, type AciReceipt, type AciSession, connectPhalaAci } from "./phalaAci";
import { type PromptInput, buildMessages } from "./prompt";

const RECEIPT_TIMEOUT_MS = 5_000;
const RECEIPT_MAX_BYTES = 200_000;
/** Re-attest at least this often even if the keyset hasn't expired, as the NEAR SDK does. */
const MAX_SESSION_AGE_MS = 60 * 60_000;
/** Reconnect this long before the attested keyset expires, so no request races the expiry. */
const EXPIRY_MARGIN_MS = 60_000;

/** The exact bytes sent and received, which the receipt's body hashes must match. */
interface Capture {
  request: Uint8Array | null;
  response: Uint8Array | null;
  receiptId: string | null;
}

export interface ReceiptCheck {
  ok: boolean;
  /** What failed, for tests and debugging. Never logged: it is not secret, but keep logs to counts. */
  failures: string[];
  upstreamSessionId: string | null;
  upstreamVerified: boolean;
}

const hashOf = (b: Uint8Array) => `sha256:${bytesToHex(sha256(b))}`;

/**
 * Check a receipt against what we actually sent and received (ACI spec §9.1-9.3): the signature,
 * the protocol version, that it names the keyset we attested, that its body hashes are of our exact
 * request and response bytes, the model, and that the gateway verified the upstream model TEE.
 */
export async function checkReceipt(receipt: AciReceipt, session: AciSession, capture: Capture, model: string): Promise<ReceiptCheck> {
  const failures: string[] = [];
  const events = Array.isArray(receipt.event_log) ? receipt.event_log : [];
  const event = (type: string) => events.find((e) => e?.type === type);

  if (!(await session.verifyReceiptSignature(receipt))) failures.push("signature");
  if (receipt.api_version !== "aci/1") failures.push("api_version");
  if (receipt.workload_keyset_digest !== session.keysetDigest) failures.push("keyset_digest");
  if (receipt.model !== model) failures.push("model");
  if (!capture.request || event("request.received")?.body_hash !== hashOf(capture.request)) failures.push("request_hash");
  if (!capture.response || event("response.returned")?.body_hash !== hashOf(capture.response)) failures.push("response_hash");

  // Every upstream hop the receipt records must have verified, and at least one must exist.
  const upstream = events.filter((e) => e?.type === "upstream.verified");
  const upstreamVerified = upstream.length > 0 && upstream.every((e) => e.result === "verified" && e.required === true);
  if (!upstreamVerified) failures.push("upstream");
  const upstreamSessionId = upstream.find((e) => typeof e.session_id === "string")?.session_id ?? null;

  return { ok: failures.length === 0, failures, upstreamSessionId, upstreamVerified };
}

/** Wrap the pinned fetch to keep the exact request and response bytes for the receipt check. */
function capturing(f: typeof globalThis.fetch, c: Capture): typeof globalThis.fetch {
  return async (input, init) => {
    const body = init?.body;
    c.request =
      typeof body === "string" ? utf8ToBytes(body)
      : body instanceof Uint8Array ? body
      : body instanceof ArrayBuffer ? new Uint8Array(body)
      : null; // any other body shape can't be hashed, so the receipt check fails closed
    const res = await f(input, init);
    c.response = new Uint8Array(await res.clone().arrayBuffer());
    c.receiptId = res.headers.get("x-receipt-id");
    return res;
  };
}

/**
 * Wrap the channel so every chat request is E2EE-encrypted to the attested gateway key and every
 * reply is checked and decrypted before the OpenAI SDK sees it. Sits outside `capturing`, so the
 * receipt check still hashes the exact encrypted response bytes. Any failure throws: the SDK then
 * raises, decide() throws and the strategy holds.
 */
function encrypting(
  f: typeof globalThis.fetch,
  sel: { version: E2eeVersion; key: E2eeKey },
  state: { ctx: E2eeRequestContext | null },
  now: () => number,
): typeof globalThis.fetch {
  return async (input, init) => {
    if (typeof init?.body !== "string") throw new Error("Phala E2EE: request body is not JSON text");
    // Fresh client key, nonce and request secret per call, so the json_object retry is its own request.
    const req = encryptChatRequest(JSON.parse(init.body) as Record<string, unknown>, sel, now());
    state.ctx = req.ctx;
    const headers = new Headers(init.headers);
    for (const [k, v] of Object.entries(req.headers)) headers.set(k, v);
    const res = await f(input, { ...init, body: req.body, headers });
    // Error bodies carry no model output and are unauthenticated: hand them on, the SDK raises.
    if (!res.ok) return res;
    const plain = decryptChatResponse(JSON.parse(await res.text()) as unknown, req.ctx, res.headers);
    const out = new Headers(res.headers);
    out.delete("content-length");
    out.delete("content-encoding");
    return new Response(JSON.stringify(plain), { status: res.status, statusText: res.statusText, headers: out });
  };
}

export class PhalaModel implements DecisionModel {
  private session: AciSession | null = null;
  private connectedAt = 0;
  private connecting: Promise<AciSession> | null = null;

  constructor(
    private readonly cfg: AgentConfig,
    private readonly connect: AciConnect = connectPhalaAci,
    private readonly now: () => number = Date.now,
  ) {}

  async decide(input: PromptInput): Promise<LlmResult> {
    const { phala } = this.cfg;
    const session = await this.connection();
    const capture: Capture = { request: null, response: null, receiptId: null };
    const sel = phala.e2ee === "off" ? null : selectE2eeKey(session.e2eeKeys, phala.e2ee);
    if (phala.e2ee !== "off" && !sel) {
      throw new Error(`PHALA_E2EE=${phala.e2ee}: the gateway's attested keyset lists no usable E2EE key, so nothing was sent`);
    }
    const e2ee: { ctx: E2eeRequestContext | null } = { ctx: null };
    const channel = capturing(session.fetch, capture);
    const client = new OpenAI({
      baseURL: session.baseURL,
      apiKey: phala.apiKey,
      fetch: sel ? encrypting(channel, sel, e2ee, this.now) : channel,
      maxRetries: 0, // a retry is a second, different decision
      timeout: REQUEST_TIMEOUT_MS,
      logLevel: "off", // never let SDK debug logging near a prompt
    });
    const base: DecisionRequest = {
      model: phala.model,
      messages: buildMessages(input),
      temperature: 0,
      max_tokens: phala.maxTokens,
      ...(phala.reasoningEffort ? { reasoning_effort: phala.reasoningEffort } : {}),
      // Route only to providers that keep no copy of the prompt. Not an OpenAI field.
      ...(phala.zdr ? ({ provider: { zdr: true } } as object) : {}),
    };

    let completion: OpenAI.Chat.Completions.ChatCompletion;
    try {
      completion = await requestDecision(client.chat.completions, base);
    } catch (e) {
      // No HTTP status means the channel itself failed (a TLS pin mismatch, a reset): re-attest
      // next tick rather than reuse it. An HTTP error from the gateway leaves the session sound.
      if ((e as { status?: number }).status === undefined) this.drop();
      throw e;
    }
    // Under E2EE the receipt's request hash covers the body as the gateway restored it after
    // decrypting (E2EE spec §8), not the ciphertext we sent. The response hash stays the wire bytes.
    if (sel) capture.request = e2ee.ctx ? utf8ToBytes(e2ee.ctx.restoredBody) : null;

    // Billed whether or not the receipt verifies below.
    const usage = usageOf(completion);
    const att: LlmAttestation = {
      ...blankAttestation("phala", phala.model, completion.id),
      encrypted: sel !== null,
      modelPubKey: sel?.key.publicKey ?? null,
      e2eeVersion: sel?.version ?? null,
      signatureKind: "gateway",
      tcbStatus: session.tcbStatus,
      keysetDigest: session.keysetDigest,
      composeHash: session.composeHash,
      receiptId: capture.receiptId,
      responseVerified: false,
    };
    const receipt = await this.fetchReceipt(session, capture.receiptId ?? completion.id);
    if (!receipt) return { decision: null, attestation: att, invalid: "unverified", usage };

    const check = await checkReceipt(receipt, session, capture, phala.model);
    const attestation: LlmAttestation = {
      ...att,
      receiptId: receipt.receipt_id ?? att.receiptId,
      signature: receipt.signature ?? null,
      signingAddress: receipt.key_id ?? null,
      upstreamSessionId: check.upstreamSessionId,
      upstreamVerified: check.upstreamVerified,
      responseVerified: check.ok,
    };
    if (!check.ok) return { decision: null, attestation, invalid: "unverified", usage };

    const decision = parseDecision(completion.choices[0]?.message?.content ?? "");
    return decision ? { decision, attestation, usage } : { decision, attestation, invalid: "unparseable", usage };
  }

  /** The signed receipt, over the same pinned channel. null if it can't be fetched or read. */
  private async fetchReceipt(session: AciSession, id: string): Promise<AciReceipt | null> {
    try {
      const res = await session.fetch(`${session.baseURL}/aci/receipts/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${this.cfg.phala.apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(RECEIPT_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const text = await res.text();
      if (text.length > RECEIPT_MAX_BYTES) return null;
      const r = JSON.parse(text) as AciReceipt;
      return r && typeof r === "object" ? r : null;
    } catch {
      return null;
    }
  }

  /** A verified gateway session: reused until it ages out or its keyset nears expiry. */
  private async connection(): Promise<AciSession> {
    const now = this.now();
    const s = this.session;
    if (s && now - this.connectedAt < MAX_SESSION_AGE_MS && (s.notAfter === null || s.notAfter - EXPIRY_MARGIN_MS > now)) return s;
    this.drop();
    this.connecting ??= this.connect({
      baseURL: this.cfg.phala.baseUrl,
      apiKey: this.cfg.phala.apiKey,
      acceptedComposeHashes: this.cfg.phala.composeHashes,
    }).finally(() => {
      this.connecting = null;
    });
    const fresh = await this.connecting;
    this.session = fresh;
    this.connectedAt = this.now();
    return fresh;
  }

  private drop(): void {
    const s = this.session;
    this.session = null;
    if (s) void s.close().catch(() => {});
  }
}
