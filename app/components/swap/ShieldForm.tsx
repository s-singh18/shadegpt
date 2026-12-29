"use client";
// Your two balances, and moving funds between them. Wallet: public, anyone can look it
// up. Shielded: private, and what swaps and agents spend. The moves themselves are public (amount and
// wallet); what you hold afterwards, and every swap in between, is not. The swap page
// stacks them in a card beside the swap; the account drawer and the pool page show them side by side.
import { depositFromWalletIxs, initLedgerIx, ledgerAddress, unwrapSolIxs, withdrawSettled, withdrawToWalletIxs } from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useWalletHoldings } from "@/lib/client/hooks";
import { SHADE_POOL, ledgerPublicKey, ledgerRentSol } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { MASK } from "../account/Holdings";
import { Button, ErrorNote, cx, fmtUnits } from "../ui";
import { type Side, human, parseAmount, usePrivateBalance, useShadeAction, useUnlock } from "./common";
import { amountText, walletSpendable } from "./funding";

/** Shielding and unshielding, with what each needs to know first. */
function useShield() {
  const { accountId } = useApp();
  const { pool, ledger, key, balance, unreadable } = usePrivateBalance();
  const holdings = useWalletHoldings();
  const { send, step, busy, error } = useShadeAction();
  const s = pool?.state ?? null;
  const wallet = holdings.data?.amounts ?? null;

  const shield = async (side: Side, amount: bigint): Promise<boolean> => {
    if (!SHADE_POOL || !pool || !s || !key || !accountId) return false;
    const cfg = SHADE_POOL;
    const isBase = side === "SOL";
    return step(
      "shield",
      async (offset) => {
        const owner = createNoopSigner(address(accountId));
        const ixs = await depositFromWalletIxs({ cfg, owner, pool: pool.address, custody: isBase ? s.custodyBase : s.custodyQuote, offset, isBase, amount });
        // The first shield also creates your ledger, under the key this tab derived.
        if (ledger) return ixs;
        const l = await ledgerAddress(cfg.programId, pool.address, accountId);
        return [initLedgerIx({ programId: cfg.programId, owner: accountId, pool: pool.address, ledger: l, x25519: ledgerPublicKey(key) }), ...ixs];
      },
      `Shielded ${fmtUnits(human(amount, side))} ${side}`,
      "Shielding into your private balance…",
    );
  };

  const unwrap = () => send("unwrap", () => unwrapSolIxs(createNoopSigner(address(accountId!))), "Unwrapped to SOL");

  const unshield = async (side: Side, amount: bigint): Promise<boolean> => {
    if (!SHADE_POOL || !pool || !accountId) return false;
    const cfg = SHADE_POOL;
    const isBase = side === "SOL";
    const owner = createNoopSigner(address(accountId));
    const ok = await step(
      "unshield",
      (offset) => withdrawToWalletIxs({ cfg, owner, pool: pool.address, offset, isBase, amount }),
      `Unshielded ${fmtUnits(human(amount, side))} ${side}`,
      "Unshielding to your wallet…",
    );
    // The tokens arrive as wrapped SOL when the callback lands: unwrap them to plain SOL. If that
    // fails the unshield still happened, and the wrapped SOL stays on screen with its own button.
    if (ok && isBase) await unwrap();
    return ok;
  };

  return {
    shield,
    unshield,
    unwrap,
    /** SOL left in the wallet as wrapped SOL, which the wallet balance leaves out. */
    wrapped: holdings.data?.wrappedSol ?? 0,
    busy,
    error,
    key,
    ledger,
    /** Shielded funds in base units: zero before the first shield, null while locked or unreadable. */
    shielded: (side: Side) => (balance ? balance[side] : key && pool && !ledger ? 0n : null),
    wallet,
    unreadable,
    /** What the wallet can shield, in base units; null while unread. */
    spendable: (side: Side) => (wallet ? walletSpendable(wallet[side], side) : null),
    ready: !!pool && !!s && !!pool.mxeKey && pool.compDefsReady && s.flowSeeded && !s.exitMode,
    pending: !!ledger && ledger.pendingSince !== 0n,
    settled: !ledger || !s || withdrawSettled(ledger, s),
  };
}

/** A move in progress: which way, which token, and how much a swap is waiting for. */
export interface Move {
  out: boolean;
  side: Side;
  need?: bigint;
  /** Set when the swap card asks for this move: a new value restarts the form and brings it into view. */
  ask?: number;
}

const SIDES = ["USDC", "SOL"] as const;

function ShieldIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cx("size-4 shrink-0", className)} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
      <path d="M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6z" />
      <path d="M8.5 12l2.5 2.5 4.5-5" strokeLinecap="round" />
    </svg>
  );
}

function WalletIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cx("size-4 shrink-0", className)} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
      <path d="M4 7h16v12H4zM4 7l11-3v3" />
      <path d="M16 13h.01" strokeLinecap="round" strokeWidth="3" />
    </svg>
  );
}

