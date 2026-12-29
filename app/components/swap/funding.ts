// What the swap card's button should do about funding: swaps spend the shielded balance only, so a
// short one points you to the wallet balance, on the right token, instead of stopping you.
import { type Side, decimalsOf } from "./common";

/** SOL left in the wallet for fees and computation rent after shielding. */
export const SOL_FEE_RESERVE = 0.02;

const toBase = (n: number, side: Side) => BigInt(Math.round(n * 10 ** decimalsOf(side)));

/** What the wallet can shield, in base units: everything, less the fee reserve for SOL. */
export function walletSpendable(amount: number, side: Side): bigint {
  const n = toBase(amount, side) - (side === "SOL" ? toBase(SOL_FEE_RESERVE, side) : 0n);
  return n > 0n ? n : 0n;
}

/** Base units as a plain decimal string for an input (never "1e-7"). */
export function amountText(n: bigint, side: Side): string {
  const d = decimalsOf(side);
  const s = n.toString().padStart(d + 1, "0");
  return `${s.slice(0, -d)}.${s.slice(-d)}`.replace(/\.?0+$/, "");
}

export type Funding =
  | { kind: "ok" }
  /** Nothing shielded yet. */
  | { kind: "start"; label: string }
  /** The wallet covers what's missing. */
  | { kind: "shield"; label: string; shortfall: bigint }
  | { kind: "short"; label: string };

/** `wallet` is what the wallet can shield (walletSpendable), null while it's unread. */
export function swapFunding({ side, funded, amount, shielded, wallet }: { side: Side; funded: boolean; amount: bigint | null; shielded: bigint | null; wallet: bigint | null }): Funding {
  if (!funded) return { kind: "start", label: `Shield ${side} to start` };
  if (!amount || shielded === null || amount <= shielded) return { kind: "ok" };
  const shortfall = amount - shielded;
  if (wallet === null) return { kind: "short", label: `Not enough shielded ${side}` };
  return wallet >= shortfall ? { kind: "shield", label: `Shield more ${side}`, shortfall } : { kind: "short", label: `Not enough ${side}` };
}
