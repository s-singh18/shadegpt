// The agent's copy of every strategy the app last sent in full, so a work fetch only has to carry
// the strategies that changed since the last one (the app's ?since=<cursor>). tick() always gets
// the full list: the cache sits under the AppClient, and nothing above it knows about deltas.
//
// Only sealed blobs are cached, the same ones the app holds; the cache lives in enclave memory and
// is lost on restart, when the first fetch is a full one again.
import type { WorkResponse, WorkStrategy } from "@shade/shared";

/** Fetches the app's work, as a delta from `since` when it is not null. */
export type FetchWork = (since: number | null) => Promise<WorkResponse>;

export class WorkCache {
  private cursor: number | null = null;
  private byId = new Map<string, WorkStrategy>();

  /**
   * This tick's work with every strategy in full. A delta naming a strategy we don't hold at that
   * revision (it shouldn't happen) is thrown away and fetched again in full.
   */
  async get(fetch: FetchWork): Promise<WorkResponse> {
    if (this.cursor !== null) {
      const merged = this.merge(await fetch(this.cursor));
      if (merged) return merged;
      this.reset();
    }
    const full = await fetch(null);
    return this.merge(full) ?? full;
  }

  reset(): void {
    this.cursor = null;
    this.byId.clear();
  }

  /** Strategies held. For tests and the benchmark. */
  get size(): number {
    return this.byId.size;
  }

  private merge(w: WorkResponse): WorkResponse | null {
    const strategies: WorkStrategy[] = [...w.strategies];
    for (const ref of w.unchanged ?? []) {
      const cached = this.byId.get(ref.id);
      if (!cached || cached.rev !== ref.rev) return null;
      strategies.push(cached);
    }
    // An app without deltas sends no cursor: nothing to keep, and every fetch stays a full one.
    if (w.cursor === undefined) {
      this.reset();
      return w;
    }
    // Everything not in this response was deleted, so the new map is exactly this tick's list.
    this.byId = new Map(strategies.map((s) => [s.id, s]));
    this.cursor = w.cursor;
    return { ...w, strategies, unchanged: [] };
  }
}