function Pocket({ shielded, on, children, action }: { shielded?: boolean; on: boolean; children: ReactNode; action: ReactNode }) {
  return (
    <div
      data-testid={shielded ? "pocket-shielded" : "pocket-wallet"}
      className={cx("flex min-w-0 flex-col rounded-xl border p-3 transition", shielded ? "border-cyan/50 bg-cyan/5" : "border-line-bright/70 bg-panel-2/40", on && "ring-1 ring-accent/70")}
    >
      <p className={cx("flex items-center gap-1.5 text-sm font-semibold", shielded ? "text-cyan" : "text-text")}>
        {shielded ? <ShieldIcon /> : <WalletIcon />}
        {shielded ? "Shielded" : "Wallet"}
      </p>
      <p className="text-xs text-faint">{shielded ? "Private. Swaps use this." : "Public. Anyone can see it."}</p>
      <div className="my-3 flex-1 space-y-0.5 font-mono text-base tabular-nums">{children}</div>
      {action}
    </div>
  );
}

function Amounts({ of }: { of: (side: Side) => string }) {
  return SIDES.map((a) => (
    <p key={a} className="flex items-baseline justify-between gap-2">
      <span className="truncate">{of(a)}</span>
      <span className="text-xs text-dim">{a}</span>
    </p>
  ));
}

interface ShieldPanelProps {
  /** The open move belongs to the parent, which may open one itself. */
  move: Move | null;
  setMove: (m: Move | null) => void;
  hidden?: boolean;
  /** Wallet above, shielded below, and the move form between them. */
  stacked?: boolean;
  /** Something else is using the balance (a swap in flight), so moves wait. */
  locked?: boolean;
  onBusy?: (busy: boolean) => void;
}

/** The two balances, plus the move form when one is open. */
export function ShieldPanel({ move, setMove, hidden = false, stacked = false, locked = false, onBusy }: ShieldPanelProps) {
  const { accountId } = useApp();
  const shield = useShield();
  const { unlock, unlocking, error } = useUnlock();
  const moving = !!shield.busy;
  useEffect(() => onBusy?.(moving), [onBusy, moving]);
  if (!accountId) return null;
  const { key, busy, ledger, wallet, shielded, unreadable } = shield;
  const start = (out: boolean) => setMove(move?.out === out ? null : { out, side: move?.side ?? "USDC" });
  const small = "w-full px-2 py-1.5 text-xs";
  const form = move && <MoveForm key={`${move.out}-${move.ask ?? ""}`} move={move} shield={shield} hidden={hidden} locked={locked} onClose={() => setMove(null)} />;
  return (
    <div className="space-y-3">
      <div className={cx("grid gap-3", stacked ? "grid-cols-1" : "grid-cols-2")}>
        <Pocket
          on={move?.out === false}
          action={
            <Button variant="ghost" className={small} aria-pressed={move?.out === false} disabled={!!busy} onClick={() => start(false)}>
              Shield {stacked ? "↓" : "→"}
            </Button>
          }
        >
          <Amounts of={(a) => (hidden ? MASK : wallet ? fmtUnits(wallet[a]) : "…")} />
        </Pocket>
        {stacked && form}
        <Pocket
          shielded
          on={move?.out === true}
          action={
            key ? (
              <Button variant="ghost" className={small} aria-pressed={move?.out === true} disabled={!!busy || !ledger?.funded} onClick={() => start(true)}>
                {stacked ? "↑" : "←"} Unshield
              </Button>
            ) : (
              <Button variant="ghost" className={small} loading={unlocking} onClick={() => void unlock()}>
                Unlock to view
              </Button>
            )
          }
        >
          {key ? (
            <Amounts
              of={(a) => {
                const n = shielded(a);
                return hidden ? MASK : n === null ? "—" : fmtUnits(human(n, a));
              }}
            />
          ) : (
            <p className="text-sm text-dim">Locked</p>
          )}
        </Pocket>
      </div>
      {/* Not while a request is pending: unwrapping closes the account an unshield is about to pay into. */}
      {shield.wrapped > 0 && !shield.pending && (
        <div className="space-y-2 rounded-xl border border-warn/40 bg-warn/5 p-3" data-testid="wrapped-sol">
          <p className="text-xs text-dim">
            Your wallet also holds {hidden ? MASK : fmtUnits(shield.wrapped)} <span className="text-text">wrapped SOL</span>. Unwrap it to use it as SOL.
          </p>
          <Button variant="ghost" className={small} loading={busy === "unwrap"} disabled={!!busy || locked} onClick={() => void shield.unwrap()}>
            Unwrap to SOL
          </Button>
          {!move && <ErrorNote error={shield.error} />}
        </div>
      )}
      {unreadable && <p className="text-xs text-warn">This private balance doesn&apos;t open with this wallet&apos;s key.</p>}
      <ErrorNote error={error} />
      {!stacked && form}
    </div>
  );
}

