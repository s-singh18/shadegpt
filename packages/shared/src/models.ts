// The decision models an agent can run on. One list, read by the Models page, the Strategy
// Builder's model picker and the agent's model registry, so a strategy can only name a model this
// file knows about.
//
// A strategy's choice is sealed inside its payload (StrategyPayload.model), so the server never
// learns which model an account uses (CLAUDE.md rule 3). Which models are allowed is decided here,
// in code: an unknown id is refused before sealing, and the agent holds a strategy that names a
// model it doesn't serve. The model never chooses its own model.
import { z } from "zod";

/** Our own stable id for a catalog entry. Not the provider's model string, which can change. */
export const ModelId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "model id: lowercase letters, digits, . _ -");
export type ModelId = z.infer<typeof ModelId>;

/** The decision engine that serves a model. Matches the agent's ENGINE values. */
export type ModelHost = "nearai" | "phala" | "local";

/**
 * How far the prompt is protected on its way to the model.
 * - e2ee-model: encrypted to a key bound into the model's own TEE quote (NEAR AI E2EE).
 * - gateway-tee: TLS to an attested gateway TEE, which sees the prompt and forwards it over an
 *   attested upstream session (Phala's hosted API).
 * - none: no TEE and no attestation; cleartext to a loopback server (dev only).
 */
export type ModelPrivacy = "e2ee-model" | "gateway-tee" | "none";

/** One measured score, with where it came from. Never a sample number. */
export interface ModelEval {
  label: string;
  value: string;
  /** What it was measured on, and when. */
  source: string;
}

export interface ModelInfo {
  id: ModelId;
  label: string;
  /** base: an open-weight model as published. finetune: our LoRA on top of `baseModel`. */
  kind: "base" | "finetune";
  /** The published model it is, or is trained from. */
  baseModel: string;
  host: ModelHost;
  /** The model string the provider takes in a request. */
  providerModel: string;
  /** local only: the adapter directory mlx_lm.server loads for this entry (relative to where it runs). */
  adapter?: string;
  privacy: ModelPrivacy;
  /** No TEE: refused in production, and never offered there. */
  devOnly: boolean;
  /** USD per 1M tokens, as the provider lists it. Absent when not verified. */
  pricePer1M?: { in: number; out: number };
  evals: ModelEval[];
  /** One sentence on what it is for and how far to trust it. */
  note: string;
}

export const MODEL_CATALOG: readonly ModelInfo[] = [
  {
    id: "nearai-glm-5.3-flash",
    label: "GLM 5.3 Flash",
    kind: "base",
    baseModel: "z-ai/glm-5.3-flash",
    host: "nearai",
    providerModel: "z-ai/glm-5.3-flash",
    privacy: "e2ee-model",
    devOnly: false,
    // NEAR AI's models page, 2026-12-29. Cached input is $0.012; we charge the full input price.
    pricePer1M: { in: 0.08, out: 0.5 },
    evals: [],
    note: "The default. The prompt is encrypted to the model's own attested key, so nothing in front of the model can read it.",
  },
  {
    id: "phala-qwen4-35b-a3b",
    label: "Qwen4 35B A3B",
    kind: "base",
    baseModel: "qwen/qwen4-35b-a3b",
    host: "phala",
    providerModel: "qwen/qwen4-35b-a3b",
    privacy: "gateway-tee",
    devOnly: false,
    pricePer1M: { in: 0.06, out: 0.36 },
    evals: [],
    note: "Stock Qwen4 served only from Phala's TEEs. Phala's gateway TEE sees the prompt before it reaches the model.",
  },
  {
    id: "local-qwen3-4b",
    label: "Qwen3 4B Instruct",
    kind: "base",
    baseModel: "Qwen/Qwen3-4B-Instruct-2507",
    host: "local",
    providerModel: "mlx-community/Qwen3-4B-Instruct-2507-4bit",
    privacy: "none",
    devOnly: true,
    evals: [{ label: "Tick test", value: "0/80, all invalid", source: "tick-base-4b, v3's 8 scenarios, 2026-12-13" }],
    note: "The untuned base of our fine-tune, as the control in a comparison. Without training it doesn't produce a valid decision.",
  },
  {
    id: "local-qwen3-4b-v6-1000",
    label: "Shade Qwen3 4B (v6-1000)",
    kind: "finetune",
    baseModel: "Qwen/Qwen3-4B-Instruct-2507",
    host: "local",
    providerModel: "mlx-community/Qwen3-4B-Instruct-2507-4bit",
    adapter: "adapters/qwen3-4b-v6-1000",
    privacy: "none",
    devOnly: true,
    evals: [
      { label: "Tick test", value: "110/110, 0 false swaps", source: "ft:ticktest, 2026-12-25" },
      { label: "Original eval", value: "99.3%", source: "300 held-out scenarios, 2026-12-25" },
      { label: "eval-v5", value: "84.0%", source: "300 held-out scenarios, 2026-12-26" },
    ],
    note: "Our LoRA, trained to follow a thesis into a HOLD or SWAP decision. Not a chat model, and weak on some held-out shapes.",
  },
];

/** The catalog entry for an id, or undefined if the catalog doesn't list it. */
export function modelInfo(id: string): ModelInfo | undefined {
  return MODEL_CATALOG.find((m) => m.id === id);
}

/**
 * Why a strategy may not be sealed with this model, or [] if it may. Checked in the browser before
 * sealing and again by the agent before it runs the model. `production`: refuse dev-only models.
 */
export function modelViolations(id: string | undefined, opts: { production: boolean }): string[] {
  if (id === undefined) return [];
  const m = modelInfo(id);
  if (!m) return [`Unknown model "${id}"`];
  if (opts.production && m.devOnly) return [`${m.label} is dev-only (no TEE), so it can't run real strategies`];
  return [];
}
