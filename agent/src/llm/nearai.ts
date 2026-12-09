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
import { type AgentDecision, DECISION_JSON_SCHEMA, HOLD_ON_INVALID, type LlmAttestation, parseDecision } from "@shade/shared";
import type { AgentConfig } from "../config";
import { fetchJson } from "../adapters/http";
import { type PromptInput, buildMessages } from "./prompt";

export interface LlmResult {
  /** null when the model's output didn't parse: the caller holds and records llm_invalid. */
  decision: AgentDecision | null;
  attestation: LlmAttestation;
}

export interface DecisionModel {
  decide(input: PromptInput): Promise<LlmResult>;
}

/** How long a request may take. The old client set this on the OpenAI constructor; the NEAR AI
 * SDK has no client-level timeout, so it goes on each create() call instead. Without it a hung
 * request would stall the whole tick loop. */
const REQUEST_TIMEOUT_MS = 60_000;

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
    } satisfies Omit<OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming, "response_format">;
    // Both clients expose the same chat.completions.create: the SDK's surface is
    // Pick<OpenAI.Chat.Completions, "create">, so the body and the json_schema fallback below are
    // identical on either path. On the E2EE path this object is what gets encrypted.
    const completions = (this.secure ?? this.client)!.chat.completions;
    // A verified attestation must exist before the prompt is encrypted; it also tells us which
    // key we encrypted to, for the receipt. Cached by the SDK for 60 minutes.
    const verified = this.secure ? await this.verify() : null;
    const opts = { timeout: REQUEST_TIMEOUT_MS };
    let completion: OpenAI.Chat.Completions.ChatCompletion;
    try {
      completion = await completions.create(
        {
          ...base,
          response_format: { type: "json_schema", json_schema: { ...DECISION_JSON_SCHEMA, schema: { ...DECISION_JSON_SCHEMA.schema } } },
        },
        opts,
      );
    } catch (e) {
      // Some models don't support structured output: fall back to plain JSON mode once. A timeout
      // arrives as a bare Error with no status, so it is rethrown here rather than billed twice.
      if ((e as { status?: number }).status !== 400) throw e;
      completion = await completions.create({ ...base, response_format: { type: "json_object" } }, opts);
    }
    const text = completion.choices[0]?.message?.content ?? "";
    const attestation = this.secure
      ? await this.e2eeAttestation(completion.id, verified)
      : await this.signature(completion.id);
    return { decision: parseDecision(text), attestation };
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
      return (await this.secure!.verify(this.cfg.nearAi.model)) ?? null;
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
      provider: "near-ai",
      modelId: this.cfg.nearAi.model,
      chatId,
      signature: null,
      signingAddress: null,
      signedText: null,
      encrypted: true,
      modelPubKey: selected?.signingPublicKey ?? null,
      signatureKind: null,
      tcbStatus: selected?.tcbStatus ?? verified?.gateway.tcbStatus ?? null,
      responseVerified: null,
    };
    try {
      const r = await this.secure!.verifyResponse(chatId);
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
    const att: LlmAttestation = {
      provider: "near-ai", modelId: this.cfg.nearAi.model, chatId, signature: null, signingAddress: null, signedText: null,
      encrypted: false, modelPubKey: null, signatureKind: null, tcbStatus: null, responseVerified: null,
    };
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

/**
 * Dev stand-in. "rule": buy the first allowed non-USDC asset you hold none of, once fear is high,
 * then hold. Fear here means index < 50, or no fear signal at all. hold/swap/garbage force an outcome (tests).
 */
export class MockModel implements DecisionModel {
  constructor(private readonly mode: AgentConfig["mockLlm"]) {}

  async decide(input: PromptInput): Promise<LlmResult> {
    const attestation: LlmAttestation = {
      provider: "mock", modelId: "mock", chatId: null, signature: null, signingAddress: null, signedText: null,
      encrypted: false, modelPubKey: null, signatureKind: null, tcbStatus: null, responseVerified: null,
    };
    if (this.mode === "garbage") return { decision: null, attestation };
    const hold: AgentDecision = { ...HOLD_ON_INVALID, confidence: 0.6, reasoning: "Mock model: conditions not met." };
    if (this.mode === "hold") return { decision: hold, attestation };

    const fg = input.signals.find((s) => s.source === "fearGreed" && s.ok)?.values.index;
    const fearful = typeof fg !== "number" || fg < 50;
    const target = (["SOL", "ETH", "NEAR"] as const).find((a) => input.levers.allowedAssets.includes(a) && input.balances[a] === 0);
    const spendable = input.balances.USDC - input.levers.reserveFloorUsdc;
    if ((this.mode === "swap" || fearful) && target && spendable >= 10) {
      const amountUsd = Math.min(100, spendable);
      return {
        decision: {
          action: "SWAP",
          fromAsset: "USDC",
          toAsset: target,
          amountUsd,
          confidence: 0.7,
          thesisConditionsMet: [typeof fg === "number" ? `fear & greed at ${fg}` : "no sentiment data; starter position"],
          reasoning: `Mock model: opening a small ${target} position.`,
          memoryNote: `Opened a starter ${target} position from USDC.`,
        },
        attestation,
      };
    }
    return { decision: hold, attestation };
  }
}