function MoveForm({ move, shield: sh, hidden, locked, onClose }: { move: Move; shield: ReturnType<typeof useShield>; hidden: boolean; locked: boolean; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  // Opened from the swap button, which on a phone sits a screen above this form.
  useEffect(() => {
    if (!move.ask) return;
    box.current?.scrollIntoView({ block: "nearest" });
    box.current?.querySelector("input")?.focus({ preventScroll: true });
  }, [move.ask]);
  const { unlock, unlocking, error: unlockError } = useUnlock();
  const { busy, error, key, ledger, wallet, ready, pending, settled } = sh;
  const { out } = move;
  const [side, setSide] = useState<Side>(move.side);
  const [text, setText] = useState("");
  const amount = parseAmount(text, side);
  const max = out ? sh.shielded(side) : sh.spendable(side);
  const verb = out ? "Unshield" : "Shield";
  const opens = !out && !!key && !ledger;
  const [rent, setRent] = useState<number | null>(null);
  useEffect(() => {
    if (opens) ledgerRentSol().then(setRent, () => {}); // the note reads fine without the number
  }, [opens]);
  const need = !out && side === move.side ? move.need : undefined;

  let label = amount ? `${verb} ${amountText(amount, side)} ${side}` : "Enter an amount";
  let disabled = !amount;
  if (!ready) {
    disabled = true;
    label = "Pool not available";
  } else if (pending || locked) {
    disabled = true;
    if (!busy) label = "Finishing last request…";
  } else if (out && !settled) {
    disabled = true;
    label = "Epoch settling…";
  } else if (max === null) {
    disabled = true;
    label = out ? "Can't read this balance" : "Reading your wallet…";
  } else if (amount && amount > max) {
    disabled = true;
    label = out ? `Not enough shielded ${side}` : `Not enough ${side}`;
  }

  const submit = async () => {
    if (amount && (await (out ? sh.unshield : sh.shield)(side, amount))) onClose();
  };

  // Where both balances land, so the direction is never in doubt.
  const now = sh.shielded(side);
  const after =
    amount && max !== null && amount <= max && wallet && now !== null
      ? { wallet: wallet[side] + (out ? 1 : -1) * human(amount, side), shielded: human(out ? now - amount : now + amount, side) }
      : null;

  return (
    <div ref={box} className="space-y-3 rounded-xl border border-accent/40 bg-panel-2/40 p-4" data-testid="shield-form">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-semibold">{out ? "Move to your wallet" : "Move to your shielded balance"}</p>
        <button type="button" className="text-xs text-dim hover:text-accent disabled:opacity-40" disabled={!!busy} onClick={onClose}>
          Cancel
        </button>
      </div>

      {!key ? (
        <>
          <p className="text-xs text-dim">First, unlock: your wallet signs one free message, which opens your shielded balance in this tab only.</p>
          <Button className="w-full rounded-xl py-3" loading={unlocking} onClick={() => void unlock()}>
            {unlocking ? "Check your wallet…" : "Unlock"}
          </Button>
          <ErrorNote error={unlockError} />
        </>
      ) : (
        <>
          <div role="group" aria-label="Token" className="grid grid-cols-2 gap-1 rounded-lg border border-line p-1">
            {SIDES.map((a) => (
              <button
                key={a}
                type="button"
                aria-pressed={side === a}
                disabled={!!busy}
                className={cx("rounded-md py-1.5 font-mono text-sm transition", side === a ? "bg-accent/15 font-semibold text-accent" : "text-dim hover:text-text")}
                onClick={() => {
                  setSide(a);
                  setText("");
                }}
              >
                {a}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              aria-label={`Amount of ${side} to ${verb.toLowerCase()}`}
              inputMode="decimal"
              placeholder="0.0"
              className="w-0 min-w-36 flex-1 bg-transparent font-mono text-2xl outline-none placeholder:text-faint"
              value={text}
              onChange={(e) => setText(e.target.value.replace(",", "."))}
            />
            {max !== null && max > 0n && (
              <div className="flex gap-2">
                {([["25%", 4n], ["50%", 2n], ["Max", 1n]] as const).map(([l, d]) => (
                <button key={l} type="button" className="rounded-full border border-line-bright px-2 py-1 font-mono text-xs text-dim hover:border-accent/60 hover:text-accent" onClick={() => setText(amountText(max / d, side))}>
                  {l}
                </button>
              ))}
              </div>
            )}
          </div>
          {need !== undefined && (
            <p className="text-xs text-dim">
              Your swap needs at least {amountText(need, side)} {side} more. Shield extra: this amount is public, so an exact match would hint at your order size.
            </p>
          )}
          <Button className="w-full rounded-xl py-3" loading={!!busy} disabled={disabled} onClick={() => void submit()}>
            {label}
          </Button>
          {after && !hidden && (
            <p className="text-center font-mono text-xs text-dim" data-testid="shield-after">
              After: wallet {fmtUnits(after.wallet)} · <span className="text-cyan">shielded {fmtUnits(after.shielded)}</span> {side}
            </p>
          )}
          <p className="text-xs text-faint">
            The amount you {verb.toLowerCase()} is public.
            {opens && ` Your first shield also pays ${rent === null ? "some" : `about ${rent.toFixed(4)}`} SOL of rent to open the balance.`}
            {out && !settled && " Your last swap has to settle first, about a minute."}
            {out && side === "SOL" && " SOL needs a second signature, to unwrap it."}
          </p>
          <ErrorNote error={error} />
        </>
      )}
    </div>
  );
}
