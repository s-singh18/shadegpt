// The decision model on a local OpenAI-compatible server: Ollama, LM Studio or mlx_lm.server on
// the developer's own machine. For trying open-weight and fine-tuned models against the real tick
// loop, not for production.
//
// Trust model: none. There is no TEE, no attestation and no response signature, so the receipt
// records the model id and nothing else. The prompt (thesis, balances, limits) is sent in cleartext,
// which is why readConfig accepts only a loopback LOCAL_BASE_URL, so the prompt never leaves the
// machine, and refuses ENGINE=local in production without ALLOW_DEV=1. Guardrails still run on the
// decision before anything is signed, as they do for every engine.
import OpenAI from "openai";
import { parseDecision } from "@shade/shared";
import type { AgentConfig } from "../config";
import { type DecisionModel, type DecisionRequest, type LlmResult, REQUEST_TIMEOUT_MS, blankAttestation, requestDecision } from "./model";
import { type PromptInput, buildMessages } from "./prompt";

export class LocalModel implements DecisionModel {
  private readonly client: OpenAI;

  constructor(private readonly cfg: AgentConfig) {
    this.client = new OpenAI({
      baseURL: cfg.local.baseUrl,
      apiKey: "local", // the SDK requires one; local servers ignore it
      maxRetries: 0, // a retry is a second, different decision
      timeout: REQUEST_TIMEOUT_MS,
      logLevel: "off", // never let SDK debug logging near a prompt
    });
  }

  async decide(input: PromptInput): Promise<LlmResult> {
    const base = {
      model: this.cfg.local.model,
      messages: buildMessages(input),
      temperature: 0,
      max_tokens: this.cfg.local.maxTokens,
    } satisfies DecisionRequest;
    const completion = await requestDecision(this.client.chat.completions, base);
    const attestation = blankAttestation("local", this.cfg.local.model, completion.id ?? null);
    const decision = parseDecision(completion.choices[0]?.message?.content ?? "");
    return decision ? { decision, attestation } : { decision, attestation, invalid: "unparseable" };
  }
}
