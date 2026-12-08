// The decision model. NEAR AI Cloud serves an OpenAI-compatible API from confidential GPUs and
// signs each response. We ask for that signature and put it in the receipt, so the user can tie
// a decision to an attested model run.
// Endpoints: POST {base}/chat/completions and GET {base}/signature/{chat_id}?model=&signing_algo=ecdsa.
// Confirm both against the NEAR AI Cloud docs for your model before going live.
import OpenAI from "openai";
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

export class NearAiModel implements DecisionModel {
  private readonly client: OpenAI;

  constructor(private readonly cfg: AgentConfig) {
    this.client = new OpenAI({
      baseURL: cfg.nearAi.baseUrl,
      apiKey: cfg.nearAi.apiKey,
      maxRetries: 0, // a retry is a second, different decision
      timeout: 60_000,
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
    let completion: OpenAI.Chat.Completions.ChatCompletion;
    try {
      completion = await this.client.chat.completions.create({
        ...base,
        response_format: { type: "json_schema", json_schema: { ...DECISION_JSON_SCHEMA, schema: { ...DECISION_JSON_SCHEMA.schema } } },
      });
    } catch (e) {
      // Some models don't support structured output: fall back to plain JSON mode once.
      if ((e as { status?: number }).status !== 400) throw e;
      completion = await this.client.chat.completions.create({ ...base, response_format: { type: "json_object" } });
    }
    const text = completion.choices[0]?.message?.content ?? "";
    return { decision: parseDecision(text), attestation: await this.signature(completion.id) };
  }

  private async signature(chatId: string): Promise<LlmAttestation> {
    const att: LlmAttestation = { provider: "near-ai", modelId: this.cfg.nearAi.model, chatId, signature: null, signingAddress: null, signedText: null };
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
    const attestation: LlmAttestation = { provider: "mock", modelId: "mock", chatId: null, signature: null, signingAddress: null, signedText: null };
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
