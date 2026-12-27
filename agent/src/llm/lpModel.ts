// The LP decision model (LP_ENGINE=model): dev-only, on a local OpenAI-compatible server
// (ENGINE=local, loopback only, so the prompt never leaves the machine). It follows the user's LP
// thesis; planFromDecision (lp/policy.ts) sizes the result and validateLpAction checks it exactly
// like the rules' output. Output that does not parse is a hold with a receipt, never a fallback to
// the rules acting in its place. readConfig refuses it with real funds (LP_VENUE=orca and
// EXECUTION_ENABLED=1) until an LP adapter clears its bars (agent/finetune/README.md).
import OpenAI from "openai";
import { LP_DECISION_JSON_SCHEMA, type LpDecision, parseLpDecision } from "@shade/shared";
import type { AgentConfig } from "../config";
import { type DecisionRequest, REQUEST_TIMEOUT_MS, requestDecision } from "./model";
import { type LpPromptInput, buildLpMessages } from "./lpPrompt";

export interface LpModelResult {
  decision: LpDecision | null;
  modelId: string;
}

export interface LpDecisionModel {
  decide(input: LpPromptInput): Promise<LpModelResult>;
}

export class LocalLpModel implements LpDecisionModel {
  private readonly client: OpenAI;

  constructor(private readonly cfg: AgentConfig) {
    this.client = new OpenAI({
      baseURL: cfg.local.baseUrl,
      apiKey: "local",
      maxRetries: 0, // a retry is a second, different decision
      timeout: REQUEST_TIMEOUT_MS,
      logLevel: "off",
    });
  }

  async decide(input: LpPromptInput): Promise<LpModelResult> {
    const model = this.cfg.lp.model || this.cfg.local.model;
    const base = { model, messages: buildLpMessages(input), temperature: 0, max_tokens: this.cfg.local.maxTokens } satisfies DecisionRequest;
    const completion = await requestDecision(this.client.chat.completions, base, LP_DECISION_JSON_SCHEMA);
    return { decision: parseLpDecision(completion.choices[0]?.message?.content ?? ""), modelId: model };
  }
}

/** Tests and the LP tick test: a model that answers from a function. */
export class FnLpModel implements LpDecisionModel {
  constructor(
    private readonly fn: (input: LpPromptInput) => LpDecision | null | Promise<LpDecision | null>,
    private readonly id = "fn",
  ) {}

  async decide(input: LpPromptInput): Promise<LpModelResult> {
    return { decision: await this.fn(input), modelId: this.id };
  }
}

export function createLpModel(cfg: AgentConfig): LpDecisionModel | null {
  return cfg.lp.engine === "model" ? new LocalLpModel(cfg) : null;
}
