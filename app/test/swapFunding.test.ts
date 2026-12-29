import { describe, expect, it } from "vitest";
import { parseAmount } from "../components/swap/common";
import { amountText, swapFunding, walletSpendable } from "../components/swap/funding";

const usdc = (n: number) => BigInt(Math.round(n * 1e6));

describe("swapFunding", () => {
  const base = { side: "USDC" as const, funded: true, amount: usdc(10), shielded: usdc(4), wallet: usdc(20) };

  it("asks for a first shield when nothing is shielded, whatever was typed", () => {
    expect(swapFunding({ ...base, funded: false, amount: null, shielded: null })).toEqual({ kind: "start", label: "Shield USDC to start" });
    expect(swapFunding({ ...base, funded: false }).kind).toBe("start");
  });
  it("is fine with no amount, an exact amount, or a balance that isn't open", () => {
    expect(swapFunding({ ...base, amount: null }).kind).toBe("ok");
    expect(swapFunding({ ...base, amount: usdc(4) }).kind).toBe("ok");
    expect(swapFunding({ ...base, shielded: null }).kind).toBe("ok");
  });
  it("offers exactly the shortfall when the wallet covers it", () => {
    expect(swapFunding(base)).toEqual({ kind: "shield", label: "Shield more USDC", shortfall: usdc(6) });
    expect(swapFunding({ ...base, wallet: usdc(6) }).kind).toBe("shield");
  });
  it("stops when shielded and wallet together fall short, or the wallet is unread", () => {
    expect(swapFunding({ ...base, wallet: usdc(5.999999) })).toEqual({ kind: "short", label: "Not enough USDC" });
    expect(swapFunding({ ...base, wallet: null })).toEqual({ kind: "short", label: "Not enough shielded USDC" });
  });
});

describe("walletSpendable", () => {
  it("keeps SOL back for fees, never goes below zero, and leaves USDC whole", () => {
    expect(walletSpendable(1, "SOL")).toBe(980_000_000n);
    expect(walletSpendable(0.01, "SOL")).toBe(0n);
    expect(walletSpendable(4.35, "USDC")).toBe(4_350_000n);
  });
});

describe("amountText", () => {
  it("writes plain decimals that parse back to the same amount", () => {
    expect(amountText(1n, "SOL")).toBe("0.000000001");
    expect(amountText(20_000_000n, "USDC")).toBe("20");
    expect(amountText(0n, "USDC")).toBe("0");
    for (const n of [1n, 100n, 123_456_789n, 10_000_000_000n]) expect(parseAmount(amountText(n, "SOL"), "SOL")).toBe(n);
  });
});
