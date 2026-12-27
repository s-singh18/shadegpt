import { describe, expect, it } from "vitest";
import { forEachByKey } from "../src/concurrency";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("forEachByKey", () => {
  it("keeps each key's items in order and runs at most `limit` keys at once", async () => {
    const items = ["a1", "b1", "a2", "c1", "b2", "a3", "d1"];
    const seen: string[] = [];
    let inFlight = 0;
    let max = 0;
    await forEachByKey(items, (s) => s[0]!, 2, async (s) => {
      inFlight++;
      max = Math.max(max, inFlight);
      await sleep(5);
      seen.push(s);
      inFlight--;
    });
    expect(max).toBe(2);
    expect(seen.filter((s) => s.startsWith("a"))).toEqual(["a1", "a2", "a3"]);
    expect(seen.filter((s) => s.startsWith("b"))).toEqual(["b1", "b2"]);
    expect([...seen].sort()).toEqual([...items].sort());
  });

  it("limit 1 is plain sequential order, grouped by key", async () => {
    const seen: string[] = [];
    await forEachByKey(["a1", "b1", "a2"], (s) => s[0]!, 1, async (s) => void seen.push(s));
    expect(seen).toEqual(["a1", "a2", "b1"]);
  });

  it("treats a bad limit as 1 and handles no items", async () => {
    await forEachByKey([], (s: string) => s, 4, async () => {
      throw new Error("never called");
    });
    let n = 0;
    await forEachByKey(["x", "y"], (s) => s, 0, async () => void n++);
    expect(n).toBe(2);
  });

  it("propagates an error from fn", async () => {
    await expect(forEachByKey(["a", "b"], (s) => s, 2, async (s) => {
      if (s === "b") throw new Error("boom");
    })).rejects.toThrow("boom");
  });
});
