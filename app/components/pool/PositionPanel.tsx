"use client";
// The pool page's action panel. Provide moves custody into the reserve for shares; Withdraw burns
// shares and pays their value back into custody, as the asset you pick. Both are sealed orders run
// by the Arcium cluster (the provide_v2 circuit): what you move, and which way, stays encrypted, and
// an order the pool can't honour exactly (balance, dust, reserve) is refused whole, never reduced.
import { encryptLpOrder, fillPrice, ledgerAddress, provideIx, quoteProvide, withdrawSettled } from "@shade/shared/shadePool";
import { useState } from "react";
import { postFreshPrice } from "@/lib/client/pyth";
import { POSTS_PRICE, SHADE_POOL, priceRefreshIxs, unlockLedgerKey } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { Button, ErrorNote, Loading, fmtUnits, usd } from "../ui";
import { type Side, human, parseAmount, usePrivateBalance, useShadeAction } from "../swap/common";
import { positionValue } from "./stats";

const input = "w-full min-w-0 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono";
const PCTS = [25, 50, 75, 100] as const;

function SideSelect({ value, onChange, label }: { value: Side; onChange: (s: Side) => void; label: string }) {
  return (
    <select aria-label={label} className="rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5" value={value} onChange={(e) => onChange(e.target.value as Side)}>
      <option value="USDC">USDC</option>
      <option value="SOL">SOL</option>
    </select>
  );
}

