// Which catalog models this web build offers. Dev-only models (no TEE: a local model on the
// developer's own machine) are shown only when NEXT_PUBLIC_DEV_MODELS=1, so a production build never
// offers a model that would send a strategy anywhere in cleartext. The agent refuses them in
// production as well; this only keeps the picker honest.
import { MODEL_CATALOG, type ModelInfo, type ModelPrivacy, modelViolations } from "@shade/shared";

export const devModelsEnabled = process.env.NEXT_PUBLIC_DEV_MODELS === "1";

export const pickableModels: readonly ModelInfo[] = MODEL_CATALOG.filter((m) => devModelsEnabled || !m.devOnly);

/** Why this model can't be sealed into a strategy from this build, or []. */
export function pickViolations(id: string | undefined): string[] {
  return modelViolations(id, { production: !devModelsEnabled });
}

export const PRIVACY_LABEL: Record<ModelPrivacy, { short: string; long: string; tone: "good" | "warn" | "bad" }> = {
  "e2ee-model": {
    short: "E2EE to model",
    long: "The prompt is encrypted to a key bound into the model's own TEE quote. Nothing in front of the model can read it.",
    tone: "good",
  },
  "gateway-tee": {
    short: "TEE gateway",
    long: "TLS to an attested gateway TEE, which sees the prompt and forwards it to the model over an attested session.",
    tone: "warn",
  },
  none: {
    short: "Dev only: no TEE",
    long: "A model on the developer's own machine: no TEE, no attestation, the prompt in cleartext over loopback. Never used for real strategies.",
    tone: "bad",
  },
};

export const HOST_LABEL: Record<ModelInfo["host"], string> = { nearai: "NEAR AI", phala: "Phala", local: "Local (mlx_lm)" };
