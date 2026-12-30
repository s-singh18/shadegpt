"use client";
// The swap card: sell one side of your private balance for the other at the pool's price. The order
// (side and size) is encrypted in this tab to the Arcium cluster; the chain sees only that your
// ledger was touched. It fills inside your private balance at once; tokens move between the pool's
// accounts only as the epoch's net, when the epoch settles.
import { orderIxs } from "@shade/shared/privateAccount";
import { encryptOrder, fillPrice, quoteSwap } from "@shade/shared/shadePool";
import { useEffect, useState } from "react";
import { postFreshPrice } from "@/lib/client/pyth";
import { useWalletHoldings } from "@/lib/client/hooks";
import { SHADE_POOL, holdsOf, postsPrice, priceRefreshIxs } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { noteOrderSent, othersInEpoch, quietEpochText } from "@/lib/client/quietEpoch";
import { Button, ErrorNote, cx, fmtUnits, useNow } from "../ui";
import { type Side, decimalsOf, human, OTHER_POOL, parseAmount, usePrivateBalance, useShadeAction, useUnlock } from "./common";
import { amountText, swapFunding, walletSpendable } from "./funding";

const other = (s: Side): Side => (s === "SOL" ? "USDC" : "SOL");

function TokenChip({ side }: { side: Side }) {
  return (
    <span className="inline-flex items-center gap-2 rounded-full border border-line-bright bg-panel-2 px-3 py-1.5 font-mono text-sm font-semibold">
      <span aria-hidden className={cx("inline-block size-5 rounded-full", side === "SOL" ? "bg-linear-to-br from-[#9945FF] to-[#14F195]" : "bg-[#2775CA]")} />
      {side}
    </span>
  );
}

interface SwapCardProps {
  /** Points the balances card at this token, with what this swap is short by. */
  onShield: (side: Side, need?: bigint) => void;
  /** Funds are moving in or out of the shielded balance, so a swap waits. */
  locked: boolean;
  onBusy: (busy: boolean) => void;
}

