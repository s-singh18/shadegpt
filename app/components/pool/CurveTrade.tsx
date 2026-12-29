"use client";
// Trading on one curve pool: your private balance in it (shield from the wallet, unshield back) and
// a sealed swap along its curve. Ledgers are per pool, so this balance is separate from the oracle
// pool's and from any other curve pool's; the key that opens it is the same one, derived from one
// wallet signature (shadePool.ts). The order (side, size and its minimum fill) is sealed in this tab
// to the Arcium cluster; the chain sees only that your ledger was touched.
import { lpAdd, lpRemove, quoteSwap } from "@shade/shared/amm";
import { WSOL_MINT } from "@shade/shared";
import {
  depositFromWalletIxs,
  encryptAmmLpOrder,
  encryptAmmOrder,
  initLedgerIx,
  ledgerAddress,
  provideAmmIx,
  swapAmmIx,
  unwrapSolIxs,
  withdrawSettled,
  withdrawToWalletIxs,
} from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import { useEffect, useState } from "react";
import { type CurvePool, curvePoolConfig, readCurveLedger } from "@/lib/client/ammPools";
import { DEFAULT_SLIPPAGE_BPS, SLIPPAGE_BPS, minOutFor, pairedAmount, parseUnits, sharesFraction, shieldable, unitsText } from "@/lib/client/curveTrade";
import { pollKeys, useCurveLedger, useCurveWallet, useLedgerKey } from "@/lib/client/hooks";
import { ledgerPublicKey, ledgerRentSol, openLedger } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, cx, fmtUnits } from "../ui";
import { useShadeAction, useUnlock } from "../swap/common";

const input = "w-full rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm";
const card = "rounded-md border border-line-bright/70 bg-panel/85 p-5";

export interface Pair {
  base: string;
  quote: string;
  /** Decimals of each mint. */
  bd: number;
  qd: number;
}

/** Your ledger on this pool, opened in this tab, and everything the two cards share. */
function useCurveTrade(pool: CurvePool) {
  const { accountId } = useApp();
  const ledger = useCurveLedger(pool.address);
  const wallet = useCurveWallet(pool.address, pool.state.baseMint, pool.state.quoteMint);
  const key = useLedgerKey();
  const l = ledger.data;
  const opened = l && key && pool.mxeKey ? openLedger(l, key, pool.mxeKey) : null;
  const reload = accountId
    ? [pollKeys.curvePool(pool.address), pollKeys.curveLedger(pool.address, accountId), pollKeys.curveWallet(pool.address, accountId)]
    : [pollKeys.curvePool(pool.address)];
  const s = pool.state;
  return {
    accountId,
    key,
    ledger: l,
    reload,
    /** Shielded balance in base units; zero before the first shield; null while locked or unreadable. */
    balance: opened?.verified ? { base: opened.base, quote: opened.quote } : key && accountId && ledger.data === null && !ledger.error ? { base: 0n, quote: 0n } : null,
    /** Your liquidity shares in this pool, null while locked or unreadable. */
    shares: opened?.verified ? opened.shares : key && accountId && ledger.data === null && !ledger.error ? 0n : null,
    unreadable: !!l?.funded && !!key && !!pool.mxeKey && (!opened || !opened.verified),
    lastOk: opened?.ok ?? true,
    /** [base, quote] the wallet holds, null while unread. */
    wallet: wallet.data,
    ready: !!pool.mxeKey && pool.compDefsReady && s.flowSeeded && !s.exitMode,
    pending: !!l && l.pendingSince !== 0n,
    /** The ledger is idle again: what each MPC step waits for. */
    idle: async () => (await readCurveLedger(pool.address, accountId!))?.pendingSince === 0n,
  };
}

/** Why a pool can't take requests right now, or null when it can. */
function notReady(pool: CurvePool): string | null {
  if (pool.state.exitMode) return "This pool is in exit mode: it takes no new requests.";
  if (!pool.compDefsReady) return "The pool's circuits aren't registered on this cluster yet.";
  if (!pool.mxeKey) return "The Arcium cluster is still generating the program's key.";
  if (!pool.state.flowSeeded) return "The pool's first epoch hasn't started (Epoch card).";
  return null;
}

