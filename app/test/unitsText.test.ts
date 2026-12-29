import { describe, expect, it } from "vitest";
import { unitsText } from "@/components/swap/AgentLedgerCard";

describe("unitsText (Agent access cap fields, filled from the chain)", () => {
  it("gives an exact, editable decimal that parses back to the same base units", () => {
    expect(unitsText(1_000_000n, "SOL")).toBe("0.001");
    expect(unitsText(250_000_000n, "SOL")).toBe("0.25");
    expect(unitsText(1n, "SOL")).toBe("0.000000001");
    expect(unitsText(50_000_000n, "USDC")).toBe("50");
    expect(unitsText(1_234_567_890n, "USDC")).toBe("1234.56789");
    expect(unitsText(0n, "USDC")).toBe("0");
  });
});