export function SwapCard({ onShield, locked, onBusy }: SwapCardProps) {
  const { accountId, connect, connecting } = useApp();
  const { pool, ledger, key, balance, unreadable, lastOk } = usePrivateBalance();
  const { step, busy, error } = useShadeAction();
  const { unlock, unlocking, error: unlockError } = useUnlock();
  const holdings = useWalletHoldings();
  const [sell, setSell] = useState<Side>("USDC");
  const [text, setText] = useState("");
  const now = useNow(1000);
  const swapping = !!busy;
  useEffect(() => onBusy(swapping), [onBusy, swapping]);
  const buy = other(sell);
  const amount = parseAmount(text, sell);

  const s = pool?.state ?? null;
  const live = s ? fillPrice(s, pool?.pyth ?? null) : null;
  const priceAge = live ? now / 1000 - Number(live.publishTime) : null;
  const stale = !!s && priceAge !== null && priceAge > Number(s.maxPriceAgeSecs);
  let quote: ReturnType<typeof quoteSwap> = null;
  let quoteError: string | null = null;
  if (s && live && amount) {
    try {
      quote = quoteSwap({ ...s, price: live.price, confBps: live.confBps }, pool!.reserves, sell === "USDC", amount, holdsOf(pool!, live.price));
      if (!quote) quoteError = "The pool would refuse this order: its output rounds to zero, or the pool can't pay it from its free liquidity.";
    } catch (e) {
      quoteError = (e as Error).message;
    }
  }
  const wallet = holdings.data?.amounts;
  const funding = swapFunding({
    side: sell,
    funded: !!ledger?.funded,
    amount,
    shielded: balance ? balance[sell] : null,
    wallet: wallet ? walletSpendable(wallet[sell], sell) : null,
  });
  const goShield = (need?: bigint) => onShield(sell, need);

  // One button, walking you through whatever comes next.
  let label = "Swap privately";
  let disabled = false;
  let onClick: () => void = () => void doSwap();
  let hint: string | null = null;
  if (!accountId) {
    label = connecting ? "Connecting…" : "Connect wallet";
    onClick = () => void connect();
  } else if (!s) {
    label = "No pool yet";
    disabled = true;
    hint = "The pool's liquidity provider creates it on the Pool page.";
  } else if (!pool!.compDefsReady || !pool!.mxeKey || !s.flowSeeded) {
    label = "Pool starting up";
    disabled = true;
    hint = !pool!.compDefsReady ? "The pool's circuits aren't registered on this cluster yet." : !pool!.mxeKey ? "The Arcium cluster is still generating the pool's key." : "The pool's first epoch hasn't started (Pool page).";
  } else if (s.exitMode) {
    label = "Pool in exit mode";
    disabled = true;
  } else if (!key) {
    label = unlocking ? "Check your wallet…" : "Unlock shielded balance";
    onClick = () => void unlock();
  } else if (locked) {
    label = "Moving your funds…";
    disabled = true;
  } else if (!ledger || funding.kind === "start") {
    label = `Shield ${sell} to start`;
    onClick = () => goShield(amount ?? undefined);
    hint = "Move funds from your wallet once, then swap privately as often as you like.";
  } else if (unreadable) {
    label = "Can't read this balance";
    disabled = true;
    hint = "This private balance was opened with a different key.";
  } else if (ledger.pendingSince !== 0n) {
    label = "Waiting for your last request…";
    disabled = true;
  } else if (ledger.waitsFor.base || ledger.waitsFor.quote) {
    label = "Epoch settling…";
    disabled = true;
    hint = OTHER_POOL;
  } else if (s.settleSince !== 0n || s.closing) {
    label = "Epoch settling…";
    disabled = true;
    hint = "New orders wait a few seconds while the epoch settles.";
  } else if (!amount) {
    label = "Enter an amount";
    disabled = true;
  } else if (funding.kind === "shield") {
    label = funding.label;
    onClick = () => goShield(funding.shortfall);
    hint = "Swaps spend your shielded balance only. Your wallet has enough to top it up.";
  } else if (funding.kind === "short") {
    label = funding.label;
    disabled = true;
  } else if (stale && !pool?.pyth) {
    label = "No fresh price";
    disabled = true;
  } else if (!quote) {
    disabled = true;
  }

  // Only once the order is ready to send: its own epoch would settle as your order alone.
  const quiet = !disabled && label === "Swap privately" && !!s && othersInEpoch(pool!.address, s, ledger?.swapEpoch ?? null) === 0;

  async function doSwap() {
    if (!SHADE_POOL || !s || !pool?.mxeKey || !key || !amount || !accountId || !ledger) return;
    const cfg = SHADE_POOL;
    const mxe = pool.mxeKey;
    const buyBase = sell === "USDC";
    // Where the push account is in use (devnet), the server posts a fresh Pyth price into it after
    // you approve and before the swap is sent, and the swap refreshes from it. refresh_price accepts
    // an update as new as the pool's, so including it is safe even if nothing newer gets posted.
    const posts = postsPrice(pool);
    const sentEpoch = s.epoch;
    const ok = await step(
      "swap",
      async (offset) => {
        const order = encryptOrder(key, mxe, buyBase, amount);
        return [...(await priceRefreshIxs(pool)), ...(await orderIxs({ cfg, kind: "swap", payer: accountId, pool: { address: pool.address, state: s }, account: ledger, offset, order }))];
      },
      "Swapped privately",
      "Sealing your order for the Arcium cluster…",
      undefined,
      posts ? { beforeSend: () => postFreshPrice("sol") } : undefined,
    );
    if (ok) {
      noteOrderSent(pool.address, sentEpoch);
      setText("");
    }
  }

  const fill = quote ? human(quote.amountOut, buy) : null;
  const price = live ? Number(live.price) / 1e6 : null;

  return (
    <section className="rounded-2xl border border-line-bright/70 bg-panel/85 p-4 backdrop-blur sm:p-5" data-testid="swap-card">
      <div className="rounded-xl border border-line bg-panel-2/70 p-4">
        <div className="flex items-center justify-between text-sm text-dim">
          <span>Sell</span>
          {balance && balance[sell] > 0n && (
            <button type="button" className="font-mono text-xs text-accent hover:underline" onClick={() => setText(amountText(balance[sell], sell))}>
              Max shielded
            </button>
          )}
        </div>
        <div className="mt-2 flex items-center gap-3">
          <input
            aria-label={`Amount of ${sell} to sell`}
            inputMode="decimal"
            placeholder="0.0"
            className="min-w-0 flex-1 bg-transparent font-mono text-3xl outline-none placeholder:text-faint"
            value={text}
            onChange={(e) => setText(e.target.value.replace(",", "."))}
          />
          <TokenChip side={sell} />
        </div>
        {amount && price && <p className="mt-1 font-mono text-xs text-faint">≈ ${fmtUnits(sell === "USDC" ? human(amount, "USDC") : human(amount, "SOL") * price)}</p>}
      </div>

      <div className="relative z-10 -my-3 flex justify-center">
        <button
          type="button"
          aria-label="Swap sell and buy"
          className="rounded-full border border-line-bright bg-panel px-2.5 py-1.5 text-dim transition hover:rotate-180 hover:text-accent"
          onClick={() => {
            setSell(buy);
            setText(fill !== null ? String(Number(fill.toFixed(decimalsOf(buy)))) : "");
          }}
        >
          ⇅
        </button>
      </div>

      <div className="rounded-xl border border-line bg-panel-2/40 p-4">
        <p className="text-sm text-dim">Buy</p>
        <div className="mt-2 flex items-center gap-3">
          <span className={cx("min-w-0 flex-1 truncate font-mono text-3xl", fill === null && "text-faint")}>{fill === null ? "0.0" : fmtUnits(fill)}</span>
          <TokenChip side={buy} />
        </div>
      </div>

      {quote && (
        <p className="mt-3 flex flex-wrap justify-between gap-x-4 font-mono text-xs text-dim">
          <span>1 SOL = {fmtUnits(Number(quote.fillPrice) / 1e6)} USDC</span>
          <span>cost {quote.spreadBps / 100}%, fee included</span>
        </p>
      )}
      {quoteError && <p className="mt-3 text-xs text-warn">{quoteError}</p>}
      {!lastOk && <p className="mt-3 text-xs text-warn">The pool&apos;s circuit refused your last request (balance, cap or liquidity). Nothing moved.</p>}

      <Button className="mt-4 w-full rounded-xl py-3.5 text-base" loading={busy === "swap" || unlocking} disabled={disabled || (!!busy && busy !== "swap")} onClick={onClick}>
        {label}
      </Button>
      {hint && <p className="mt-2 text-center text-xs text-faint">{hint}</p>}
      {quiet && <p className="mt-2 text-center text-xs text-warn">{quietEpochText("swap")}</p>}
      <ErrorNote error={error ?? unlockError} />
    </section>
  );
}
