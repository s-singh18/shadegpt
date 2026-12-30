"use client";
// Trading on one curve pool: your private balance in it (shield from the wallet, unshield back) and
// a sealed swap along its curve. On the hub that balance is the same one in every pool; a pool that hasn't
// moved there keeps its own (privateAccount.ts). One key opens them all, derived from one wallet
// signature (shadePool.ts). The order (side, size and its minimum fill) is sealed in this tab
// to the Arcium cluster; the chain sees only that your ledger was touched.
import { lpAdd, lpRemove, quoteSwap } from "@shade/shared/amm";
import { WSOL_MINT } from "@shade/shared";
import { orderIxs, shieldIxs, unshieldIxs } from "@shade/shared/privateAccount";
import { claimToWalletIxs } from "@shade/shared/shadeHub";
import {
  encryptAmmLpOrder,
  encryptAmmOrder,
  unwrapSolIxs,
} from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import { useEffect, useRef, useState } from "react";
import { type CurvePool, curvePoolConfig, readCurveLedger } from "@/lib/client/ammPools";
import { noteOrderSent, othersInEpoch, quietEpochText } from "@/lib/client/quietEpoch";
import { DEFAULT_SLIPPAGE_BPS, SLIPPAGE_BPS, type SentSwap, minOutFor, pairedAmount, parseUnits, sharesFraction, shieldable, swapRefusalReason, unitsText } from "@/lib/client/curveTrade";
import { pollKeys, useCurveLedger, useCurveWallet, useLedgerKey } from "@/lib/client/hooks";
import { ledgerPublicKey, ledgerRentSol, openLedger } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { toast } from "@/lib/client/toast";
import { Button, Card, ErrorNote, cx, fmtUnits } from "../ui";
import { ShieldIcon, WalletIcon } from "../swap/ShieldForm";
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

/**
 * The last request this tab sent on each pool, so a refusal can be told apart by kind (and a swap's
 * explained): the circuit records only that the last request on your ledger was refused.
 */
type Sent = ({ kind: "swap"; swap: SentSwap } | { kind: "lp" | "move" }) & { /** The pool's epoch when it was sent. */ epoch?: bigint };
const lastSent = new Map<string, Sent>();

