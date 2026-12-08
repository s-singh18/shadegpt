// What the LLM must return. The model only proposes; guardrails.ts decides.
// Optional fields are nullable rather than absent so the JSON schema works in strict mode.
//
// The capability boundary. The model's only outputs are the fields below, so it can only do
// what a field expresses; parseDecision rejects any key not listed here.
//
//   Action                  Model                          User
//   HOLD / SWAP             yes (guardrails decide)        -
//   write a memoryNote      yes                            -
//   suggest a pause         yes (suggestPause)             -
//   perform a pause         no (planned: lever-gated)      yes
//   resume                  no                             yes
//   change levers           no                             yes
//   terminate the strategy  never                          yes
//   forget memory           never                          yes (Forget modal)
//
// Terminate and Forget are browser-initiated and user-confirmed. Keep it that way: never add a
// field here that lets the model reach them.
import { z } from "zod";
import { ASSETS, Asset } from "./assets";

const DecisionShape = z.object({
    action: z.enum(["HOLD", "SWAP"]),
    fromAsset: Asset.nullable(),
    toAsset: Asset.nullable(),
    amountUsd: z.number().positive().max(1e9).nullable(),
    confidence: z.number().min(0).max(1),
    thesisConditionsMet: z.array(z.string().max(200)).max(10),
    reasoning: z.string().max(1200),
    /**
     * Optional carry-over note for the agent's own future evaluations (short-term memory). It
     * lands in sealed state and in the receipt, from which the browser builds long-term lessons.
     * Nullish so receipts sealed before this field existed still open.
     */
    memoryNote: z.string().max(280).nullish(),
    /**
     * The model's recommendation that the user pause this strategy (thesis finished or stuck).
     * Advisory only: it lands on the receipt and the UI offers a one-click Pause. Nothing pauses
     * automatically. Nullish so receipts sealed before this field existed still open.
     */
    suggestPause: z.strictObject({ reason: z.string().max(280) }).nullish(),
});

const swapNeedsFields = (d: z.infer<typeof DecisionShape>, ctx: z.RefinementCtx) => {
  if (d.action === "SWAP" && (d.fromAsset === null || d.toAsset === null || d.amountUsd === null)) {
    ctx.addIssue({ code: "custom", message: "SWAP needs fromAsset, toAsset and amountUsd" });
  }
};

export const AgentDecision = DecisionShape.superRefine(swapNeedsFields);
export type AgentDecision = z.infer<typeof AgentDecision>;

/** What the model may return: the same fields, and nothing else. Receipts stay lenient. */
const ModelDecision = DecisionShape.strict().superRefine(swapNeedsFields);

/** JSON Schema for response_format (OpenAI-compatible strict mode). Kept in step with AgentDecision. */
export const DECISION_JSON_SCHEMA = {
  name: "agent_decision",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["action", "fromAsset", "toAsset", "amountUsd", "confidence", "thesisConditionsMet", "reasoning", "memoryNote", "suggestPause"],
    properties: {
      action: { type: "string", enum: ["HOLD", "SWAP"] },
      fromAsset: { type: ["string", "null"], enum: [...ASSETS, null] },
      toAsset: { type: ["string", "null"], enum: [...ASSETS, null] },
      amountUsd: { type: ["number", "null"] },
      confidence: { type: "number" },
      thesisConditionsMet: { type: "array", items: { type: "string" } },
      reasoning: { type: "string" },
      memoryNote: { type: ["string", "null"] },
      suggestPause: {
        anyOf: [{ type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string" } } }, { type: "null" }],
      },
    },
  },
} as const;

export const HOLD_ON_INVALID: AgentDecision = {
  action: "HOLD",
  fromAsset: null,
  toAsset: null,
  amountUsd: null,
  confidence: 0,
  thesisConditionsMet: [],
  reasoning: "Model output was not a valid decision; holding.",
};

/**
 * Parse raw model text into a decision. Accepts a bare JSON object or one wrapped in prose or a
 * code fence. Anything else returns null, and the caller holds.
 */
export function parseDecision(raw: string): AgentDecision | null {
  const candidates = [raw.trim()];
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence?.[1]) candidates.push(fence[1].trim());
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const r = ModelDecision.safeParse(JSON.parse(c));
      if (r.success) return r.data;
    } catch {
      // try the next candidate
    }
  }
  return null;
}
