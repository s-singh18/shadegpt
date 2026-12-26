"use client";
// The swap card: sell one side of your private balance for the other at the pool's price. The order
// (side and size) is encrypted in this tab to the Arcium cluster; the chain sees only that your
// ledger was touched. It fills inside your private balance at once; tokens move between the pool's
// accounts only as the epoch's net, when the epoch settles.
import { PYTH_SOL_USD_PUSH_ACCOUNT, encryptOrder, fillPrice, quoteSwap, refreshPriceIx, swapIx, withdrawSettled, ledgerAddress } from "@shade/shared/shadePool";
import { useState } from "react";
import { postFreshPrice } from "@/lib/client/pyth";
import { PYTH_ACCOUNTS, SHADE_POOL, unlockLedgerKey } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { Button, ErrorNote, cx, fmtUnits, useNow } from "../ui";
import { type Side, decimalsOf, human, parseAmount, usePrivateBalance, useShadeAction } from "./common";

const other = (s: Side): Side => (s === "SOL" ? "USDC" : "SOL");

function TokenChip({ side }: { side: Side }) {
  return (
    <span className="inline-flex items-center gap-2 rounded-full border border-line-bright bg-panel-2 px-3 py-1.5 font-mono text-sm font-semibold">
      <span aria-hidden className={cx("inline-block size-5 rounded-full", side === "SOL" ? "bg-linear-to-br from-[#9945FF] to-[#14F195]" : "bg-[#2775CA]")} />
      {side}
    </span>
  );
}

