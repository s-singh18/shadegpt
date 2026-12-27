// MockSignals must mark its readings as sample data so the browser and the prompt never show or
// reason about a mock feed as real market data (rule 4). Live readings must not carry the flag.
import { describe, expect, it } from "vitest";
import type { SignalToggles } from "@shade/shared";
import { MockSignals } from "../src/adapters/signals";

const allOn: SignalToggles = { fearGreed: true, funding: true, webhook: { url: "https://example.com/s.json" } };

describe("MockSignals", () => {
  it("marks every reading as sample data", async () => {
    const readings = await new MockSignals(() => 1_800_000_000_000).gather(allOn);
    expect(readings.length).toBe(3);
    expect(readings.every((r) => r.sample === true)).toBe(true);
    expect(readings.map((r) => r.source).sort()).toEqual(["fearGreed", "funding", "webhook"]);
  });

  it("gathers only the enabled sources", async () => {
    const readings = await new MockSignals().gather({ fearGreed: true, funding: false });
    expect(readings.map((r) => r.source)).toEqual(["fearGreed"]);
  });
});
