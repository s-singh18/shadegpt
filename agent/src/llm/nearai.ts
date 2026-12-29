// The decision model. NEAR AI Cloud serves an OpenAI-compatible API from confidential GPUs and
// signs each response, so a decision can be tied to an attested model run.
//
// Two paths:
//   e2ee (default) - @nearai/inference-sdk encrypts the whole request body to a quote-bound model
//     key (E2EE v4: X25519 -> HKDF-SHA256 -> XChaCha20-Poly1305). The gateway sees only routing
//     metadata: model, stream and two public keys. The key is taken from a verified TDX
//     attestation report and checked against the report's signer, so a substituted key fails.
//     Verification needs egress to api.trustedservices.intel.com and, when the model ships GPU
//     evidence, nras.attestation.nvidia.com.
//   plaintext - the old OpenAI-SDK path. The prompt (thesis, balances, limits) is visible to the
//     gateway, so readConfig refuses it in production without ALLOW_DEV=1.
//
// Limits worth knowing: there is no forward secrecy at the request level, because requests are
// encrypted to a long-lived model key, so compromise of that key exposes captured ciphertexts.
// KV-cache timing is only isolated if a per-session `cache_salt` goes inside the encrypted body;
// we don't send one yet (see ROADMAP).
import OpenAI from "openai";
import { InferenceClient } from "@nearai/inference-sdk/node";
import type { AttestationVerificationResult, VerifiedModelAttestation } from "@nearai/inference-sdk";
import { type LlmAttestation, parseDecision } from "@shade/shared";
import { usageOf } from "../credits";
import type { AgentConfig } from "../config";
import { fetchJson } from "../adapters/http";
import { type DecisionModel, type DecisionRequest, type LlmResult, REQUEST_TIMEOUT_MS, blankAttestation, requestDecision } from "./model";
import { type PromptInput, buildMessages } from "./prompt";

// The NEAR AI SDK has no client-level timeout, so REQUEST_TIMEOUT_MS goes on each create() call
// (requestDecision does that) rather than on the client. That isn't enough: the SDK's attestation
// fetches carry no abort signal, and on 2026-12-29 one hung with its socket open and stalled the
// whole tick loop. So every SDK call also runs under a hard deadline (withDeadline).

/** Attestation and response verification: a slow gateway must not hold the tick. */
export const VERIFY_DEADLINE_MS = 20_000;

/**
 * Rejects after `ms` if `p` hasn't settled. The underlying request isn't cancelled (the SDK takes no
 * signal for it), but the caller stops waiting: the strategy gets an error receipt and holds, and
 * the loop moves on.
 */
export function withDeadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

export class NearAiModel implements DecisionModel {
  /** Plaintext path only. */
  private readonly client: OpenAI | null;
  /** E2EE path only. Verifies attestation, encrypts the body, and signs for a receipt. */
  private readonly secure: InferenceClient | null;

  constructor(private readonly cfg: AgentConfig) {
    const policy = cfg.nearAi.requireUpToDateTcb ? { acceptedTcbStatuses: ["UpToDate"] as const } : undefined;
    this.secure = cfg.nearAi.e2ee
      ? new InferenceClient({
          baseUrl: cfg.nearAi.baseUrl,
          apiKey: cfg.nearAi.apiKey,
          e2ee: true,
          signingAlgo: "ed25519",
          // The SDK hardcodes maxRetries: 0 internally, which is what we want here anyway:
          // a retry is a second, different decision. It caches a verified attestation for 60
          // minutes by default, so this does not re-verify DCAP on every tick.
          ...(policy ? { modelVerification: { policy }, gatewayVerification: { policy } } : {}),
        })
      : null;
    this.client = cfg.nearAi.e2ee
      ? null
      : new OpenAI({
          baseURL: cfg.nearAi.baseUrl,
          apiKey: cfg.nearAi.apiKey,
          maxRetries: 0, // a retry is a second, different decision
          timeout: REQUEST_TIMEOUT_MS,
          logLevel: "off", // never let SDK debug logging near a prompt
        });
  }