/** Your private balance in this pool, and moving funds between it and your wallet. */
export function CurveBalanceCard({ pool, pair }: { pool: CurvePool; pair: Pair }) {
  const t = useCurveTrade(pool);
  const { connect, connecting } = useApp();
  const { unlock, unlocking, error: unlockError } = useUnlock();
  const { step, send, busy, error } = useShadeAction(t.reload);
  const [isBase, setIsBase] = useState(false);
  const [text, setText] = useState("");
  const s = pool.state;
  const cfg = curvePoolConfig(s);
  const symbol = isBase ? pair.base : pair.quote;
  const decimals = isBase ? pair.bd : pair.qd;
  const nativeSol = (isBase ? s.baseMint : s.quoteMint) === WSOL_MINT;
  const amount = parseUnits(text, decimals);
  const shielded = t.balance ? (isBase ? t.balance.base : t.balance.quote) : null;
  const held = t.wallet ? t.wallet[isBase ? 0 : 1]! : null;
  const canShield = held === null ? null : shieldable(held, nativeSol);
  const settled = !t.ledger || withdrawSettled(t.ledger, s);
  const blocked = notReady(pool);
  const opens = !!t.key && !t.ledger;
  const [rent, setRent] = useState<number | null>(null);
  useEffect(() => {
    if (opens) ledgerRentSol().then(setRent, () => {}); // the note reads fine without the number
  }, [opens]);

  const shield = async () => {
    if (!amount || !t.key || !t.accountId) return;
    const owner = t.accountId;
    const ok = await step(
      "shield",
      async (offset) => {
        const ixs = await depositFromWalletIxs({ cfg, owner: createNoopSigner(address(owner)), pool: pool.address, custody: isBase ? s.custodyBase : s.custodyQuote, offset, isBase, amount });
        if (t.ledger) return ixs;
        // The first shield into this pool also opens your ledger here, under this tab's key.
        const ledger = await ledgerAddress(cfg.programId, pool.address, owner);
        return [initLedgerIx({ programId: cfg.programId, owner, pool: pool.address, ledger, x25519: ledgerPublicKey(t.key!) }), ...ixs];
      },
      `Shielded ${unitsText(amount, decimals)} ${symbol}`,
      "Shielding into your private balance…",
      t.idle,
    );
    if (ok) setText("");
  };

  const unshield = async () => {
    if (!amount || !t.accountId) return;
    const owner = createNoopSigner(address(t.accountId));
    const ok = await step(
      "unshield",
      (offset) => withdrawToWalletIxs({ cfg, owner, pool: pool.address, offset, isBase, amount }),
      `Unshielded ${unitsText(amount, decimals)} ${symbol}`,
      "Unshielding to your wallet…",
      t.idle,
    );
    // The tokens arrive as wrapped SOL: close that account so the wallet holds plain SOL.
    if (ok && nativeSol) await send("unwrap", () => unwrapSolIxs(owner), "Unwrapped to SOL");
    if (ok) setText("");
  };

  let shieldBlock: string | null = null;
  let unshieldBlock: string | null = null;
  if (blocked) shieldBlock = unshieldBlock = "Pool not available";
  else if (busy || t.pending) shieldBlock = unshieldBlock = "Finishing last request…";
  else if (!amount) shieldBlock = unshieldBlock = "Enter an amount";
  else {
    if (canShield === null) shieldBlock = "Reading your wallet…";
    else if (amount > canShield) shieldBlock = `Not enough ${symbol}`;
    if (shielded === null) unshieldBlock = "Can't read this balance";
    else if (amount > shielded) unshieldBlock = `Not enough shielded ${symbol}`;
    else if (!settled) unshieldBlock = "Epoch settling…";
  }

  return (
    <Card title="Your private balance" flat className={card}>
      {!t.accountId ? (
        <Button className="w-full" loading={connecting} onClick={() => void connect()}>
          Connect wallet
        </Button>
      ) : !t.key ? (
        <>
          <p className="mb-3 text-xs text-faint">Sign one message to open your private balance in this tab. It costs nothing, and the key never leaves this browser.</p>
          <Button className="w-full" loading={unlocking} onClick={() => void unlock()}>
            {unlocking ? "Check your wallet…" : "Unlock"}
          </Button>
        </>
      ) : (
        <>
          <dl className="grid grid-cols-[auto_1fr_1fr] gap-x-3 gap-y-1 font-mono text-sm" data-testid="curve-balances">
            <dt />
            <dd className="text-right text-xs text-faint">Wallet</dd>
            <dd className="text-right text-xs text-cyan">Shielded</dd>
            {(
              [
                [pair.base, 0, pair.bd],
                [pair.quote, 1, pair.qd],
              ] as const
            ).map(([sym, i, d]) => (
              <div key={sym} className="contents">
                <dt className="text-xs text-dim">{sym}</dt>
                <dd className="text-right">{t.wallet ? fmtUnits(Number(t.wallet[i]) / 10 ** d) : "…"}</dd>
                <dd className="text-right text-cyan">{t.balance ? fmtUnits(Number(i === 0 ? t.balance.base : t.balance.quote) / 10 ** d) : "—"}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-4 flex gap-2">
            {[false, true].map((b) => (
              <button
                key={String(b)}
                type="button"
                aria-pressed={isBase === b}
                disabled={!!busy}
                onClick={() => {
                  setIsBase(b);
                  setText("");
                }}
                className={cx("rounded-sm border px-3 py-1 font-mono text-xs", isBase === b ? "border-accent text-accent" : "border-line-bright text-dim")}
              >
                {b ? pair.base : pair.quote}
              </button>
            ))}
          </div>
          <label className="mt-2 block text-xs text-faint">
            Amount of {symbol}
            <input className={input} inputMode="decimal" placeholder="0.0" value={text} disabled={!!busy} onChange={(e) => setText(e.target.value.replace(",", "."))} />
          </label>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Button variant="ghost" loading={busy === "shield"} disabled={!!shieldBlock} onClick={() => void shield()}>
              {busy === "shield" ? "Shielding…" : (shieldBlock ?? "Shield")}
            </Button>
            <Button variant="ghost" loading={busy === "unshield" || busy === "unwrap"} disabled={!!unshieldBlock} onClick={() => void unshield()}>
              {busy === "unshield" ? "Unshielding…" : (unshieldBlock ?? "Unshield")}
            </Button>
          </div>
          <p className="mt-2 text-xs text-faint">
            The amount you shield or unshield is public; what you hold afterwards, and every swap in between, is not. Shield a round amount rather than your exact order
            size.
            {opens && ` Your first shield into this pool also pays ${rent === null ? "some" : `about ${rent.toFixed(4)}`} SOL of rent to open your balance here.`}
            {nativeSol && isBase && " Unshielding SOL asks for a second signature, to unwrap it."}
          </p>
          {blocked && <p className="mt-2 text-xs text-warn">{blocked}</p>}
          {t.unreadable && <p className="mt-2 text-xs text-warn">This private balance doesn&apos;t open with this wallet&apos;s key.</p>}
        </>
      )}
      <ErrorNote error={error ?? unlockError} />
    </Card>
  );
}

/** A sealed swap along the pool's curve, from your private balance in this pool. */
export function CurveSwapCard({ pool, pair }: { pool: CurvePool; pair: Pair }) {
  const t = useCurveTrade(pool);
  const { step, busy, error } = useShadeAction(t.reload);
  const [buyBase, setBuyBase] = useState(true);
  const [text, setText] = useState("");
  const [slippageBps, setSlippageBps] = useState<number>(DEFAULT_SLIPPAGE_BPS);
  const s = pool.state;
  const cfg = curvePoolConfig(s);
  const [paySym, getSym] = buyBase ? [pair.quote, pair.base] : [pair.base, pair.quote];
  const [payD, getD] = buyBase ? [pair.qd, pair.bd] : [pair.bd, pair.qd];
  const amount = parseUnits(text, payD);
  // The circuit prices against the reserves at the epoch's start plus this epoch's earlier orders on
  // the same side, which are sealed. The quote assumes none; with orders already in, the fill can be lower.
  // A ranged pool prices from virtual reserves (amm.ts `pricingReserves`); full range, the real ones.
  const q =
    amount && pool.pricing
    ? quoteSwap({
        buyBase,
        amount,
        minOut: 0n,
        ...pool.pricing,
        prevIn: 0n,
        feeBps: BigInt(s.feeBps),
        maxFlowBps: pool.config?.maxFlowBps ?? 1000n,
      })
    : null;
  const minOut = q?.ok ? minOutFor(q.out, slippageBps) : null;
  const shielded = t.balance ? (buyBase ? t.balance.quote : t.balance.base) : null;
  const blocked = notReady(pool);
  // The circuit refuses a fill the real reserve can't pay: on a ranged pool, a swap past the range's bound.
  const pastBound = !!q?.ok && q.out > (buyBase ? pool.reserves.base : pool.reserves.quote);
  const refused =
    amount && !pool.pricing
      ? "The pool can't be priced right now."
      : q && !q.ok
        ? { zero_reserve: "The pool is empty.", over_flow_cap: "Over this epoch's flow cap: try a smaller order.", dust: "Too small to fill.", below_min_out: "" }[q.reason!]
        : pastBound
          ? `More than the pool holds: this would take the price past its range. Try a smaller order.`
          : null;

  let label = "Swap privately";
  let disabled = false;
  if (!t.accountId) [label, disabled] = ["Connect wallet to swap", true];
  else if (blocked) [label, disabled] = ["Pool not available", true];
  else if (!t.key) [label, disabled] = ["Unlock your balance first", true];
  else if (t.unreadable) [label, disabled] = ["Can't read this balance", true];
  else if (busy) [label, disabled] = ["Swapping…", true];
  else if (t.pending) [label, disabled] = ["Waiting for your last request…", true];
  else if (s.settleSince !== 0n || s.closing) [label, disabled] = ["Epoch settling…", true];
  else if (!amount) [label, disabled] = ["Enter an amount", true];
  else if (!q?.ok || minOut === null || pastBound) disabled = true;
  else if (shielded === null || amount > shielded) [label, disabled] = [`Shield ${paySym} first`, true];

  async function swap() {
    if (!amount || minOut === null || !t.key || !pool.mxeKey || !t.accountId) return;
    const owner = t.accountId;
    const key = t.key;
    const mxe = pool.mxeKey;
    const ok = await step(
      "swap",
      async (offset) => [
        await swapAmmIx({
          cfg,
          payer: owner,
          pool: pool.address,
          ledger: await ledgerAddress(cfg.programId, pool.address, owner),
          reserveBase: s.reserveBase,
          reserveQuote: s.reserveQuote,
          offset,
          order: encryptAmmOrder(key, mxe, { buyBase, amount, minOut }),
        }),
      ],
      "Swap sealed and filled",
      "Sealing your order for the Arcium cluster…",
      t.idle,
    );
    if (ok) setText("");
  }

  return (
    <Card title="Swap" flat className={card}>
      <div className="mb-3 flex gap-2">
        {[true, false].map((b) => (
          <button
            key={String(b)}
            type="button"
            aria-pressed={buyBase === b}
            disabled={!!busy}
            onClick={() => {
              setBuyBase(b);
              setText("");
            }}
            className={cx("rounded-sm border px-3 py-1.5 font-mono text-sm", buyBase === b ? "border-accent text-accent" : "border-line-bright text-dim")}
          >
            {b ? `Buy ${pair.base}` : `Sell ${pair.base}`}
          </button>
        ))}
      </div>
      <label className="text-xs text-faint">
        <span className="flex justify-between">
          <span>{paySym} to pay</span>
          {shielded !== null && shielded > 0n && (
            <button type="button" className="font-mono text-accent hover:underline" onClick={() => setText(unitsText(shielded, payD))}>
              Max shielded {fmtUnits(Number(shielded) / 10 ** payD)}
            </button>
          )}
        </span>
        <input className={input} inputMode="decimal" value={text} disabled={!!busy} onChange={(e) => setText(e.target.value.replace(",", "."))} placeholder="0.0" />
      </label>
      <p className="mt-3 font-mono text-sm" data-testid="curve-quote">
        {q?.ok && !pastBound ? `≈ ${fmtUnits(Number(q.out) / 10 ** getD)} ${getSym}` : refused ? <span className="text-warn">{refused}</span> : "—"}
      </p>
      {minOut !== null && !pastBound && (
        <p className="font-mono text-xs text-dim">
          At least {fmtUnits(Number(minOut) / 10 ** getD)} {getSym}, or refused
        </p>
      )}
      <div className="mt-3 flex items-center gap-2 text-xs text-faint">
        <span>Max slippage</span>
        {SLIPPAGE_BPS.map((b) => (
          <button
            key={b}
            type="button"
            aria-pressed={slippageBps === b}
            onClick={() => setSlippageBps(b)}
            className={cx("rounded-sm border px-2 py-0.5 font-mono", slippageBps === b ? "border-accent text-accent" : "border-line-bright text-dim")}
          >
            {b / 100}%
          </button>
        ))}
      </div>
      <Button className="mt-4 w-full" loading={busy === "swap"} disabled={disabled} onClick={() => void swap()}>
        {label}
      </Button>
      {!t.lastOk && (
        <p className="mt-2 text-xs text-warn">
          The pool&apos;s circuit refused your last request: below your minimum fill, over this epoch&apos;s flow cap, past the pool&apos;s price range, or more than your balance. Nothing moved.
        </p>
      )}
      <p className="mt-2 text-xs text-faint">
        {s.ordersInEpoch > 0
          ? `${s.ordersInEpoch} order${s.ordersInEpoch === 1 ? " is" : "s are"} already in this epoch. If any are on your side, your fill is lower than this quote; the minimum protects you.`
          : "The quote is exact for the first order of an epoch. Later orders on the same side pay a little more."}{" "}
        Your order fills inside your private balance at once; tokens move between the pool&apos;s accounts only as the epoch&apos;s net, when it settles.
      </p>
      <ErrorNote error={error} />
    </Card>
  );
}

/**
 * Two-sided liquidity from your private balance in this pool. Adding offers both tokens at the
 * reserve ratio and the circuit mints shares, taking only what the mint needs (the rest stays
 * shielded); removing burns shares for both tokens pro rata, paid into your shielded balance. Both
 * are priced against the reserves at the epoch's start, and sealed: nobody sees which you did, or how much.
 */
export function CurveLiquidityCard({ pool, pair }: { pool: CurvePool; pair: Pair }) {
  const t = useCurveTrade(pool);
  const { step, busy, error } = useShadeAction(t.reload);
  const [add, setAdd] = useState(true);
  // The side typed last; the other follows at the pool ratio.
  const [typed, setTyped] = useState<{ isBase: boolean; text: string }>({ isBase: false, text: "" });
  const [sharesText, setSharesText] = useState("");
  const s = pool.state;
  const cfg = curvePoolConfig(s);
  const r = { reserveQuote: pool.reserves.quote, reserveBase: pool.reserves.base, totalShares: s.totalShares };

  const typedAmount = parseUnits(typed.text, typed.isBase ? pair.bd : pair.qd);
  const paired = typedAmount === null ? null : typed.isBase ? pairedAmount(typedAmount, r.reserveBase, r.reserveQuote) : pairedAmount(typedAmount, r.reserveQuote, r.reserveBase);
  const offer = typedAmount !== null && paired !== null ? (typed.isBase ? { base: typedAmount, quote: paired } : { quote: typedAmount, base: paired }) : null;
  const minted = offer ? lpAdd(offer.quote, offer.base, r) : null;
  const shares = /^\d+$/.test(sharesText.trim()) ? BigInt(sharesText.trim()) : null;
  const out = shares ? lpRemove(shares, r) : null;
  const mine = t.shares;
  const value = mine ? lpRemove(mine, r) : null;
  const blocked = notReady(pool);

  let label = add ? "Add liquidity" : "Remove liquidity";
  let disabled = false;
  if (!t.accountId) [label, disabled] = ["Connect wallet", true];
  else if (blocked) [label, disabled] = ["Pool not available", true];
  else if (!t.key) [label, disabled] = ["Unlock your balance first", true];
  else if (t.unreadable) [label, disabled] = ["Can't read this balance", true];
  else if (busy) [label, disabled] = [add ? "Adding…" : "Removing…", true];
  else if (t.pending) [label, disabled] = ["Waiting for your last request…", true];
  else if (s.settleSince !== 0n || s.closing) [label, disabled] = ["Epoch settling…", true];
  else if (add) {
    if (!offer) [label, disabled] = ["Enter an amount", true];
    else if (!minted?.ok) [label, disabled] = ["Too small to mint a share", true];
    else if (!t.balance || offer.quote > t.balance.quote || offer.base > t.balance.base) [label, disabled] = ["Shield both tokens first", true];
  } else {
    if (!shares) [label, disabled] = ["Enter shares", true];
    else if (mine === null || shares > mine) [label, disabled] = ["More than your shares", true];
    else if (!out?.ok) [label, disabled] = ["Too small to pay out", true];
  }

  async function submit() {
    if (disabled || !t.key || !pool.mxeKey || !t.accountId) return;
    const order = add ? { add: true, quote: offer!.quote, base: offer!.base, shares: 0n } : { add: false, quote: 0n, base: 0n, shares: shares! };
    const owner = t.accountId;
    const key = t.key;
    const mxe = pool.mxeKey;
    const ok = await step(
      add ? "add" : "remove",
      async (offset) => [
        await provideAmmIx({
          cfg,
          payer: owner,
          pool: pool.address,
          ledger: await ledgerAddress(cfg.programId, pool.address, owner),
          reserveBase: s.reserveBase,
          reserveQuote: s.reserveQuote,
          offset,
          order: encryptAmmLpOrder(key, mxe, order),
        }),
      ],
      add ? "Liquidity added privately" : "Liquidity removed to your shielded balance",
      "Sealing your liquidity order for the Arcium cluster…",
      t.idle,
    );
    if (ok) {
      setTyped({ isBase: typed.isBase, text: "" });
      setSharesText("");
    }
  }

  const fmt = (n: bigint, d: number) => fmtUnits(Number(n) / 10 ** d);
  const pct = (n: bigint, total = s.totalShares) => (total > 0n ? `${((Number(n) / Number(total)) * 100).toFixed(2)}%` : "—");

  return (
    <Card title="Liquidity" flat className={card}>
      <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim" data-testid="curve-lp">
        <dt>Your shares</dt>
        <dd className="text-right">{mine === null ? "—" : `${mine.toString()} (${pct(mine)})`}</dd>
        <dt>Worth now</dt>
        <dd className="text-right">{value?.ok ? `${fmt(value.base, pair.bd)} ${pair.base} + ${fmt(value.quote, pair.qd)} ${pair.quote}` : "—"}</dd>
        <dt>Fee earned by LPs</dt>
        <dd className="text-right">{s.feeBps / 100}% of each swap</dd>
      </dl>
      <div className="mt-4 flex gap-2">
        {[true, false].map((b) => (
          <button
            key={String(b)}
            type="button"
            aria-pressed={add === b}
            disabled={!!busy}
            onClick={() => setAdd(b)}
            className={cx("rounded-sm border px-3 py-1 font-mono text-xs", add === b ? "border-accent text-accent" : "border-line-bright text-dim")}
          >
            {b ? "Add" : "Remove"}
          </button>
        ))}
      </div>
      {add ? (
        <div className="mt-2 grid gap-2">
          {(
            [
              [false, pair.quote, pair.qd],
              [true, pair.base, pair.bd],
            ] as const
          ).map(([isBase, sym, d]) => (
            <label key={sym} className="block text-xs text-faint">
              {sym} from your shielded balance
              <input
                className={input}
                inputMode="decimal"
                placeholder="0.0"
                disabled={!!busy}
                value={typed.isBase === isBase ? typed.text : offer ? unitsText(isBase ? offer.base : offer.quote, d) : ""}
                onChange={(e) => setTyped({ isBase, text: e.target.value.replace(",", ".") })}
              />
            </label>
          ))}
          {minted?.ok && (
            <p className="font-mono text-xs text-dim">
              ≈ {minted.minted.toString()} shares ({pct(minted.minted, s.totalShares + minted.minted)} of the pool after it lands), using {fmt(minted.usedBase, pair.bd)} {pair.base} + {fmt(minted.usedQuote, pair.qd)}{" "}
              {pair.quote}
            </p>
          )}
        </div>
      ) : (
        <div className="mt-2 grid gap-2">
          <label className="block text-xs text-faint">
            Shares to remove
            <input className={input} inputMode="numeric" placeholder={mine ? mine.toString() : "0"} disabled={!!busy} value={sharesText} onChange={(e) => setSharesText(e.target.value.trim())} />
          </label>
          {mine !== null && mine > 0n && (
            <div className="flex gap-2">
              {[25, 50, 100].map((p) => (
                <button key={p} type="button" className="rounded-sm border border-line-bright px-2 py-0.5 font-mono text-xs text-dim hover:text-accent" onClick={() => setSharesText(sharesFraction(mine, p).toString())}>
                  {p}%
                </button>
              ))}
            </div>
          )}
          {out?.ok && (
            <p className="font-mono text-xs text-dim">
              ≈ {fmt(out.base, pair.bd)} {pair.base} + {fmt(out.quote, pair.qd)} {pair.quote} into your shielded balance
            </p>
          )}
        </div>
      )}
      <Button variant="ghost" className="mt-3 w-full" loading={busy === "add" || busy === "remove"} disabled={disabled} onClick={() => void submit()}>
        {label}
      </Button>
      {!t.lastOk && <p className="mt-2 text-xs text-warn">The pool&apos;s circuit refused your last request. Nothing moved.</p>}
      <p className="mt-2 text-xs text-faint">
        Sealed: nobody sees whether you added or removed, or how much. Priced against the reserves at this epoch&apos;s start; the reserves move when the epoch settles, and an
        unshield waits for that. Shares are worth a pro-rata part of both reserves, so their mix shifts as people trade.
      </p>
      <ErrorNote error={error} />
    </Card>
  );
}
