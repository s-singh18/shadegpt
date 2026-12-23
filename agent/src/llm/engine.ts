// Picks the decision model for the configured ENGINE. Shared by the agent and the fine-tuning eval,
// so an eval runs exactly the engine the agent would.
import type { AgentConfig } from "../config";
import { LocalModel } from "./local";
import { type DecisionModel, MockModel } from "./model";
import { NearAiModel } from "./nearai";
import { PhalaModel } from "./phala";

export function createDecisionModel(cfg: AgentConfig): DecisionModel {
  if (cfg.engine === "phala") return new PhalaModel(cfg);
  if (cfg.engine === "nearai") return new NearAiModel(cfg);
  if (cfg.engine === "local") return new LocalModel(cfg);
  return new MockModel(cfg.mockLlm);
}