  async decide(input: PromptInput): Promise<LlmResult> {
    const messages = buildMessages(input);
    // reasoning_effort matters a lot here: the Private TEE models are reasoning models, and
    // left unbounded they spend the whole max_tokens budget thinking and return a truncated
    // object, which parseDecision then rejects as invalid. "low" keeps reasoning to ~20 tokens.
    const base = {
      model: this.cfg.nearAi.model,
      messages,
      temperature: 0,
      max_tokens: this.cfg.nearAi.maxTokens,
      ...(this.cfg.nearAi.reasoningEffort ? { reasoning_effort: this.cfg.nearAi.reasoningEffort } : {}),
    } satisfies DecisionRequest;
    // Both clients expose the same chat.completions.create: the SDK's surface is
    // Pick<OpenAI.Chat.Completions, "create">, so the body and the json_schema fallback are
    // identical on either path. On the E2EE path this object is what gets encrypted.
    const raw = (this.secure ?? this.client)!.chat.completions;
    // On the E2EE path create() verifies attestation again before encrypting, so it gets a deadline
    // a little past its own request timeout.
    const completions: Pick<typeof raw, "create"> = this.secure
      ? { create: ((body: never, opts?: never) => withDeadline(raw.create(body, opts), REQUEST_TIMEOUT_MS + 5_000, "NEAR AI decision")) as typeof raw.create }
      : raw;
    // A verified attestation must exist before the prompt is encrypted; it also tells us which
    // key we encrypted to, for the receipt. Cached by the SDK for 60 minutes.
    const verified = this.secure ? await this.verify() : null;
    const completion = await requestDecision(completions, base);
    const text = completion.choices[0]?.message?.content ?? "";
    const attestation = this.secure
      ? await this.e2eeAttestation(completion.id, verified)
      : await this.signature(completion.id);
    const decision = parseDecision(text);
    const usage = usageOf(completion);
    return decision ? { decision, attestation, usage } : { decision, attestation, invalid: "unparseable", usage };
  }

  /**
   * Verify gateway and model attestation, for the receipt's record of which key we encrypted to.
   * Returns null instead of throwing because create() is the real gate: the SDK verifies again
   * before it encrypts, and if no attested model key exists it throws there. That is deliberate
   * and must not be softened — with no verified key there is nothing safe to encrypt to, and
   * falling back to plaintext would leak the very prompt this protects. The throw is contained
   * per strategy by loop.ts, which records an `error` receipt and holds.
   * Cached by the SDK for 60 minutes, so this is not a second round trip.
   */
  private async verify(): Promise<AttestationVerificationResult | null> {
    try {
      return (await withDeadline(this.secure!.verify(this.cfg.nearAi.model), VERIFY_DEADLINE_MS, "NEAR AI attestation")) ?? null;
    } catch {
      return null;
    }
  }

  /** The full verification record for the receipt: which attested key we encrypted to, the TCB
   * status behind it, and whether the response's signed receipt verified byte-for-byte. Never
   * throws — a failure marks the receipt, it does not lose the tick. */
  private async e2eeAttestation(chatId: string, verified: AttestationVerificationResult | null): Promise<LlmAttestation> {
    const selected: VerifiedModelAttestation | undefined = verified?.models.find(
      (m) => m.signer.signingAlgo === "ed25519" && m.signingPublicKey,
    );
    const att: LlmAttestation = {
      ...blankAttestation("near-ai", this.cfg.nearAi.model, chatId),
      encrypted: true,
      modelPubKey: selected?.signingPublicKey ?? null,
      tcbStatus: selected?.tcbStatus ?? verified?.gateway.tcbStatus ?? null,
    };
    try {
      const r = await withDeadline(this.secure!.verifyResponse(chatId), VERIFY_DEADLINE_MS, "NEAR AI response verification");
      const evidence = r.signatureKind === "provider_tee" ? r.attestations[0] : r.attestation;
      return {
        ...att,
        signature: r.signature.signature,
        signingAddress: r.signature.signer.signingAddress,
        signedText: r.signature.signedText,
        signatureKind: r.signatureKind,
        tcbStatus: evidence?.tcbStatus ?? att.tcbStatus,
        modelPubKey: (r.signatureKind === "provider_tee" ? r.attestations[0]?.signingPublicKey : undefined) ?? att.modelPubKey,
        responseVerified: true,
      };
    } catch {
      return { ...att, responseVerified: false };
    }
  }

  private async signature(chatId: string): Promise<LlmAttestation> {
    const att = blankAttestation("near-ai", this.cfg.nearAi.model, chatId);
    try {
      const url = `${this.cfg.nearAi.baseUrl}/signature/${encodeURIComponent(chatId)}?model=${encodeURIComponent(this.cfg.nearAi.model)}&signing_algo=ecdsa`;
      const s = await fetchJson<{ text?: string; signature?: string; signing_address?: string }>(url, {
        headers: { Authorization: `Bearer ${this.cfg.nearAi.apiKey}` },
        timeoutMs: 5000,
        maxBytes: 20_000,
      });
      return { ...att, signature: s.signature ?? null, signingAddress: s.signing_address ?? null, signedText: s.text ?? null };
    } catch {
      return att; // the decision stands; the receipt shows no signature
    }
  }
}