export function SwapCard() {
  const { accountId, connect, connecting, requireWallet } = useApp();
  const { pool, ledger, key, balance, unreadable, lastOk } = usePrivateBalance();
  const { step, busy, error, setError } = useShadeAction();
  const [sell, setSell] = useState<Side>("USDC");
  const [text, setText] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const now = useNow(1000);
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
      quote = quoteSwap({ ...s, price: live.price, confBps: live.confBps }, pool!.reserves, sell === "USDC", amount);
      if (!quote) quoteError = "The pool would refuse this order: its output rounds to zero, or the pool's liquidity can't pay it.";
    } catch (e) {
      quoteError = (e as Error).message;
    }
  }
  const have = balance ? balance[sell] : null;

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
    label = unlocking ? "Check your wallet…" : "Unlock private balance";
    onClick = () => void unlock();
  } else if (!ledger || !ledger.funded) {
    label = "Shield SOL or USDC to start";
    disabled = true;
    hint = "Shield some SOL or USDC into your private balance (right) first. Shielded funds stay yours 1:1.";
  } else if (unreadable) {
    label = "Can't read this balance";
    disabled = true;
    hint = "This private balance was opened with a different key.";
  } else if (ledger.pendingSince !== 0n) {
    label = "Waiting for your last request…";
    disabled = true;
  } else if (s.settleSince !== 0n || s.closing) {
    label = "Epoch settling…";
    disabled = true;
    hint = "New orders wait a few seconds while the epoch settles.";
  } else if (!amount) {
    label = "Enter an amount";
    disabled = true;
  } else if (have !== null && amount > have) {
    label = `Not enough private ${sell}`;
    disabled = true;
  } else if (stale && !pool?.pyth) {
    label = "No fresh price";
    disabled = true;
  } else if (!quote) {
    disabled = true;
  }

  async function unlock() {
    setUnlocking(true);
    setError(null);
    try {
      await unlockLedgerKey(await requireWallet());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setUnlocking(false);
    }
  }

  async function doSwap() {
    if (!SHADE_POOL || !s || !pool?.mxeKey || !key || !amount || !accountId) return;
    const cfg = SHADE_POOL;
    const mxe = pool.mxeKey;
    const buyBase = sell === "USDC";
    // Where the push account is in use (devnet), the server posts a fresh Pyth price into it after
    // you approve and before the swap is sent, and the swap refreshes from it. refresh_price accepts
    // an update as new as the pool's, so including it is safe even if nothing newer gets posted.
    const posts = PYTH_ACCOUNTS.includes(PYTH_SOL_USD_PUSH_ACCOUNT);
    const ok = await step(
      "swap",
      async (offset) => {
        const p = fillPrice(s, pool.pyth);
        const refreshFrom = posts ? PYTH_SOL_USD_PUSH_ACCOUNT : p.refreshFrom;
        const order = encryptOrder(key, mxe, buyBase, amount);
        const ledgerAddr = await ledgerAddress(cfg.programId, pool.address, accountId);
        return [
          ...(refreshFrom ? [refreshPriceIx({ programId: cfg.programId, pool: pool.address, priceUpdate: refreshFrom, reserveBase: s.reserveBase, reserveQuote: s.reserveQuote })] : []),
          await swapIx({ cfg, payer: accountId, pool: pool.address, ledger: ledgerAddr, reserveBase: s.reserveBase, reserveQuote: s.reserveQuote, offset, order }),
        ];
      },
      "Swapped privately",
      "Sealing your order for the Arcium cluster…",
      undefined,
      posts ? { beforeSend: postFreshPrice } : undefined,
    );
    if (ok) setText("");
  }

  const fill = quote ? human(quote.amountOut, buy) : null;
  const price = live ? Number(live.price) / 1e6 : null;

  return (
    <section className="rounded-2xl border border-line-bright/70 bg-panel/85 p-4 backdrop-blur sm:p-5" data-testid="swap-card">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex gap-1">
          <span className="rounded-full bg-accent/15 px-3 py-1.5 text-sm font-semibold text-accent">Private</span>
          <span className="cursor-not-allowed rounded-full px-3 py-1.5 text-sm text-faint" title="Direct swaps through Jupiter run on mainnet only">
            Direct
          </span>
        </div>
        {s && (
          <span className="font-mono text-xs text-faint">
            fee {s.feeBps / 100}% · price {priceAge === null ? "—" : `${Math.max(0, Math.round(priceAge))} s old`}
          </span>
        )}
      </div>

      <div className="rounded-xl border border-line bg-panel-2/70 p-4">
        <div className="flex items-center justify-between text-sm text-dim">
          <span>Sell</span>
          {have !== null && (
            <button type="button" className="font-mono text-xs text-faint hover:text-accent" onClick={() => setText(String(human(have, sell)))}>
              Private: {fmtUnits(human(have, sell))} {sell} · Max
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
        <div className="flex items-center justify-between text-sm text-dim">
          <span>Buy</span>
          {balance && (
            <span className="font-mono text-xs text-faint">
              Private: {fmtUnits(human(balance[buy], buy))} {buy}
            </span>
          )}
        </div>
        <div className="mt-2 flex items-center gap-3">
          <span className={cx("min-w-0 flex-1 truncate font-mono text-3xl", fill === null && "text-faint")}>{fill === null ? "0.0" : fmtUnits(fill)}</span>
          <TokenChip side={buy} />
        </div>
      </div>

      {quote && (
        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-xs text-dim">
          <dt>Fills at</dt>
          <dd className="text-right">
            {fmtUnits(Number(quote.fillPrice) / 1e6)} USDC / SOL ({sell === "USDC" ? "ask" : "bid"})
          </dd>
          <dt>Spread</dt>
          <dd className="text-right">{quote.spreadBps} bps, fee included</dd>
          <dt>Settles</dt>
          <dd className="text-right">in your private balance, now</dd>
        </dl>
      )}
      {quoteError && <p className="mt-3 text-xs text-warn">{quoteError}</p>}
      {stale && pool?.pyth && <p className="mt-3 text-xs text-dim">The pool&apos;s stored price is old; this swap {PYTH_ACCOUNTS.includes(PYTH_SOL_USD_PUSH_ACCOUNT) ? "posts a fresh Pyth price and refreshes from it" : "refreshes it from Pyth in the same transaction"}.</p>}
      {!lastOk && <p className="mt-3 text-xs text-warn">The pool&apos;s circuit refused your last request (balance, cap or liquidity). Nothing moved.</p>}

      <Button className="mt-4 w-full rounded-xl py-3.5 text-base" loading={busy === "swap" || unlocking} disabled={disabled || (!!busy && busy !== "swap")} onClick={onClick}>
        {label}
      </Button>
      {hint && <p className="mt-2 text-center text-xs text-faint">{hint}</p>}
      {ledger && s && !withdrawSettled(ledger, s) && <p className="mt-2 text-center text-xs text-faint">Withdrawals open once the current epoch settles (about a minute).</p>}
      <ErrorNote error={error} />
    </section>
  );
}
