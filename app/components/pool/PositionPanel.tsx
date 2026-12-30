"use client";
// The pool page's action panel, laid out like Orca's position panel. Add moves part of your private
// balance into the pool's liquidity for shares; Withdraw burns shares and pays their value back into
// your private balance, as the asset you pick. Both are sealed orders run by the Arcium cluster (the
// provide_v2 circuit): what you move, and which way, stays encrypted, and an order the pool can't
// honour exactly (balance, dust, liquidity) is refused whole, never reduced.
import { orderIxs } from "@shade/shared/privateAccount";
import { encryptLpOrder, fillPrice, quoteProvide } from "@shade/shared/shadePool";
import { useState } from "react";
import { postFreshPrice } from "@/lib/client/pyth";
import { SHADE_POOL, holdsOf, liquidityBlock, liquidityPrices, postsPrice, priceRefreshIxs } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { noteOrderSent, othersInEpoch, quietEpochText } from "@/lib/client/quietEpoch";
import { Button, ErrorNote, Loading, cx, fmtUnits, usd, useNow } from "../ui";
import { OTHER_POOL, type Side, human, parseAmount, usePrivateBalance, useShadeAction, useUnlock } from "../swap/common";
import { SettingsNotice } from "../perps/SettingsNotice";
import { LpRisk } from "./LpRisk";
import { fmtPct, poolStats, positionValue } from "./stats";

export type PositionTab = "details" | "add" | "withdraw";

const PCTS = [25, 50, 75, 100] as const;

/** The withdraw share the user typed: above 0 and at most 100, to two decimals. Out of range is refused, never clamped. */
function pctValue(text: string): number | null {
  const n = text.trim() === "" ? NaN : Number(text);
  return Number.isFinite(n) && n > 0 && n <= 100 ? n : null;
}

function SideSelect({ value, onChange, label }: { value: Side; onChange: (s: Side) => void; label: string }) {
  return (
    <select
      aria-label={label}
      className="rounded-full border border-line-bright bg-panel px-3 py-1.5 font-mono text-sm font-semibold"
      value={value}
      onChange={(e) => onChange(e.target.value as Side)}
    >
      <option value="USDC">USDC</option>
      <option value="SOL">SOL</option>
    </select>
  );
}

/** A row of percentage chips, Orca-style. */
function PctChips({ value, onPick, label }: { value: number | null; onPick: (p: number) => void; label: string }) {
  return (
    <div className="grid grid-cols-4 gap-1.5" role="group" aria-label={label}>
      {PCTS.map((p) => (
        <button
          key={p}
          type="button"
          aria-pressed={value === p}
          onClick={() => onPick(p)}
          className={cx(
            "rounded-sm border py-1 font-mono text-xs transition",
            value === p ? "border-accent/70 bg-accent/10 text-accent" : "border-line-bright text-dim hover:border-accent/50 hover:text-text",
          )}
        >
          {p === 100 ? "Max" : `${p}%`}
        </button>
      ))}
    </div>
  );
}

/** "Label    current → next" rows, for the preview under an amount. */
function Change({ label, now, next }: { label: string; now: string; next?: string | null }) {
  return (
    <div className="flex items-center justify-between font-mono text-xs">
      <span className="text-faint">{label}</span>
      <span className="text-dim">
        {now}
        {next && (
          <>
            {" "}
            → <span className="text-text">{next}</span>
          </>
        )}
      </span>
    </div>
  );
}

/**
 * Shares in whole shares. One share is 10^6 raw units, the unit share value is quoted in (1.0000 at
 * launch, so a $5 add mints about 5 shares).
 */
export function fmtShares(raw: bigint): string {
  return fmtUnits(Number(raw) / 1e6);
}

