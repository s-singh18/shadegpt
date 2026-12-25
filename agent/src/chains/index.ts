import type { AgentConfig } from "../config";
import type { EnclaveKeys } from "../enclave/keys";
import { nearBackend } from "./near";
import { solanaBackend } from "./solana";
import type { ChainBackend } from "./types";

export type { ChainBackend } from "./types";

export function createChainBackend(cfg: AgentConfig, keys: EnclaveKeys): ChainBackend {
  return cfg.chain === "solana" ? solanaBackend(cfg, keys) : nearBackend(cfg, keys);
}
