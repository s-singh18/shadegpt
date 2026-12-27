// The agent's work cache against a fake app that serves deltas the way agentWork does.
import type { WorkResponse, WorkStrategy } from "@shade/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { WorkCache } from "../src/workCache";

const env = (ct: string) => ({ v: 1 as const, alg: "X25519-HKDF-SHA256-AES256GCM" as const, kid: "0123456789abcdef", epk: "AA==", iv: "AA==", ct, aad: "test" });

/** An app with a monotonic revision counter, serving full or delta responses like agentWork. */
class FakeApp {
  rev = 0;
  rows = new Map<string, WorkStrategy>();
  asked: (number | null)[] = [];
  put(id: string, ct: string) {
    this.rows.set(id, { id, accountId: "alice.near", status: "active", envelope: env(ct), stateEnvelope: null, memoryEnvelope: null, rev: ++this.rev });
  }
  serve = async (since: number | null): Promise<WorkResponse> => {
    this.asked.push(since);
    const all = [...this.rows.values()];
    const delta = since !== null && since <= this.rev;
    return {
      strategies: delta ? all.filter((s) => s.rev! > since) : all,
      unchanged: delta ? all.filter((s) => s.rev! <= since).map((s) => ({ id: s.id, rev: s.rev! })) : [],
      cursor: this.rev,
      approvals: [],
      pendingApprovalStrategyIds: [],
      recoveryAuths: [],
      withdrawRequests: [],
      knownAccounts: [],
    };
  };
}

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";
const cts = (w: WorkResponse) => Object.fromEntries(w.strategies.map((s) => [s.id, s.envelope.ct]));

let app: FakeApp;
let cache: WorkCache;
beforeEach(() => {
  app = new FakeApp();
  cache = new WorkCache();
  app.put(A, "a1");
  app.put(B, "b1");
});

describe("WorkCache", () => {
  it("fetches in full first, then only what changed, and always hands tick() every strategy", async () => {
    expect(cts(await cache.get(app.serve))).toEqual({ [A]: "a1", [B]: "b1" });
    expect(app.asked).toEqual([null]);

    app.put(B, "b2"); // B edited
    app.put(C, "c1"); // C created
    const served = await app.serve(2);
    expect(served.strategies.map((s) => s.id).sort()).toEqual([B, C]); // the wire carries only the changes
    app.asked = [];
    const w = await cache.get(app.serve);
    expect(app.asked).toEqual([2]);
    expect(cts(w)).toEqual({ [A]: "a1", [B]: "b2", [C]: "c1" });
    expect(w.unchanged).toEqual([]);
  });

  it("drops a deleted strategy: it is in neither list", async () => {
    await cache.get(app.serve);
    app.rows.delete(A);
    const w = await cache.get(app.serve);
    expect(Object.keys(cts(w))).toEqual([B]);
    expect(cache.size).toBe(1);
  });

  it("a reference it can't fill (unknown id, or another revision) refetches everything in full", async () => {
    await cache.get(app.serve);
    // The app lost a newer write and re-issued rev 2 to different content: not what we hold.
    const lying = async (since: number | null) => {
      const r = await app.serve(since);
      return since === null ? r : { ...r, unchanged: (r.unchanged ?? []).map((u) => ({ ...u, rev: u.rev + 100 })) };
    };
    app.asked = [];
    const w = await cache.get(lying);
    expect(app.asked).toEqual([2, null]);
    expect(cts(w)).toEqual({ [A]: "a1", [B]: "b1" });
  });

  it("an app that doesn't serve deltas (no cursor) is fetched in full every time", async () => {
    const old = async (since: number | null) => {
      const r = await app.serve(since);
      return { ...r, cursor: undefined };
    };
    await cache.get(old);
    await cache.get(old);
    expect(app.asked).toEqual([null, null]);
    expect(cache.size).toBe(0);
  });

  it("a failed fetch leaves the cache as it was", async () => {
    await cache.get(app.serve);
    await expect(cache.get(async () => Promise.reject(new Error("app down")))).rejects.toThrow(/app down/);
    app.asked = [];
    expect(cts(await cache.get(app.serve))).toEqual({ [A]: "a1", [B]: "b1" });
    expect(app.asked).toEqual([2]);
  });
});
