// The agent's only link to the outside app: pull work, push one results batch per tick.
import { type ResultsBatch, type WorkResponse, WorkResponse as WorkSchema } from "@shade/shared";
import type { AgentConfig } from "./config";
import { WorkCache } from "./workCache";

export interface AppClient {
  getWork(): Promise<WorkResponse>;
  postResults(batch: ResultsBatch): Promise<void>;
}

export class HttpAppClient implements AppClient {
  constructor(private readonly cfg: AgentConfig) {}

  private headers() {
    return { Authorization: `Bearer ${this.cfg.internalToken}`, "Content-Type": "application/json" };
  }

  private readonly cache = new WorkCache();

  /** Only strategies changed since the last fetch come in full; the cache fills in the rest. */
  async getWork(): Promise<WorkResponse> {
    return this.cache.get(async (since) => {
      const q = since === null ? "" : `?since=${since}`;
      const res = await fetch(`${this.cfg.appUrl}/api/internal/work${q}`, { headers: this.headers(), signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`app /work → ${res.status}`);
      return WorkSchema.parse(await res.json());
    });
  }

  async postResults(batch: ResultsBatch): Promise<void> {
    const res = await fetch(`${this.cfg.appUrl}/api/internal/results`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`app /results → ${res.status}`);
  }
}
