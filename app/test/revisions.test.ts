import { describe, expect, it } from "vitest";
import { type Revision, changedLevers, describeChange } from "@/lib/revisions";

const rev = (o: Partial<Revision> = {}): Revision => ({ at: 1, name: "A", thesis: "buy the dip", levers: { maxTrades: 1, slippageBps: 100 }, ...o });

describe("revisions", () => {
  it("lists changed levers in order", () => {
    expect(changedLevers({ a: 1, b: 2 }, { a: 1, b: 3, c: 4 })).toEqual(["b", "c"]);
    expect(changedLevers(null, { a: 1 })).toEqual([]);
  });
  it("describes what changed", () => {
    expect(describeChange(null, rev())).toBe("Earliest recorded version");
    expect(describeChange(rev(), rev({ thesis: "sell" }))).toBe("Brief");
    expect(describeChange(rev(), rev({ name: "B", levers: { maxTrades: 2, slippageBps: 100 } }))).toBe("Name · Levers: maxTrades");
    expect(describeChange(rev(), rev())).toBe("Re-sealed, no changes");
  });
});
