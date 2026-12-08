"use client";
// The shared body of the two on-chain holdings panels: your own wallet and the agent's trading
// account. Both read the same four figures from the same call, so they are built from one
// component rather than two that can drift apart.
//
// Only NEAR and USDC: ETH and SOL have no testnet market, and listing them as zero would read as
// "you hold none" rather than "the agent cannot trade them here". A null is a figure that could
// not be read and renders as a dash, never as zero.
import { TESTNET_ASSETS, type TestnetAsset } from "@shade/shared";
import type { AccountHoldings } from "@/lib/client/testnetSetup";
import { InfoTip, Pill } from "../ui";
import { HoldingRow } from "./Holdings";

export type Amounts = Record<TestnetAsset, number | null>;

/** The agent counts native and wrapped NEAR as one balance, so these panels do too. */
export function chainAmounts(data: AccountHoldings | null): Amounts {
  const native = data?.nativeNear ?? null;
  const wrapped = data?.wrappedNear ?? null;
  return { USDC: data?.usdc ?? null, NEAR: native === null || wrapped === null ? null : native + wrapped };
}

export function chainPrices(data: AccountHoldings | null): Amounts {
  return { USDC: 1, NEAR: data?.nearPriceUsd ?? null };
}

/** USD per asset, or null where either side is unknown. */
export function chainValues(amounts: Amounts, prices: Amounts): (number | null)[] {
  return TESTNET_ASSETS.map((a) => (amounts[a] === null || prices[a] === null ? null : amounts[a]! * prices[a]!));
}

/** The account's total in USD, or null: a total missing one asset would understate the account. */
export function chainTotalUsd(data: AccountHoldings | null): number | null {
  const values = chainValues(chainAmounts(data), chainPrices(data));
  return values.every((v) => v !== null) ? values.reduce<number>((sum, v) => sum + v!, 0) : null;
}

export function ChainHoldings({ data, hidden, note, testId }: { data: AccountHoldings | null; hidden: boolean; note: React.ReactNode; testId: string }) {
  const amounts = chainAmounts(data);
  const prices = chainPrices(data);
  const values = chainValues(amounts, prices);
  const total = chainTotalUsd(data);
  const held = TESTNET_ASSETS.filter((a) => (amounts[a] ?? 0) > 0);

  return (
    <div data-testid={testId}>
      <div className="relative flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <span className="font-pixel text-[10px] uppercase fire-text">Holdings{data ? ` (${held.length})` : ""}</span>
          <InfoTip label="About these holdings">{note}</InfoTip>
        </span>
        <Pill tone="warn">testnet balance (public)</Pill>
      </div>
      <ul className="mt-3 divide-y divide-line">
        {TESTNET_ASSETS.map((a, i) => (
          <HoldingRow key={a} asset={a} amount={amounts[a]} price={prices[a]} pct={total === null ? null : total > 0 ? (values[i]! / total) * 100 : 0} hidden={hidden} />
        ))}
      </ul>
    </div>
  );
}
