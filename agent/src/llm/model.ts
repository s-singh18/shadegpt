// Provider-neutral pieces of the decision model: the interface every engine implements, the shared
// structured-output request, and the dev stand-in. The engines live in nearai.ts, phala.ts and local.ts.
import type OpenAI from "openai";
import { ASSETS, type AgentDecision, type Asset, DECISION_JSON_SCHEMA, HOLD_ON_INVALID, type LlmAttestation, effectiveMaxTradeUsd } from "@shade/shared";
import type { AgentConfig } from "../config";
import type { TokenUsage } from "../credits";
import type { PromptInput } from "./prompt";

export interface LlmResult {
  /** null when the agent must not act on the output: the caller holds and records llm_invalid. */
  decision: AgentDecision | null;
  attestation: LlmAttestation;
  /**
   * Why decision is null. "unparseable": the output was not a valid decision. "unverified": the
   * response's signed receipt did not verify, so it is not trusted even if it parses. Absent when
   * decision is set; treated as "unparseable" when absent and decision is null.
   */
  invalid?: "unparseable" | "unverified";
  /** Tokens the provider billed, for the AI allowance; null when it reported none, unset when the call is free. */
  usage?: TokenUsage | null;
}

export interface DecisionModel {
  decide(input: PromptInput): Promise<LlmResult>;
}

/** How long a request may take. Without it a hung request would stall the whole tick loop. */
export const REQUEST_TIMEOUT_MS = 60_000;

/** The request body every engine sends, less response_format, which requestDecision chooses. */
export type DecisionRequest = Omit<OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming, "response_format">;

/** An attestation record with nothing verified yet. Engines fill in what they establish. */
export function blankAttestation(provider: LlmAttestation["provider"], modelId: string, chatId: string | null = null): LlmAttestation {
  return {
    provider, modelId, chatId, signature: null, signingAddress: null, signedText: null,
    encrypted: false, modelPubKey: null, e2eeVersion: null, signatureKind: null, tcbStatus: null, responseVerified: null,
    receiptId: null, keysetDigest: null, composeHash: null, upstreamSessionId: null, upstreamVerified: null,
  };
}

/**
 * Ask for a decision as strict json_schema output. Some models don't support structured output, so
 * a 400 falls back to plain JSON mode once. Any other error, including a timeout (a bare Error with
 * no status), is rethrown rather than billed twice. Never retried beyond that: a retry is a second,
 * different decision.
 */
export async function requestDecision(
  completions: Pick<OpenAI.Chat.Completions, "create">,
  base: DecisionRequest,
  jsonSchema: { name: string; strict: boolean; schema: Record<string, unknown> } = DECISION_JSON_SCHEMA,
): Promise<OpenAI.Chat.Completions.ChatCompletion> {
  const opts = { timeout: REQUEST_TIMEOUT_MS };
  try {
    return await completions.create(
      {
        ...base,
        stream: false,
        response_format: { type: "json_schema", json_schema: { ...jsonSchema, schema: { ...jsonSchema.schema } } },
      },
      opts,
    );
  } catch (e) {
    if ((e as { status?: number }).status !== 400) throw e;
    return await completions.create({ ...base, stream: false, response_format: { type: "json_object" } }, opts);
  }
}

/** The smallest starter position the mock opens; below it, it holds. */
export const MOCK_MIN_TRADE_USD = 1;

/**
 * The mock's starter size: at most $100, and inside every limit the guardrails check, as the real
 * engine sizes (it chose $3.50 against a 25% cap): the max trade (with the Autopilot cap), the
 * USDC above the reserve floor, and the room left under the target's allocation cap. The room
 * keeps a 3% margin, because the quote's input may sit up to 2% off the proposal and the cap is
 * checked on the quote's numbers. Rounded down to the cent. The guardrails still decide.
 */
export function mockTradeSizeUsd(input: Pick<PromptInput, "levers" | "balances" | "prices">, target: Asset): number {
  const { levers, balances, prices } = input;
  const value = ASSETS.reduce((s, a) => s + balances[a] * (prices[a] > 0 ? prices[a] : 0), 0);
  const held = balances[target] * (prices[target] > 0 ? prices[target] : 0);
  const room = (value * levers.maxAllocationPct[target]) / 100 - held;
  const size = Math.min(100, effectiveMaxTradeUsd(levers), balances.USDC - levers.reserveFloorUsdc, room * 0.97);
  return size > 0 ? Math.floor(size * 100) / 100 : 0;
}

/**
 * Dev stand-in. "rule": buy the first allowed non-USDC asset you hold none of, once fear is high,
 * then hold. Fear here means index < 50, or no fear signal at all. hold/swap/garbage force an outcome (tests).
 */
export class MockModel implements DecisionModel {
  constructor(private readonly mode: AgentConfig["mockLlm"]) {}

  async decide(input: PromptInput): Promise<LlmResult> {
    const attestation = blankAttestation("mock", "mock");
    if (this.mode === "garbage") return { decision: null, attestation, invalid: "unparseable" };
    const hold: AgentDecision = { ...HOLD_ON_INVALID, confidence: 0.6, reasoning: "Mock model: conditions not met." };
    if (this.mode === "hold") return { decision: hold, attestation };

    const fg = input.signals.find((s) => s.source === "fearGreed" && s.ok)?.values.index;
    const fearful = typeof fg !== "number" || fg < 50;
    const target = (["SOL", "ETH", "NEAR"] as const).find((a) => input.levers.allowedAssets.includes(a) && input.balances[a] === 0);
    const amountUsd = target ? mockTradeSizeUsd(input, target) : 0;
    if ((this.mode === "swap" || fearful) && target && amountUsd >= MOCK_MIN_TRADE_USD) {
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