/** Your ledger on this pool, opened in this tab, and everything the two cards share. */
function useCurveTrade(pool: CurvePool) {
  const { accountId } = useApp();
  const ledger = useCurveLedger(pool.address);
  const wallet = useCurveWallet(pool.address, pool.state.baseMint, pool.state.quoteMint);
  const key = useLedgerKey();
  const l = ledger.data;
  const opened = l && key && pool.mxeKey ? openLedger(l, key, pool.mxeKey) : null;
  // How the last step this tab waited on came out: false when the circuit refused it.
  const outcome = useRef<boolean | null>(null);
  const reload = accountId
    ? [pollKeys.curvePool(pool.address), pollKeys.curveLedger(pool.address, accountId), pollKeys.curveWallet(pool.address, accountId), pollKeys.ledger(accountId)]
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
    /** Your last order was in another pool, which must settle before this balance trades here. */
    elsewhere: !!(l?.waitsFor.base || l?.waitsFor.quote),
    /** The last request this tab sent on this pool, if any: read when used, so a toast sees the order it follows. */
    get sent(): Sent | null {
      return lastSent.get(pool.address) ?? null;
    },
    /** Note what is about to be sent, before the wallet opens. */
    willSend: (x: Sent) => lastSent.set(pool.address, { ...x, epoch: s.epoch }),
    /** The ledger is idle again: what each MPC step waits for. Notes whether the circuit refused the step. */
    idle: async () => {
      const now = await readCurveLedger(pool.address, accountId!);
      if (now?.pendingSince !== 0n) return false;
      const o = key && pool.mxeKey ? openLedger(now, key, pool.mxeKey) : null;
      outcome.current = o?.verified ? o.ok : null;
      return true;
    },
    /** The step just waited on was refused by the circuit (nothing moved). */
    refused: () => outcome.current === false,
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

/**
 * What to say about a refused request, from what this tab last sent (the circuit gives no reason).
 * Given the pool's epoch now, a refusal from an earlier epoch drops its advice: the pool has settled since.
 */
function refusalText(sent: Sent | null, epochNow?: bigint): string {
  if (sent?.kind === "swap" && epochNow !== undefined && sent.epoch !== undefined && epochNow > sent.epoch)
    return "The circuit refused your last swap, in an earlier epoch. Nothing moved. The pool has settled since, so the quote above is current.";
  if (sent?.kind === "swap") {
    const why = swapRefusalReason(sent.swap);
    if (why === "min_out") return "The circuit refused your last swap: earlier orders on your side this epoch pushed the fill below your minimum. Nothing moved. Allow more slippage, or wait for the next epoch.";
    if (why === "range")
      return "The circuit refused your last swap: earlier orders on your side this epoch took the price to the edge of the pool's range, so the pool can't pay this fill. Nothing moved. Wait for the next epoch.";
    if (why === "min_out_or_range")
      return "The circuit refused your last swap: earlier orders on your side this epoch pushed the fill below your minimum, or took the price to the edge of the pool's range. Nothing moved. Wait for the next epoch: more slippage helps only in the first case.";
    if (why === "flow_cap") return "The circuit refused your last swap: with earlier orders on your side, this epoch went over its flow cap. Nothing moved. Try a smaller order, or wait for the next epoch.";
    return "The circuit refused your last swap: below your minimum fill, over this epoch's flow cap, past the pool's price range, or more than your balance. Nothing moved.";
  }
  if (sent?.kind === "lp") return "The circuit refused your last liquidity order: more than your shielded balance or shares, or too small. Nothing moved.";
  return "The pool's circuit refused your last request. Nothing moved.";
}

/** Your private balance in this pool, and moving funds between it and your wallet. */
export function CurveBalanceCard({ pool, pair }: { pool: CurvePool; pair: Pair }) {
  const t = useCurveTrade(pool);
  const { connect, connecting } = useApp();
  const { unlock, unlocking, error: unlockError } = useUnlock();
  const action = useShadeAction(t.reload, pool.address);
  // Both pockets show the same token, as on the swap page.
  const [isBase, setIsBase] = useState(false);
  const opens = !!t.key && !t.ledger;
  const [rent, setRent] = useState<number | null>(null);
  useEffect(() => {
    if (opens) ledgerRentSol(pool.state.onHub).then(setRent, () => {}); // the note reads fine without the number
  }, [opens, pool.state.onHub]);
  const pocket = { pool, pair, t, action, isBase, setIsBase, unlock: () => void unlock(), unlocking, rent };

  return (
    <Card title="Your balances" flat className={card}>
      {!t.accountId ? (
        <Button className="w-full" loading={connecting} onClick={() => void connect()}>
          Connect wallet
        </Button>
      ) : (
        <div className="space-y-3" data-testid="curve-balances">
          {/* Side by side where both fit, stacked in a narrow column. */}
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-3">
            <CurvePocket {...pocket} />
            <CurvePocket {...pocket} out />
          </div>
          {([true, false] as const).map((b) => {
            const n = t.ledger?.claimable[b ? "base" : "quote"] ?? 0n;
            const [symbol, d] = b ? [pair.base, pair.bd] : [pair.quote, pair.qd];
            return n > 0n ? (
              <div key={symbol} className="flex items-center justify-between gap-3 rounded-xl border border-warn/40 bg-warn/5 p-3" data-testid="claimable">
                <p className="text-xs text-dim">
                  {unitsText(n, d)} {symbol} couldn&apos;t be delivered and is waiting for you.
                </p>
                <Button
                  variant="ghost"
                  className="px-2 py-1.5 text-xs"
                  loading={action.busy === `claim-${symbol}`}
                  disabled={!!action.busy || t.pending}
                  onClick={() =>
                    void action.send(
                      `claim-${symbol}`,
                      () => claimToWalletIxs({ programId: curvePoolConfig(pool.state).programId, owner: createNoopSigner(address(t.accountId!)), mint: b ? pool.state.baseMint : pool.state.quoteMint }),
                      `Claimed ${symbol} to your wallet`,
                    )
                  }
                >
                  Claim
                </Button>
              </div>
            ) : null;
          })}
          {notReady(pool) && <p className="text-xs text-warn">{notReady(pool)}</p>}
          {t.unreadable && <p className="text-xs text-warn">This private balance doesn&apos;t open with this wallet&apos;s key.</p>}
          {!t.lastOk && !t.pending && !action.busy && t.sent?.kind === "move" && <p className="text-xs text-warn">{refusalText(t.sent)}</p>}
        </div>
      )}
      <ErrorNote error={action.error ?? unlockError} />
    </Card>
  );
}

interface CurvePocketProps {
  pool: CurvePool;
  pair: Pair;
  t: ReturnType<typeof useCurveTrade>;
  action: ReturnType<typeof useShadeAction>;
  isBase: boolean;
  setIsBase: (b: boolean) => void;
  unlock: () => void;
  unlocking: boolean;
  /** SOL of rent a first shield pays to open the ledger, null while unread. */
  rent: number | null;
  /** The shielded balance, which unshields to the wallet; otherwise the wallet, which shields. */
  out?: boolean;
}

/** One balance (wallet or shielded) in the selected token, with the amount to move out of it. Mirrors the swap page's pockets. */
function CurvePocket({ pool, pair, t, action, isBase, setIsBase, unlock, unlocking, rent, out = false }: CurvePocketProps) {
  const { step, send, busy } = action;
  const s = pool.state;
  const cfg = curvePoolConfig(s);
  const symbol = isBase ? pair.base : pair.quote;
  const decimals = isBase ? pair.bd : pair.qd;
  const nativeSol = (isBase ? s.baseMint : s.quoteMint) === WSOL_MINT;
  // The typed amount belongs to one token: another token starts empty.
  const [typed, setTyped] = useState<{ isBase: boolean; text: string }>({ isBase, text: "" });
  const text = typed.isBase === isBase ? typed.text : "";
  const setText = (x: string) => setTyped({ isBase, text: x });
  const amount = parseUnits(text, decimals);
  const shielded = t.balance ? (isBase ? t.balance.base : t.balance.quote) : null;
  const walletHeld = t.wallet ? t.wallet[isBase ? 0 : 1]! : null;
  const max = out ? shielded : walletHeld === null ? null : shieldable(walletHeld, nativeSol);
  const settled = !t.ledger || t.ledger.settled[isBase ? "base" : "quote"];
  const verb = out ? "Unshield" : "Shield";
  const working = busy === (out ? "unshield" : "shield") || (out && busy === "unwrap");
  const opens = !out && !!t.key && !t.ledger;

  const shield = async () => {
    if (!amount || !t.key || !t.accountId) return;
    const owner = t.accountId;
    t.willSend({ kind: "move" });
    const ok = await step(
      "shield",
      // The first shield also opens your private balance, under this tab's key.
      (offset) => shieldIxs({ cfg, owner: createNoopSigner(address(owner)), pool, account: t.ledger, side: isBase ? "base" : "quote", offset, amount, x25519: ledgerPublicKey(t.key!) }),
      () => (t.refused() ? null : `Shielded ${unitsText(amount, decimals)} ${symbol}`),
      "Shielding into your private balance…",
      t.idle,
    );
    if (ok && t.refused()) toast.push({ tone: "warn", title: "Shield refused: nothing moved", body: refusalText(t.sent) });
    else if (ok) setText("");
  };

  const unshield = async () => {
    if (!amount || !t.accountId) return;
    const owner = createNoopSigner(address(t.accountId));
    t.willSend({ kind: "move" });
    const ok = await step(
      "unshield",
      (offset) => unshieldIxs({ cfg, owner, pool, account: t.ledger, side: isBase ? "base" : "quote", offset, amount }),
      () => (t.refused() ? null : `Unshielded ${unitsText(amount, decimals)} ${symbol}`),
      "Unshielding to your wallet…",
      t.idle,
    );
    if (ok && t.refused()) return void toast.push({ tone: "warn", title: "Unshield refused: nothing moved", body: refusalText(t.sent) });
    // The tokens arrive as wrapped SOL: close that account so the wallet holds plain SOL.
    if (ok && nativeSol) await send("unwrap", () => unwrapSolIxs(owner), "Unwrapped to SOL");
    if (ok) setText("");
  };

  let label = verb;
  let disabled = true;
  if (busy === (out ? "unshield" : "shield")) label = out ? "Unshielding…" : "Shielding…";
  else if (out && busy === "unwrap") label = "Unwrapping…";
  else if (notReady(pool)) label = "Pool not available";
  else if (busy || t.pending) label = "Finishing last request…";
  else if (out && !settled) label = "Epoch settling…";
  else if (max === null) label = out ? "Can't read this balance" : "Reading your wallet…";
  else if (amount && amount > max) label = out ? `Not enough shielded ${symbol}` : `Not enough ${symbol}`;
  else disabled = !amount;

  const held = out ? shielded : walletHeld;
  // Where both balances land, so the direction is never in doubt.
  const after =
    amount && max !== null && amount <= max && walletHeld !== null && shielded !== null
      ? { wallet: out ? walletHeld + amount : walletHeld - amount, shielded: out ? shielded - amount : shielded + amount }
      : null;
  const fmt = (n: bigint) => fmtUnits(Number(n) / 10 ** decimals);
  const small = "w-full px-2 py-2 text-xs";
  const id = `curve-${out ? "unshield" : "shield"}-amount`;

  return (
    <div data-testid={out ? "curve-pocket-shielded" : "curve-pocket-wallet"} className={cx("flex min-w-0 flex-col gap-3 rounded-xl border p-3", out ? "border-cyan/50 bg-cyan/5" : "border-line-bright/70 bg-panel-2/40")}>
      <div>
        <p className={cx("flex items-center gap-1.5 text-sm font-semibold", out ? "text-cyan" : "text-text")}>
          {out ? <ShieldIcon /> : <WalletIcon />}
          {out ? "Shielded" : "Wallet"}
        </p>
        <p className="text-xs text-faint">{out ? (s.onHub ? "Private. Swaps and liquidity in every pool use this." : "Private, in this pool. Swaps and liquidity use this.") : "Public. Anyone can see it."}</p>
      </div>

      {out && !t.key ? (
        <p className="flex-1 font-mono text-sm text-dim">Locked</p>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate font-mono text-xl tabular-nums" data-testid="curve-pocket-balance">
            {held === null ? (out ? "—" : "…") : fmt(held)}
          </span>
          <select
            aria-label={out ? "Shielded token" : "Wallet token"}
            className="shrink-0 rounded-md border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm disabled:opacity-40"
            value={isBase ? "base" : "quote"}
            disabled={!!busy}
            onChange={(e) => setIsBase(e.target.value === "base")}
          >
            <option value="quote">{pair.quote}</option>
            <option value="base">{pair.base}</option>
          </select>
        </div>
      )}

      {!t.key ? (
        <Button variant="ghost" className={small} loading={unlocking} onClick={unlock}>
          {unlocking ? "Check your wallet…" : out ? "Unlock to view" : "Unlock to shield"}
        </Button>
      ) : (
        <>
          <div className="flex items-center gap-2 rounded-md border border-line bg-panel-2/70 px-2.5 py-2 focus-within:border-accent/60">
            <input
              id={id}
              aria-label={`Amount of ${symbol} to ${verb.toLowerCase()}`}
              inputMode="decimal"
              placeholder="0.0"
              className="w-0 min-w-0 flex-1 bg-transparent font-mono text-sm outline-none placeholder:text-faint"
              value={text}
              disabled={!!busy}
              onChange={(e) => setText(e.target.value)}
            />
            {max !== null && max > 0n && (
              <button type="button" disabled={!!busy} className="font-mono text-xs text-accent hover:underline disabled:opacity-40" onClick={() => setText(unitsText(max, decimals))}>
                Max
              </button>
            )}
          </div>
          {/* Long refusals ("Not enough shielded USDC") wrap inside the pocket rather than run out of the button. */}
          <Button variant="ghost" className={cx(small, "whitespace-normal")} loading={working} disabled={disabled} onClick={() => void (out ? unshield() : shield())}>
            {label}
          </Button>
          {(amount || opens) && (
            <div className="space-y-1 text-xs text-faint">
              {after && (
                <p className="font-mono text-dim" data-testid="curve-shield-after">
                  After: wallet {fmt(after.wallet)} · <span className="text-cyan">shielded {fmt(after.shielded)}</span> {symbol}
                </p>
              )}
              <p>
                {amount ? `The amount you ${verb.toLowerCase()} is public.` : ""}
                {opens && ` Your first shield${s.onHub ? "" : " into this pool"} also pays ${rent === null ? "some" : `about ${rent.toFixed(4)}`} SOL of rent to open your balance${s.onHub ? "" : " here"}.`}
                {out && amount && !settled ? " Your last request has to settle first, about a minute." : ""}
                {out && amount && nativeSol ? ` ${symbol} needs a second signature, to unwrap it.` : ""}
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** A sealed swap along the pool's curve, from your private balance in this pool. */
export function CurveSwapCard({ pool, pair }: { pool: CurvePool; pair: Pair }) {
  const t = useCurveTrade(pool);
  const { step, busy, error } = useShadeAction(t.reload, pool.address);
  const [buyBase, setBuyBase] = useState(true);
  const [text, setText] = useState("");
  const [slippageBps, setSlippageBps] = useState<number>(DEFAULT_SLIPPAGE_BPS);
  const s = pool.state;
  const cfg = curvePoolConfig(s);
  const [paySym, getSym] = buyBase ? [pair.quote, pair.base] : [pair.base, pair.quote];
  const [payD, getD] = buyBase ? [pair.qd, pair.bd] : [pair.bd, pair.qd];
  const amount = parseUnits(text, payD);
  const maxFlowBps = pool.config?.maxFlowBps ?? 1000n;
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
        maxFlowBps,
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
  else if (t.elsewhere) [label, disabled] = ["Another pool is settling…", true];
  else if (s.settleSince !== 0n || s.closing) [label, disabled] = ["Epoch settling…", true];
  else if (!amount) [label, disabled] = ["Enter an amount", true];
  else if (!q?.ok || minOut === null || pastBound) disabled = true;
  else if (shielded === null || amount > shielded) [label, disabled] = [`Shield ${paySym} first`, true];

  async function swap() {
    if (!amount || minOut === null || !t.key || !pool.mxeKey || !t.accountId || !t.ledger) return;
    const owner = t.accountId;
    const key = t.key;
    const mxe = pool.mxeKey;
    const account = t.ledger;
    const sentEpoch = s.epoch;
    t.willSend({
      kind: "swap",
      swap: {
        buyBase,
        amount,
        minOut,
        priceBase: pool.pricing!.priceBase,
        priceQuote: pool.pricing!.priceQuote,
        reserveOut: buyBase ? pool.reserves.base : pool.reserves.quote,
        feeBps: BigInt(s.feeBps),
        maxFlowBps,
        ordersBefore: s.ordersInEpoch,
      },
    });
    const ok = await step(
      "swap",
      (offset) => orderIxs({ cfg, kind: "swap", payer: owner, pool, account, offset, order: encryptAmmOrder(key, mxe, { buyBase, amount, minOut }) }),
      () => (t.refused() ? null : "Swap sealed and filled"),
      "Sealing your order for the Arcium cluster…",
      t.idle,
    );
    if (ok) noteOrderSent(pool.address, sentEpoch);
    if (ok && t.refused()) toast.push({ tone: "warn", title: "Swap refused: nothing moved", body: refusalText(t.sent) });
    else if (ok) setText("");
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
      <div className="flex justify-between text-xs text-faint">
        <label htmlFor="curve-pay">{paySym} to pay</label>
        {shielded !== null && shielded > 0n && (
          <button type="button" className="font-mono text-accent hover:underline" onClick={() => setText(unitsText(shielded, payD))}>
            Max shielded {fmtUnits(Number(shielded) / 10 ** payD)}
          </button>
        )}
      </div>
      <input id="curve-pay" className={input} inputMode="decimal" value={text} disabled={!!busy} onChange={(e) => setText(e.target.value)} placeholder="0.0" />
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
      {!disabled && othersInEpoch(pool.address, s, t.ledger?.swapEpoch ?? null) === 0 && <p className="mt-3 text-xs text-warn">{quietEpochText("swap")}</p>}
      <Button className="mt-4 w-full" loading={busy === "swap"} disabled={disabled} onClick={() => void swap()}>
        {label}
      </Button>
      {/* Hidden while the next request is in flight: it would be read against the order just sent. */}
      {!t.lastOk && !t.pending && !busy && (!t.sent || t.sent.kind === "swap") && <p className="mt-2 text-xs text-warn">{refusalText(t.sent, s.epoch)}</p>}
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
  const { step, busy, error } = useShadeAction(t.reload, pool.address);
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
  // A ranged pool at its bound holds none of one token: the program takes no add or remove (NoReserve) until a swap brings it back.
  const emptySide = r.reserveBase === 0n ? pair.base : r.reserveQuote === 0n ? pair.quote : null;

  let label = add ? "Add liquidity" : "Remove liquidity";
  let disabled = false;
  if (!t.accountId) [label, disabled] = ["Connect wallet", true];
  else if (blocked) [label, disabled] = ["Pool not available", true];
  else if (!t.key) [label, disabled] = ["Unlock your balance first", true];
  else if (t.unreadable) [label, disabled] = ["Can't read this balance", true];
  else if (busy) [label, disabled] = [add ? "Adding…" : "Removing…", true];
  else if (t.pending) [label, disabled] = ["Waiting for your last request…", true];
  else if (t.elsewhere) [label, disabled] = ["Another pool is settling…", true];
  else if (s.settleSince !== 0n || s.closing) [label, disabled] = ["Epoch settling…", true];
  else if (emptySide) [label, disabled] = [`The pool holds no ${emptySide}`, true];
  else if (add) {
    if (!offer) [label, disabled] = ["Enter an amount", true];
    else if (!minted?.ok) [label, disabled] = ["Too small to mint a share", true];
    else if (!t.balance) [label, disabled] = ["Can't read this balance", true];
    else {
      const short = [offer.base > t.balance.base && pair.base, offer.quote > t.balance.quote && pair.quote].filter(Boolean);
      if (short.length) [label, disabled] = [`Not enough shielded ${short.join(" and ")}`, true];
    }
  } else {
    if (!shares) [label, disabled] = ["Enter shares", true];
    else if (mine === null || shares > mine) [label, disabled] = ["More than your shares", true];
    else if (!out?.ok) [label, disabled] = ["Too small to pay out", true];
  }

  async function submit() {
    if (disabled || !t.key || !pool.mxeKey || !t.accountId || !t.ledger) return;
    const order = add ? { add: true, quote: offer!.quote, base: offer!.base, shares: 0n } : { add: false, quote: 0n, base: 0n, shares: shares! };
    const owner = t.accountId;
    const key = t.key;
    const mxe = pool.mxeKey;
    const account = t.ledger;
    const sentEpoch = s.epoch;
    t.willSend({ kind: "lp" });
    const ok = await step(
      add ? "add" : "remove",
      (offset) => orderIxs({ cfg, kind: "provide", payer: owner, pool, account, offset, order: encryptAmmLpOrder(key, mxe, order) }),
      () => (t.refused() ? null : add ? "Liquidity added privately" : "Liquidity removed to your shielded balance"),
      "Sealing your liquidity order for the Arcium cluster…",
      t.idle,
    );
    if (ok) noteOrderSent(pool.address, sentEpoch);
    if (ok && t.refused()) toast.push({ tone: "warn", title: `${add ? "Add" : "Remove"} refused: nothing moved`, body: refusalText(t.sent) });
    else if (ok) {
      setTyped({ isBase: typed.isBase, text: "" });
      setSharesText("");
    }
  }

  const fmt = (n: bigint, d: number) => fmtUnits(Number(n) / 10 ** d);
  const pct = (n: bigint, total = s.totalShares) => (total > 0n ? `${((Number(n) / Number(total)) * 100).toFixed(2)}%` : "—");

  return (
    <Card title="Liquidity" flat className={card}>
      <dl className="grid grid-cols-2 gap-y-1 font-mono text-xs text-dim" data-testid="curve-lp">
        <dt>Your private shares</dt>
        {/* The pool's share total moves only at settle, so until then a fresh add or remove would read against the old total. */}
        <dd className="text-right">{mine === null ? "—" : `${mine.toString()} (${t.ledger && t.ledger.swapEpoch > s.epoch ? "updates at settle" : pct(mine)})`}</dd>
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
                onChange={(e) => setTyped({ isBase, text: e.target.value })}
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
      {emptySide && (
        <p className="mt-3 text-xs text-warn">
          The pool holds no {emptySide} right now: its price is at the edge of its range. Adding and removing need both tokens in the pool, so they open again once a swap
          brings {emptySide} back in.
        </p>
      )}
      {!disabled && othersInEpoch(pool.address, s, t.ledger?.swapEpoch ?? null) === 0 && <p className="mt-3 text-xs text-warn">{quietEpochText("lp")}</p>}
      <Button variant="ghost" className="mt-3 w-full" loading={busy === "add" || busy === "remove"} disabled={disabled} onClick={() => void submit()}>
        {label}
      </Button>
      {!t.lastOk && !t.pending && !busy && t.sent?.kind === "lp" && <p className="mt-2 text-xs text-warn">{refusalText(t.sent)}</p>}
      <p className="mt-2 text-xs text-faint">
        Sealed: nobody sees whether you added or removed, or how much. Priced against the reserves at this epoch&apos;s start; the reserves move when the epoch settles, and an
        unshield waits for that. Shares are worth a pro-rata part of both reserves, so their mix shifts as people trade.
      </p>
      <ErrorNote error={error} />
    </Card>
  );
}
