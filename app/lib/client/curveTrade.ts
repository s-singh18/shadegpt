// Pure helpers for trading on a curve pool from the browser: units for any mint's decimals, what a
// wallet can shield, and the minimum fill a sealed order carries. No chain access here, so it's tested
// on its own (test/curveTrade.test.ts).

/** SOL left in the wallet for fees and computation rent when shielding SOL. */
export const SOL_FEE_RESERVE_LAMPORTS = 20_000_000n;

/** Slippage choices for a curve swap, in bps. The sealed order is refused below its minimum, never filled worse. */
export const SLIPPAGE_BPS = [50, 100, 300] as const;
export const DEFAULT_SLIPPAGE_BPS = 100;

/** Base units for a typed amount at `decimals`, rounded down; null when it isn't a positive number. */
export function parseUnits(text: string, decimals: number): bigint | null {
  const t = text.trim();
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const [w = "0", f = ""] = t.split(".");
  const n = BigInt((w || "0") + (f + "0".repeat(decimals)).slice(0, decimals));
  return n > 0n ? n : null;
}

/** Base units as a plain decimal string for an input (never "1e-7"). */
export function unitsText(n: bigint, decimals: number): string {
  if (decimals === 0) return n.toString();
  const s = n.toString().padStart(decimals + 1, "0");
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, "");
}

/** What a wallet can shield of one token: all of an SPL balance; native SOL less the fee reserve. */
export function shieldable(held: bigint, nativeSol: boolean): bigint {
  const n = nativeSol ? held - SOL_FEE_RESERVE_LAMPORTS : held;
  return n > 0n ? n : 0n;
}

/**
 * The minimum fill to seal into an order quoted at `out`: `slippageBps` below it, rounded down, and at
 * least 1 so a sealed order never accepts nothing. Refuses a slippage outside [0, 10000) rather than
 * clamping it (rule 2).
 */
export function minOutFor(out: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) throw new Error("slippage out of range");
  if (out <= 0n) throw new Error("nothing to fill");
  const m = (out * BigInt(10_000 - slippageBps)) / 10_000n;
  return m > 0n ? m : 1n;
}
