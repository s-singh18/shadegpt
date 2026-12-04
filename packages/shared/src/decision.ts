// What the LLM must return. The model only proposes; guardrails.ts decides.
// Optional fields are nullable rather than absent so the JSON schema works in strict mode.
import { z } from "zod";
import { ASSETS, Asset } from "./assets";

export const AgentDecision = z
  .object({
    action: z.enum(["HOLD", "SWAP"]),
    fromAsset: Asset.nullable(),
    toAsset: Asset.nullable(),
    amountUsd: z.number().positive().max(1e9).nullable(),
    confidence: z.number().min(0).max(1),
    thesisConditionsMet: z.array(z.string().max(200)).max(10),
    reasoning: z.string().max(1200),
  })
  .superRefine((d, ctx) => {
    if (d.action === "SWAP" && (d.fromAsset === null || d.toAsset === null || d.amountUsd === null)) {
      ctx.addIssue({ code: "custom", message: "SWAP needs fromAsset, toAsset and amountUsd" });
    }
  });
export type AgentDecision = z.infer<typeof AgentDecision>;

/** JSON Schema for response_format (OpenAI-compatible strict mode). Kept in step with AgentDecision. */
export const DECISION_JSON_SCHEMA = {
  name: "agent_decision",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["action", "fromAsset", "toAsset", "amountUsd", "confidence", "thesisConditionsMet", "reasoning"],
    properties: {
      action: { type: "string", enum: ["HOLD", "SWAP"] },
      fromAsset: { type: ["string", "null"], enum: [...ASSETS, null] },
      toAsset: { type: ["string", "null"], enum: [...ASSETS, null] },
      amountUsd: { type: ["number", "null"] },
      confidence: { type: "number" },
      thesisConditionsMet: { type: "array", items: { type: "string" } },
      reasoning: { type: "string" },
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
      const r = AgentDecision.safeParse(JSON.parse(c));
      if (r.success) return r.data;
    } catch {
      // try the next candidate
    }
  }
  return null;
}