export function PositionPanel({ tab }: { tab: "details" | "provide" | "withdraw" }) {
  const { accountId, connect, requireWallet } = useApp();
  const { pool, ledger, key, balance, shares, unreadable, lastOk } = usePrivateBalance();
  const { step, busy, error, setError } = useShadeAction();
  const [side, setSide] = useState<Side>("USDC");
  const [text, setText] = useState("");
  const [outSide, setOutSide] = useState<Side>("USDC");
  const [pct, setPct] = useState<number>(50);
  const [unlocking, setUnlocking] = useState(false);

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

  if (!key) {
    return (
      <div className="space-y-3 text-sm">
        <p className="text-dim">
          Unlocking asks your wallet to sign one message. Your balance key is derived from it in this tab and is never sent anywhere; the same wallet always gets the same key.
        </p>
        <Button loading={unlocking} disabled={unlocking} onClick={() => void unlock()}>
          Unlock
        </Button>
        <ErrorNote error={error} />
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
      return quoteProvide(quoteInputs, pool.reserves, order);
    } catch {
      return null; // the pool refuses to quote (spread over its ceiling, no price)
    }
  };

  const send = (name: string, order: { add: boolean; isBase: boolean; amount: bigint }, success: string, progress: string) =>
    step(
      name,
      async (offset) => {
        const sealed = encryptLpOrder(key, pool.mxeKey!, order);
        const ledgerAddr = await ledgerAddress(cfg.programId, pool.address, accountId);
        return [
          ...priceRefreshIxs(pool),
          await provideIx({
            cfg,
            payer: accountId,
            pool: pool.address,
            ledger: ledgerAddr,
            reserveBase: s.reserveBase,
            reserveQuote: s.reserveQuote,
            offset,
            order: sealed,
          }),
        ];
      },
      success,
      progress,
      undefined,
      POSTS_PRICE ? { beforeSend: postFreshPrice } : undefined,
    );

  const blocked = !ledger?.funded
    ? "Shield SOL or USDC on the Swap page first: providing moves funds from your custody."
    : !ready
      ? s.exitMode
        ? "The pool is in exit mode."
        : s.totalShares === 0n
          ? "The reserve hasn't been seeded yet."
          : "The pool isn't ready yet (its circuits, key or first epoch)."
      : settling
        ? "The pool is settling an epoch; try again in a moment."
        : pending
          ? "A request on your balance is in flight."
          : null;

  if (tab === "details") {
    const settled = !ledger || withdrawSettled(ledger, s);
    return (
      <div className="space-y-3 text-sm" data-testid="position-details">
        <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim">
          <dt>Custody SOL</dt>
          <dd className="text-right">{balance ? fmtUnits(human(balance.SOL, "SOL")) : "—"}</dd>
          <dt>Custody USDC</dt>
          <dd className="text-right">{balance ? fmtUnits(human(balance.USDC, "USDC")) : "—"}</dd>
          <dt>Reserve value</dt>
          <dd className="text-right">{mine ? usd(mine.usd) : "—"}</dd>
          <dt>Share of pool</dt>
          <dd className="text-right">{mine ? `${mine.pct.toFixed(2)}%` : "—"}</dd>
        </dl>
        {unreadable && <p className="text-xs text-warn">This private balance doesn&apos;t open with this wallet&apos;s key.</p>}
        {!settled && <p className="text-xs text-faint">Unshielding waits for the epoch of your last swap or liquidity move to settle (about a minute).</p>}
        <p className="text-xs text-faint">
          The reserve is the other side of every swap. Its value moves with SOL&apos;s price and with what traders win or lose against the pool, and the fee accrues to it. You can
          lose money in it. Your position stays private: only the epoch&apos;s net share change is public.
        </p>
      </div>
    );
  }

  if (tab === "provide") {
    const amount = parseAmount(text, side);
    const have = balance ? balance[side] : 0n;
    const q = amount ? quote({ add: true, isBase: side === "SOL", amount }) : null;
    const over = !!amount && amount > have;
    return (
      <div className="space-y-3 text-sm">
        <p className="text-xs text-faint">Move from custody into the reserve. Shares are priced at the reserve&apos;s value; SOL counts at the pool&apos;s bid.</p>
        <div className="flex gap-2">
          <SideSelect value={side} onChange={setSide} label="Provide asset" />
          <input aria-label="Provide amount" inputMode="decimal" placeholder="0.0" className={input} value={text} onChange={(e) => setText(e.target.value)} />
          <Button variant="ghost" className="px-2 text-xs" onClick={() => setText(String(human(have, side)))}>
            Max
          </Button>
        </div>
        <p className="font-mono text-xs text-dim">
          In custody: {balance ? fmtUnits(human(have, side)) : "—"} {side}
          {q && ` · ≈ ${usd(Number(q.value) / 1e6)} → ${fmtUnits(Number(q.out) / 1e6)}M shares`}
        </p>
        {amount && !q && <p className="text-xs text-warn">The pool would refuse this: too small to mint a share, or it can&apos;t price right now.</p>}
        {over && <p className="text-xs text-warn">More than you have in custody.</p>}
        {blocked && <p className="text-xs text-dim">{blocked}</p>}
        {!lastOk && <p className="text-xs text-warn">The pool&apos;s circuit refused your last request (balance, cap or reserve). Nothing moved.</p>}
        <Button
          className="w-full"
          loading={busy === "provide"}
          disabled={!!busy || !!blocked || !amount || !q || over}
          onClick={() =>
            void send(
              "provide",
              { add: true, isBase: side === "SOL", amount: amount! },
              `Moved ${fmtUnits(human(amount!, side))} ${side} into the reserve`,
              "Sealing your order for the Arcium cluster…",
            ).then((ok) => ok && setText(""))
          }
        >
          Move to reserve
        </Button>
        <ErrorNote error={error} />
      </div>
    );
  }

  // withdraw
  const burn = shares !== null ? (shares * BigInt(pct)) / 100n : 0n;
  const q = burn > 0n ? quote({ add: false, isBase: outSide === "SOL", amount: burn }) : null;
  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs text-faint">Burn reserve shares and take their value back into custody, as SOL (at the pool&apos;s ask) or USDC.</p>
      <div className="flex flex-wrap gap-2">
        {PCTS.map((p) => (
          <Button key={p} variant={pct === p ? "primary" : "ghost"} className="px-3 py-1 text-xs" onClick={() => setPct(p)}>
            {p}%
          </Button>
        ))}
        <SideSelect value={outSide} onChange={setOutSide} label="Receive asset" />
      </div>
      <p className="font-mono text-xs text-dim">
        {shares !== null ? `${fmtUnits(Number(burn) / 1e6)}M of ${fmtUnits(Number(shares) / 1e6)}M shares` : "—"}
        {q && ` → ≈ ${fmtUnits(human(q.out, outSide))} ${outSide} (${usd(Number(q.value) / 1e6)})`}
      </p>
      {burn > 0n && !q && <p className="text-xs text-warn">The pool would refuse this: too small, or the reserve is short of {outSide}. Try the other asset.</p>}
      {shares === 0n && <p className="text-xs text-dim">You have no reserve shares yet.</p>}
      {blocked && <p className="text-xs text-dim">{blocked}</p>}
      {!lastOk && <p className="text-xs text-warn">The pool&apos;s circuit refused your last request (balance, cap or reserve). Nothing moved.</p>}
      <Button
        variant="ghost"
        className="w-full"
        loading={busy === "remove"}
        disabled={!!busy || !!blocked || burn === 0n || !q}
        onClick={() =>
          void send(
            "remove",
            { add: false, isBase: outSide === "SOL", amount: burn },
            `Moved ${pct}% of your reserve shares back to custody`,
            "Sealing your order for the Arcium cluster…",
          )
        }
      >
        Move to custody
      </Button>
      <ErrorNote error={error} />
    </div>
  );
}