export function PositionPanel({ tab }: { tab: PositionTab }) {
  const { accountId, connect } = useApp();
  const { pool, ledger, key, balance, shares, unreadable, lastOk } = usePrivateBalance();
  const { step, busy, error } = useShadeAction();
  const [side, setSide] = useState<Side>("USDC");
  const [text, setText] = useState("");
  const [outSide, setOutSide] = useState<Side>("USDC");
  const [pctText, setPctText] = useState("50");
  const { unlock, unlocking, error: unlockError } = useUnlock();
  const now = useNow(5_000);

  if (!SHADE_POOL) return null;
  if (!accountId) {
    return (
      <div className="space-y-3 text-sm">
        <p className="text-dim">Connect a wallet to see your position.</p>
        <Button onClick={() => void connect()}>Connect wallet</Button>
      </div>
    );
  }
  if (!pool) return <Loading label="Reading the pool…" />;
  const s = pool.state;
  if (!s) return <p className="text-sm text-dim">No pool on this cluster yet. Its admin section is on the left.</p>;
  const cfg = SHADE_POOL;

  if (!key) {
    return (
      <div className="space-y-3 text-sm">
        <p className="text-dim">
          Unlocking asks your wallet to sign one message. Your balance key is derived from it and is never sent anywhere. It stays in this browser, encrypted, until you disconnect.
        </p>
        <Button loading={unlocking} disabled={unlocking} onClick={() => void unlock()}>
          Unlock
        </Button>
        <ErrorNote error={unlockError} />
      </div>
    );
  }

  const mine = shares !== null ? positionValue(pool, shares) : null;
  const pending = !!ledger && ledger.pendingSince !== 0n;
  const settling = s.settleSince !== 0n || s.closing;
  const ready = !!pool.mxeKey && pool.compDefsReady && s.flowSeeded && !s.exitMode && s.totalShares > 0n;
  const priced = fillPrice(s, pool.pyth);
  const quoteInputs = { ...s, price: priced.price, confBps: priced.confBps };
  const quote = (order: { add: boolean; isBase: boolean; amount: bigint }) => {
    try {
      return quoteProvide(quoteInputs, pool.reserves, order, holdsOf(pool, priced.price));
    } catch {
      return null; // the pool refuses to quote (spread over its ceiling, no price)
    }
  };

  const quiet = othersInEpoch(pool.address, s, ledger?.swapEpoch ?? null) === 0;
  const sentEpoch = s.epoch;
  const send = (name: string, order: { add: boolean; isBase: boolean; amount: bigint }, success: string, progress: string) =>
    step(
      name,
      async (offset) => {
        const sealed = encryptLpOrder(key, pool.mxeKey!, order);
        return [...(await priceRefreshIxs(pool, liquidityPrices(pool))), ...(await orderIxs({ cfg, kind: "provide", payer: accountId, pool: { address: pool.address, state: s }, account: ledger!, offset, order: sealed }))];
      },
      success,
      progress,
      undefined,
      postsPrice(pool) ? { beforeSend: () => postFreshPrice(liquidityPrices(pool)), maxClaims: liquidityPrices(pool) === "perps" ? 1 : undefined } : undefined,
    ).then((ok) => {
      if (ok) noteOrderSent(pool.address, sentEpoch);
      return ok;
    });

  const blocked = !ledger?.funded
    ? tab === "withdraw"
      ? "Nothing in the pool to withdraw yet. Add from your private balance on the Add tab first."
      : "Shield SOL or USDC first (Private balance tab, below): adding moves funds from your private balance."
    : !ready
      ? s.exitMode
        ? "The pool is in exit mode."
        : s.totalShares === 0n
          ? "The pool's liquidity hasn't been seeded yet."
          : "The pool isn't ready yet (its circuits, key or first epoch)."
      : settling
        ? "The pool is settling an epoch; try again in a moment."
        : pending
          ? "A request on your balance is in flight."
          : ledger.waitsFor.base || ledger.waitsFor.quote
            ? OTHER_POOL
            : liquidityBlock(pool, now / 1000);

  const st = poolStats(pool);
  const privateUsd = balance ? human(balance.SOL, "SOL") * st.price + human(balance.USDC, "USDC") : null;

  if (tab === "details") {
    const settled = !ledger || (ledger.settled.base && ledger.settled.quote);
    return (
      <div className="space-y-4 text-sm" data-testid="position-details">
        <div className="grid grid-cols-2 gap-3 rounded-md border border-line bg-panel-2/50 p-4">
          <div>
            <p className="text-xs text-faint">In the pool</p>
            <p className="mt-1 font-mono text-xl">{mine ? usd(mine.usd) : "—"}</p>
            <p className="font-mono text-xs text-dim">{mine ? `${mine.pct.toFixed(2)}% of pool` : ""}</p>
          </div>
          <div>
            <p className="text-xs text-faint">Private balance</p>
            <p className="mt-1 font-mono text-xl">{privateUsd !== null ? usd(privateUsd) : "—"}</p>
            <p className="font-mono text-xs text-dim">tradable, earns nothing</p>
          </div>
        </div>
        <dl className="grid grid-cols-2 gap-y-1.5 font-mono text-xs text-dim">
          <dt className="text-faint">Private SOL</dt>
          <dd className="text-right">{balance ? fmtUnits(human(balance.SOL, "SOL")) : "—"}</dd>
          <dt className="text-faint">Private USDC</dt>
          <dd className="text-right">{balance ? fmtUnits(human(balance.USDC, "USDC")) : "—"}</dd>
          <dt className="text-faint">Pool shares</dt>
          <dd className="text-right">{shares !== null ? fmtShares(shares) : "—"}</dd>
          <dt className="text-faint">Share value</dt>
          <dd className="text-right">{st.shareValue ? st.shareValue.toFixed(4) : "—"}</dd>
          <dt className="text-faint">Est. APR (7d)</dt>
          <dd className="text-right">{fmtPct(st.apr7d)}</dd>
        </dl>
        {unreadable && <p className="text-xs text-warn">This private balance doesn&apos;t open with this wallet&apos;s key.</p>}
        {!settled && <p className="text-xs text-faint">Unshielding waits for the epoch of your last swap or liquidity move to settle (about a minute).</p>}
        <p className="text-xs text-faint">
          The pool is the other side of every swap. Its value moves with SOL&apos;s price and with what traders win or lose against it, and the fee accrues to it. You can lose
          money in it. Your position stays private: only the epoch&apos;s net share change is public.
        </p>
      </div>
    );
  }

  if (tab === "add") {
    const amount = parseAmount(text, side);
    const have = balance ? balance[side] : 0n;
    const q = amount ? quote({ add: true, isBase: side === "SOL", amount }) : null;
    const over = !!amount && amount > have;
    const haveH = human(have, side);
    const typed = amount ? human(amount, side) : 0;
    const pctNow = haveH > 0 && typed > 0 ? Math.round((typed / haveH) * 100) : null;
    const amountUsd = typed * (side === "SOL" ? st.price : 1);
    return (
      <div className="space-y-3 text-sm">
        <LpRisk live={!!pool.perps} />
        <SettingsNotice />
        <p className="text-xs text-faint">Add from your private balance to the pool&apos;s liquidity to earn the fee. Shares are priced at the pool&apos;s value; SOL counts at the pool&apos;s bid.</p>
        <div className="rounded-md border border-line-bright bg-panel-2/60 p-3 focus-within:border-accent/60">
          <div className="flex items-center gap-2">
            <input
              aria-label="Add amount"
              inputMode="decimal"
              placeholder="0"
              className="w-full min-w-0 bg-transparent font-mono text-2xl placeholder:text-faint focus:outline-none"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <SideSelect value={side} onChange={setSide} label="Add asset" />
          </div>
          <div className="mt-1 flex items-center justify-between font-mono text-xs text-faint">
            <span>{typed > 0 ? usd(amountUsd) : "$0.00"}</span>
            <button type="button" className="hover:text-accent" onClick={() => setText(String(haveH))} aria-label={`Use all ${fmtUnits(haveH)} ${side}`}>
              Private: <span className="text-dim underline">{balance ? fmtUnits(haveH) : "—"}</span>
            </button>
          </div>
        </div>
        <PctChips label="Share of your private balance" value={pctNow} onPick={(p) => setText(String((haveH * p) / 100))} />
        <div className="space-y-1.5 rounded-md border border-line bg-panel-2/40 p-3">
          <p className="text-xs font-semibold text-dim">New position</p>
          <Change label="In the pool" now={mine ? usd(mine.usd) : "—"} next={q && mine ? usd(mine.usd + Number(q.value) / 1e6) : null} />
          <Change label={`Private ${side}`} now={balance ? fmtUnits(haveH) : "—"} next={amount && !over ? fmtUnits(haveH - typed) : null} />
          {q && <Change label="Shares minted" now={fmtShares(q.out)} />}
        </div>
        {amount && !q && <p className="text-xs text-warn">The pool would refuse this: too small to mint a share, or it can&apos;t price right now.</p>}
        {over && <p className="text-xs text-warn">More than your private balance holds.</p>}
        {blocked && <p className="text-xs text-dim">{blocked}</p>}
        {!lastOk && <p className="text-xs text-warn">The pool&apos;s circuit refused your last request (balance, cap or liquidity). Nothing moved.</p>}
        {!busy && !blocked && !!amount && !!q && !over && quiet && <p className="text-xs text-warn">{quietEpochText("lp")}</p>}
        <Button
          className="w-full"
          loading={busy === "provide"}
          disabled={!!busy || !!blocked || !amount || !q || over}
          onClick={() =>
            void send(
              "provide",
              { add: true, isBase: side === "SOL", amount: amount! },
              `Added ${fmtUnits(human(amount!, side))} ${side} to the pool`,
              "Sealing your order for the Arcium cluster…",
            ).then((ok) => ok && setText(""))
          }
        >
          Add to pool
        </Button>
        <ErrorNote error={error} />
      </div>
    );
  }

  // withdraw
  const pctN = pctValue(pctText);
  const bps = pctN === null ? 0n : BigInt(Math.round(pctN * 100));
  const burn = shares !== null ? (shares * bps) / 10000n : 0n;
  const pctLabel = pctN === null ? "" : `${Number(pctN.toFixed(2))}%`;
  const q = burn > 0n ? quote({ add: false, isBase: outSide === "SOL", amount: burn }) : null;
  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs text-faint">Withdraw from the pool back to your private balance, as SOL (at the pool&apos;s ask) or USDC.</p>
      <div className="rounded-md border border-line-bright bg-panel-2/60 p-3 focus-within:border-accent/60">
        <p className="text-xs text-faint">Withdraw</p>
        <div className="mt-1 flex items-baseline gap-1 font-mono text-2xl">
          <input
            aria-label="Withdraw percentage"
            inputMode="decimal"
            placeholder="0"
            className="w-full min-w-0 bg-transparent placeholder:text-faint focus:outline-none"
            value={pctText}
            onFocus={(e) => e.target.select()}
            onChange={(e) => {
              if (/^\d{0,4}(\.\d{0,2})?$/.test(e.target.value)) setPctText(e.target.value);
            }}
          />
          <span aria-hidden="true">%</span>
        </div>
        <p className="font-mono text-xs text-faint">
          {shares !== null ? `${fmtShares(burn)} of ${fmtShares(shares)} shares` : "—"}
          {mine && pctN !== null && ` · ${usd((mine.usd * pctN) / 100)}`}
        </p>
      </div>
      <PctChips label="Share of your position to withdraw" value={pctN} onPick={(p) => setPctText(String(p))} />
      {pctText !== "" && pctN === null && <p className="text-xs text-warn">Enter a share from 0.01% to 100%.</p>}
      <div className="space-y-1.5 rounded-md border border-line bg-panel-2/40 p-3">
        <div className="flex items-center justify-between">
          <p className="text-xs font-semibold text-dim">You receive</p>
          <SideSelect value={outSide} onChange={setOutSide} label="Receive asset" />
        </div>
        <Change label="To your private balance" now={q ? `≈ ${fmtUnits(human(q.out, outSide))} ${outSide}` : "—"} />
        <Change label="In the pool" now={mine ? usd(mine.usd) : "—"} next={mine && q ? usd(Math.max(0, mine.usd - Number(q.value) / 1e6)) : null} />
      </div>
      {burn > 0n && !q && <p className="text-xs text-warn">The pool would refuse this: too small, or the pool doesn&apos;t have that much {outSide}{pool.perps ? " free while trades are open" : ""}. Try a smaller share or the other asset.</p>}
      {shares === 0n && <p className="text-xs text-dim">You have nothing in the pool yet.</p>}
      {blocked && <p className="text-xs text-dim">{blocked}</p>}
      {!lastOk && <p className="text-xs text-warn">The pool&apos;s circuit refused your last request (balance, cap or liquidity). Nothing moved.</p>}
      {!busy && !blocked && burn > 0n && !!q && quiet && <p className="text-xs text-warn">{quietEpochText("lp")}</p>}
      <Button
        className="w-full"
        loading={busy === "remove"}
        disabled={!!busy || !!blocked || burn === 0n || !q}
        onClick={() =>
          void send(
            "remove",
            { add: false, isBase: outSide === "SOL", amount: burn },
            `Withdrew ${pctLabel} of your pool position to your private balance`,
            "Sealing your order for the Arcium cluster…",
          )
        }
      >
        Withdraw to private balance
      </Button>
      <ErrorNote error={error} />
    </div>
  );
}
