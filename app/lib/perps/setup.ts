// Turning perps on for the app's pool (init_perps): what the LP authority types, checked before the wallet
// is asked. It can't be undone, and afterwards the pool settles only with the perps circuits, so everything
// that could leave it stuck is refused here.
import { DEVNET_PERP_PARAMS, type PerpParams, checkPerpParams } from "@shade/shared/perps";
import { type PoolState, PERP_FEED_IDS } from "@shade/shared/shadePool";
import { isAddress } from "@solana/kit";

export interface SetupForm {
  keeper: string;
  keeperX25519: string;
  /** USD, as typed. */
  minValue: string;
  /** USD a side for SOL, BTC and ETH, as typed. */
  caps: string[];
}

const usdText = (n: bigint) => String(Number(n) / 1e6);
export const DEFAULT_SETUP: SetupForm = { keeper: "", keeperX25519: "", minValue: usdText(DEVNET_PERP_PARAMS.minValueQuote), caps: DEVNET_PERP_PARAMS.markets.map((m) => usdText(m.maxSideValueQuote)) };

/** Slots anyone else must wait between checks of one position (about 10 s). */
export const LIQ_COOLDOWN_SLOTS = 25n;
/** The program's MIN_STALL_SLOTS, about a day: turning perps on raises shorter exit periods to it. */
const MIN_STALL_SLOTS = 216_000n;
/** The program's START_NOTICE_SECS. */
export const START_NOTICE = "a day";

const parseUsd = (t: string): bigint | null => (/^\d{1,12}(\.\d{1,6})?$/.test(t.trim()) ? BigInt(Math.round(Number(t) * 1e6)) : null);

export interface SetupInput {
  state: PoolState;
  reserves: { base: bigint; quote: bigint };
  perpDefsReady: boolean;
}

export type Setup = { params: PerpParams; feedIds: string[]; maxPriceAgeSecs: bigint; liqCooldownSlots: bigint; keeper: string; keeperX25519: Uint8Array };

/** Why perps can't start on this pool now, whatever is typed. null when they can. */
export function setupBlock({ state: s, perpDefsReady }: SetupInput): string | null {
  if (s.exitMode) return "The pool is in exit mode.";
  if (!perpDefsReady) return "The perps circuits aren't registered on this cluster yet. The program has to be upgraded first.";
  if (!s.flowSeeded) return "Start the pool's first epoch first.";
  if (s.ordersInEpoch !== 0 || s.swapsPending !== 0 || s.settleSince !== 0n || s.closing) return "Wait for the epoch to settle. Perps can only start between epochs.";
  return null;
}

/** What the form would send, or what is wrong with it. */
export function readSetup(form: SetupForm, s: Pick<PoolState, "expectedFeedId" | "maxPriceAgeSecs">): { setup: Setup } | { error: string } {
  const keeper = form.keeper.trim();
  if (!isAddress(keeper) || keeper === "11111111111111111111111111111111") return { error: "Enter the keeper's address, as the agent prints it when it starts." };
  const hex = form.keeperX25519.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex) || /^0+$/.test(hex)) return { error: "Enter the keeper's x25519 key: 64 hex characters, printed beside its address." };
  const minValueQuote = parseUsd(form.minValue);
  const caps = form.caps.map(parseUsd);
  if (minValueQuote === null || caps.some((c) => c === null)) return { error: "Enter the limits as plain dollar amounts." };
  const params: PerpParams = { ...DEVNET_PERP_PARAMS, minValueQuote, markets: DEVNET_PERP_PARAMS.markets.map((m, i) => ({ ...m, maxSideValueQuote: caps[i]! })) };
  const bad = checkPerpParams(params);
  if (bad) return { error: `${bad[0]!.toUpperCase()}${bad.slice(1)}.` };
  return {
    setup: {
      params,
      // SOL's is the pool's own; the program pins the other two.
      feedIds: [s.expectedFeedId, ...PERP_FEED_IDS.slice(1)],
      maxPriceAgeSecs: s.maxPriceAgeSecs,
      liqCooldownSlots: LIQ_COOLDOWN_SLOTS,
      keeper,
      keeperX25519: Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16)),
    },
  };
}

/** Slots as rough time, at 0.4 s each. */
function span(slots: bigint): string {
  const s = Number(slots) * 0.4;
  const [n, unit] = s < 90 ? [s, "second"] : s < 5_400 ? [s / 60, "minute"] : [s / 3_600, "hour"];
  const r = Math.max(1, Math.round(n));
  return `about ${r} ${unit}${r === 1 ? "" : "s"}`;
}

/** What the LP should know before signing, on this pool with these settings. */
export function setupWarnings({ state: s, reserves }: SetupInput, p: PerpParams): string[] {
  const out: string[] = [];
  const usd = (n: bigint) => `$${(Number(n) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  const quoteRoom = (reserves.quote * p.maxUtilizationBps) / 10_000n;
  const baseRoom = (((reserves.base * s.price) / s.baseScale) * p.maxUtilizationBps) / 10_000n;
  const small = [baseRoom < p.minValueQuote && `SOL longs (room for ${usd(baseRoom)})`, quoteRoom < p.minValueQuote && `shorts and BTC or ETH longs (room for ${usd(quoteRoom)})`].filter(Boolean);
  if (small.length) out.push(`The pool is too small for one ${usd(p.minValueQuote)} position: ${small.join(", ")}. Add liquidity or lower the smallest position.`);
  if (s.totalShares > s.protocolShares) out.push(`Other people hold shares of this pool, so trading opens ${START_NOTICE} after you turn it on. They can leave before then.`);
  if (s.stallSlots < MIN_STALL_SLOTS)
    out.push(
      `If the Arcium cluster stops answering, anyone can close this pool so that everyone gets their money out. Today that takes ${span(s.stallSlots)}. Turning perps on makes it a day, so that a short outage can't end open trades. It also means a day's wait in a real one.`,
    );
  return out;
}
